import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db.ts";
import { upgradeDoctor } from "../src/upgrade/doctor.ts";
import { capacityChecks } from "../src/upgrade/doctor-capacity.ts";
import { schemaShapeChecks } from "../src/upgrade/doctor-schema.ts";
import { LTREE_REINDEX_NEEDED_SQL } from "../src/upgrade/kb.ts";
import { connectSourceOnly } from "../src/upgrade/source.ts";
import { upgradeVerify } from "../src/upgrade/verify.ts";
import { runIntegrityChecks } from "../src/upgrade/verify-integrity.ts";

/**
 * LIVE tier for the upgrade pipeline on OLD servers (work-pgmig#35: `upgrade doctor` crashed
 * on PG13/14 with `column "datlocprovider" does not exist`). It runs the doctor, the schema
 * and capacity checks, `upgrade verify` and the integrity gate against real servers, so a
 * catalog column a version lacks, or a catalog that records something differently, fails
 * here and not on a customer's source. Opt-in: skipped unless TEST_PRE15_DB_URLS lists
 * THROWAWAY superuser connection strings (comma separated; any version works, the point is
 * PG13 and PG14, and PG15+ servers are the control):
 *
 *   docker run -d --rm --name pgmig-pg13 -p 127.0.0.1:55530:5432 -e POSTGRES_PASSWORD=x postgres:13-bookworm
 *   docker run -d --rm --name pgmig-pg14 -p 127.0.0.1:55531:5432 -e POSTGRES_PASSWORD=x postgres:14-bookworm
 *   TEST_PRE15_DB_URLS=postgresql://postgres:x@127.0.0.1:55530/postgres,postgresql://postgres:x@127.0.0.1:55531/postgres \
 *     bun test test/upgrade-doctor-pre15.integration.test.ts
 *
 * The test creates and drops schema pgmig35_itest and the ltree, citext and amcheck extensions
 * it needs (contrib ships in the official image); do not point it at a database you care about.
 */
const URLS = (process.env.TEST_PRE15_DB_URLS ?? "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);

const SCHEMA = "pgmig35_itest";

/** One fixture for every version: ltree + a text index, and a restore-blocker pair added later. */
const FIXTURE = [
  "CREATE EXTENSION IF NOT EXISTS ltree",
  "CREATE EXTENSION IF NOT EXISTS citext",
  `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`,
  `CREATE SCHEMA ${SCHEMA}`,
  `CREATE TABLE ${SCHEMA}.nodes (id serial PRIMARY KEY, path ltree NOT NULL, label text)`,
  `CREATE INDEX nodes_path_gist ON ${SCHEMA}.nodes USING gist (path)`,
  `CREATE INDEX nodes_label_idx ON ${SCHEMA}.nodes (label)`,
  `INSERT INTO ${SCHEMA}.nodes (path, label) SELECT ('a.b' || g)::ltree, 'l' || g FROM generate_series(1, 50) g`,
  `CREATE UNLOGGED TABLE ${SCHEMA}.u (id serial PRIMARY KEY, v int)`,
];

/**
 * Two objects the restore step refuses: a stored generated column over a function altered to
 * STABLE afterwards, and a trigger WHEN comparing ltree with IS DISTINCT FROM (pg_dump writes
 * it without an operator name).
 */
const BLOCKERS = [
  `CREATE FUNCTION ${SCHEMA}.plus1(int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS 'BEGIN RETURN $1 + 1; END'`,
  `CREATE TABLE ${SCHEMA}.gen (a int, b int GENERATED ALWAYS AS (${SCHEMA}.plus1(a)) STORED)`,
  `ALTER FUNCTION ${SCHEMA}.plus1(int) STABLE`,
  `CREATE FUNCTION ${SCHEMA}.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
  `CREATE TRIGGER path_changed BEFORE UPDATE ON ${SCHEMA}.nodes FOR EACH ROW
     WHEN (OLD.path IS DISTINCT FROM NEW.path) EXECUTE FUNCTION ${SCHEMA}.noop()`,
];

function collector() {
  const out = { ok: [] as string[], warn: [] as string[], fail: [] as string[] };
  return {
    out,
    s: {
      ok: (m: string) => out.ok.push(m),
      warn: (m: string) => out.warn.push(m),
      fail: (m: string) => out.fail.push(m),
    },
  };
}

const run = async (db: Db, statements: string[]) => {
  for (const sql of statements) await db.unsafe(sql);
};

if (URLS.length === 0) {
  describe.skip("upgrade pipeline on old servers (set TEST_PRE15_DB_URLS)", () => {
    test("skipped", () => {});
  });
}

for (const url of URLS) {
  describe(`upgrade pipeline against ${new URL(url).host}`, () => {
    let db: Db;
    let major = 0;
    let to = 17;
    let outDir = "";

    beforeAll(async () => {
      db = connectSourceOnly(url);
      const [v] = await db.unsafe<{ n: number | string }[]>(
        "SELECT current_setting('server_version_num')::int AS n",
      );
      major = Math.floor(Number(v?.n) / 10000);
      to = major >= 17 ? major + 1 : 17; // the doctor refuses a target that is not newer
      outDir = mkdtempSync(join(tmpdir(), "pgmig35-"));
      await run(db, FIXTURE);
    });

    afterAll(async () => {
      await db?.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
      await db?.unsafe("DROP EXTENSION IF EXISTS amcheck").catch(() => {});
      await db?.end({ timeout: 5 }).catch(() => {});
    });

    test("ltree check: runs, and the provider is libc on a server that predates the column", async () => {
      const [row] =
        await db.unsafe<
          { encoding: string; collation_provider: string; reindex_required: boolean }[]
        >(LTREE_REINDEX_NEEDED_SQL);
      expect(row).toBeDefined();
      if (major < 15) expect(row?.collation_provider).toBe("c");
      expect(["c", "i", "b"]).toContain(row?.collation_provider as string);
      // a multibyte encoding forces the reindex warning whatever the provider
      if (row?.encoding === "UTF8") expect(row.reindex_required).toBe(true);
    });

    test("upgrade doctor completes with no blocker on a clean fixture", async () => {
      const report = await upgradeDoctor(db, { to, sourceUrl: url });
      expect(report.fail).toBe(0);
      expect(report.pass).toBeGreaterThan(5);
    });

    test("every schema-shape and capacity check runs: none is skipped as 'could not run'", async () => {
      const shape = collector();
      await schemaShapeChecks(db, { to, fromMajor: major, isSupabase: false }, shape.s);
      const cap = collector();
      await capacityChecks(db, cap.s, { fromMajor: major, to, sourceUrl: url });
      const skipped = [...shape.out.warn, ...cap.out.warn].filter(
        (m) => m.includes("could not run the") || m.includes("skipped:"),
      );
      expect(skipped).toEqual([]);
      expect(cap.out.fail).toEqual([]);
    });

    test("restore blockers are detected on this version (generated column, extension operator)", async () => {
      await run(db, BLOCKERS);
      const c = collector();
      await schemaShapeChecks(db, { to, fromMajor: major, isSupabase: false }, c.s);
      expect(c.out.fail.some((m) => m.includes(`${SCHEMA}.gen.b`))).toBe(true);
      expect(c.out.fail.some((m) => m.includes("path_changed"))).toBe(true);
      const report = await upgradeDoctor(db, { to, sourceUrl: url });
      expect(report.fail).toBe(2);
    });

    test("upgrade verify and the integrity gate run with this server as both sides", async () => {
      const ok = await upgradeVerify(db, db, { outDir });
      expect(ok).toBe(true);
      const report = await runIntegrityChecks(db, { outDir, installAmcheck: true, heap: true });
      expect(report.results.map((r) => r.id)).toEqual([
        "amcheck",
        "sequences",
        "invalid-indexes",
        "collation",
        "server-log",
        "freeze",
      ]);
      // a throwaway database with a consistent fixture has nothing to FAIL on any version
      expect(report.results.filter((r) => r.status === "FAIL")).toEqual([]);
    });
  });
}
