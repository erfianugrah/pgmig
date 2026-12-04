import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, type Db } from "../src/db.ts";
import { checkSourceDumpLocks } from "../src/steps/doctor-source-locks.ts";
import {
  checkArchitecture,
  checkLibcParity,
  checkLocaleParity,
  checkLockCapacity,
  checkTargetParity,
} from "../src/steps/doctor-target.ts";

/**
 * LIVE tier for doctor's source-vs-target checks: runs every SQL statement of
 * doctor-target.ts against a real Postgres pair, so a syntax or parameter-encoding
 * problem (the fake-Db unit tests cannot see one) fails here. Skipped unless
 * TEST_SOURCE_DB_URL + TEST_TARGET_DB_URL are set (see integration.test.ts header).
 */
const HAVE_DBS = Boolean(process.env.TEST_SOURCE_DB_URL && process.env.TEST_TARGET_DB_URL);
const d = HAVE_DBS ? describe : describe.skip;

const SCHEMA = "pgmig_doctor_target_itest";

function sink() {
  const out: { level: string; msg: string }[] = [];
  return {
    out,
    ok: (msg: string) => out.push({ level: "ok", msg }),
    warn: (msg: string) => out.push({ level: "warn", msg }),
    fail: (msg: string) => out.push({ level: "fail", msg }),
  };
}

let source: Db;
let target: Db;
let close: () => Promise<void>;

d("doctor-target against a live pair", () => {
  beforeAll(async () => {
    const c = connect({
      SOURCE_DB_URL: process.env.TEST_SOURCE_DB_URL as string,
      TARGET_DB_URL: process.env.TEST_TARGET_DB_URL as string,
    } as never);
    source = c.source;
    target = c.target;
    close = c.close;
    // A user-defined collation behind an indexed column: pg_dump recreates it, so the
    // target lookup runs (jsonb parameter path) and must not report it missing.
    await source.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await source.unsafe(`CREATE SCHEMA ${SCHEMA}`);
    await source.unsafe(`CREATE COLLATION ${SCHEMA}.c_copy (provider = libc, locale = 'C')`);
    await source.unsafe(
      `CREATE TABLE ${SCHEMA}.t (id int PRIMARY KEY, name text COLLATE ${SCHEMA}.c_copy)`,
    );
    await source.unsafe(`CREATE INDEX t_name ON ${SCHEMA}.t (name)`);
  });

  afterAll(async () => {
    await source?.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await close?.();
  });

  test("lock capacity: runs on both servers and reports one line with both figures", async () => {
    const s = sink();
    await checkLockCapacity(source, target, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.msg).toContain("target lock table");
  });

  test("locale parity: the lookup parameter reaches the server as a JSON array", async () => {
    const s = sink();
    await checkLocaleParity(source, target, { supabaseSource: false }, s);
    expect(s.out.length).toBeGreaterThan(0);
    // user-defined collation: created by the dump, never reported missing (the source may
    // hold other indexed collations a given target lacks, so only this one is asserted on)
    expect(s.out.some((o) => o.level === "fail" && o.msg.includes("c_copy"))).toBe(false);
  });

  test("source dump locks: the GUC query and the table count run on the source and give one line", async () => {
    const s = sink();
    await checkSourceDumpLocks(source, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.msg).toMatch(/lock table|lock-table/);
    expect(s.out[0]?.msg).not.toContain("could not check");
  });

  test("libc: version(), the default-locale read and the sort probe run on both servers", async () => {
    const s = sink();
    await checkLibcParity(source, target, s);
    // silent for two servers on the same C library; one line when glibc meets musl
    expect(s.out.length).toBeLessThanOrEqual(1);
    for (const o of s.out) expect(o.msg).not.toContain("not measured");
  });

  test("architecture: version() parses on both servers", async () => {
    const s = sink();
    await checkArchitecture(source, target, s);
    expect(s.out).toHaveLength(1);
  });

  test("checkTargetParity never throws and emits something for all three checks", async () => {
    const s = sink();
    await checkTargetParity(
      source,
      target,
      {
        SOURCE_DB_URL: process.env.TEST_SOURCE_DB_URL as string,
        TARGET_DB_URL: process.env.TEST_TARGET_DB_URL as string,
      },
      s,
    );
    expect(s.out.some((o) => o.msg.includes("lock table"))).toBe(true);
    expect(s.out.some((o) => o.msg.includes("locale"))).toBe(true);
    expect(s.out.some((o) => /\bCPU\b/.test(o.msg))).toBe(true);
    expect(s.out.some((o) => o.msg.startsWith("could not check"))).toBe(false);
  });
});
