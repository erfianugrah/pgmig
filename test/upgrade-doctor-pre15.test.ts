import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import { captureDoctorGate } from "../src/upgrade/capture.ts";
import { upgradeDoctor } from "../src/upgrade/doctor.ts";
import { GENERATED_NOT_IMMUTABLE_SQL } from "../src/upgrade/doctor-schema.ts";
import { LTREE_REINDEX_NEEDED_SQL } from "../src/upgrade/kb.ts";

// work-pgmig#35: `upgrade doctor` crashed on a PG13/PG14 source with
// `column "datlocprovider" does not exist`. pg_database gained datlocprovider,
// daticulocale and datcollversion in PG15 (the per-database ICU provider and the
// recorded collation version) and datlocale in PG17, so a statement that names them
// must be version-gated or read them through to_jsonb(). The live tier in
// upgrade-doctor-pre15.integration.test.ts runs the pipeline on real PG13/14; this file
// pins the same rule with a recording Db that needs no server.

/** Catalog columns and functions a server older than the listed version does not have. */
const NEWER_THAN_PG14: { name: string; since: number }[] = [
  { name: "datlocprovider", since: 15 },
  { name: "daticulocale", since: 15 },
  { name: "datcollversion", since: 15 },
  { name: "pg_database_collation_actual_version", since: 15 },
  { name: "indnullsnotdistinct", since: 15 },
  { name: "pg_stat_subscription_stats", since: 15 },
  { name: "collicurules", since: 16 },
  { name: "pg_input_is_valid", since: 16 },
  { name: "pg_stat_io", since: 16 },
  { name: "datlocale", since: 17 },
  { name: "colllocale", since: 17 },
  { name: "pg_stat_checkpointer", since: 17 },
];

/**
 * Identifiers a statement names OUTSIDE a single-quoted literal. `to_jsonb(d)->>'datlocprovider'`
 * is the version-proof way to read a column that may not exist (NULL when absent), and its
 * name is inside a literal, so it does not count.
 */
function namedOutsideLiterals(sql: string, ident: string): boolean {
  const code = sql.replace(/'(?:[^']|'')*'/g, "''");
  return new RegExp(`\\b${ident}\\b`).test(code);
}

/** Db double that records every statement and answers `SHOW server_version`; all else is empty. */
function recordingDb(serverVersion: string): { db: Db; sent: string[] } {
  const sent: string[] = [];
  const answer = (sql: string): unknown[] => {
    sent.push(sql);
    return /SHOW server_version/.test(sql) ? [{ server_version: serverVersion }] : [];
  };
  const fn = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    Promise.resolve(
      answer(strings.reduce((a, s, i) => a + s + (i < values.length ? String(values[i]) : ""), "")),
    )) as unknown as { unsafe: (sql: string) => Promise<unknown[]> };
  fn.unsafe = (sql) => Promise.resolve(answer(sql));
  return { db: fn as unknown as Db, sent };
}

const URL = "postgresql://postgres:pw@localhost:5432/postgres";

describe("upgrade doctor on a pre-PG15 source (work-pgmig#35)", () => {
  for (const version of ["13.23", "14.25"]) {
    const major = Number.parseInt(version, 10);

    test(`PG ${version}: no statement names a column or function the server lacks`, async () => {
      const { db, sent } = recordingDb(version);
      const report = await upgradeDoctor(db, { to: 17, sourceUrl: URL });
      expect(report.fail).toBe(0);
      expect(sent.length).toBeGreaterThan(10);
      const offenders = sent.flatMap((sql) =>
        NEWER_THAN_PG14.filter((c) => c.since > major && namedOutsideLiterals(sql, c.name)).map(
          (c) => `${c.name} (PG${c.since}+) in: ${sql.trim().split("\n").slice(0, 3).join(" ")}`,
        ),
      );
      expect(offenders).toEqual([]);
    });
  }

  test("the same scan is not vacuous: a PG16 source does read the PG15+ columns", async () => {
    const { db, sent } = recordingDb("16.4");
    await upgradeDoctor(db, { to: 17, sourceUrl: URL });
    expect(sent.some((sql) => namedOutsideLiterals(sql, "datlocprovider"))).toBe(true);
    expect(sent.some((sql) => namedOutsideLiterals(sql, "daticulocale"))).toBe(true);
  });

  test("upgrade capture gates on the same doctor, so a PG13 source is not stopped by a crash", async () => {
    const { db, sent } = recordingDb("13.23");
    const gate = await captureDoctorGate(db, URL, { to: 17 });
    expect(gate.proceed).toBe(true);
    expect(gate.report?.fail).toBe(0);
    expect(sent.some((sql) => namedOutsideLiterals(sql, "datlocprovider"))).toBe(false);
  });

  test("the ltree check reads the provider through to_jsonb, not a bare column", () => {
    expect(namedOutsideLiterals(LTREE_REINDEX_NEEDED_SQL, "datlocprovider")).toBe(false);
    expect(LTREE_REINDEX_NEEDED_SQL).toContain("to_jsonb");
  });

  test("the generated-column check matches the function dependency on both catalog shapes", () => {
    // PG15+: pg_depend row from the column's pg_attrdef. PG13/14: row from the column itself
    // (classid pg_class, objsubid = attnum). Matching only the first shape found nothing on PG14.
    expect(GENERATED_NOT_IMMUTABLE_SQL).toContain("d.classid = 'pg_attrdef'::regclass");
    expect(GENERATED_NOT_IMMUTABLE_SQL).toContain(
      "d.classid = 'pg_class'::regclass AND d.objid = a.attrelid AND d.objsubid = a.attnum",
    );
  });
});
