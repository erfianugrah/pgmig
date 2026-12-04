import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import {
  checkSourceDumpLocks,
  dumpedTablesSql,
  gradeDumpLocks,
  PG_DUMP_SYSTEM_LOCKS,
} from "../src/steps/doctor-source-locks.ts";
import type { LockGucs } from "../src/steps/doctor-target.ts";

/** A sink that records what a check emitted, in order. */
function sink() {
  const out: { level: "ok" | "warn" | "fail"; msg: string }[] = [];
  return {
    out,
    ok: (msg: string) => out.push({ level: "ok", msg }),
    warn: (msg: string) => out.push({ level: "warn", msg }),
    fail: (msg: string) => out.push({ level: "fail", msg }),
  };
}

// Stock PostgreSQL 17 started with max_connections=20 (the lab server of the 2026-12-04
// measurement): 64 x (20 + 3 + 8 + 10 + 2) = 2752 lock entries.
const GUCS_17: LockGucs = {
  versionNum: 170012,
  maxLocks: 64,
  maxConnections: 20,
  autovacuumSlots: 3,
  maxWorkerProcesses: 8,
  maxWalSenders: 10,
  maxPrepared: 0,
};

const gucRow = (g: LockGucs) => ({
  version_num: g.versionNum,
  max_locks: g.maxLocks,
  max_connections: g.maxConnections,
  autovacuum_slots: g.autovacuumSlots,
  max_worker_processes: g.maxWorkerProcesses,
  max_wal_senders: g.maxWalSenders,
  max_prepared: g.maxPrepared,
});

/** A Db answering the GUC query and the table count; records every statement it saw. */
function sourceDb(tables: number, g: LockGucs = GUCS_17) {
  const seen: string[] = [];
  const db = {
    unsafe: async (sql: string) => {
      seen.push(sql);
      if (sql.includes("max_locks_per_transaction")) return [gucRow(g)];
      if (sql.includes("FROM pg_class")) return [{ tables }];
      throw new Error(`no route for SQL: ${sql.slice(0, 80)}`);
    },
  } as unknown as Db;
  return { db, seen };
}

describe("pg_dump lock demand (pg_dump.c getTables: LOCK TABLE ... IN ACCESS SHARE MODE)", () => {
  test("demand = dumped tables + the catalog locks pg_dump holds itself, graded as one transaction", () => {
    // 100 tables: 253 of 2752 entries.
    expect(gradeDumpLocks(100, GUCS_17)).toEqual({
      needed: 100 + PG_DUMP_SYSTEM_LOCKS,
      slots: 2752,
      level: "ok",
      pct: 9,
    });
    // from half of capacity: warn
    expect(gradeDumpLocks(1300, GUCS_17).level).toBe("warn");
    // at capacity: fail, because pg_dump keeps every lock until its single transaction ends
    expect(gradeDumpLocks(2700, GUCS_17)).toMatchObject({ needed: 2853, level: "fail", pct: 104 });
  });

  test("the catalog overhead is the measured 153 relation locks (pg_dump 15 to 18, --schema-only)", () => {
    expect(PG_DUMP_SYSTEM_LOCKS).toBe(153);
  });

  test("only plain and partitioned tables count: pg_dump locks no index, TOAST table, sequence, view or matview", () => {
    const sql = dumpedTablesSql(false);
    expect(sql).toContain("relkind IN ('r','p')");
    for (const kind of ["'S'", "'v'", "'m'", "'i'", "'f'", "'t'"]) expect(sql).not.toContain(kind);
  });

  test("the count uses the schema scope bootstrap dumps: managed schemas only for a Supabase source", () => {
    expect(dumpedTablesSql(true)).toContain("storage");
    expect(dumpedTablesSql(false)).not.toContain("storage");
    // system schemas and extension members are never dumped by the schema dump
    expect(dumpedTablesSql(false)).toContain("information_schema");
    expect(dumpedTablesSql(false)).toContain("deptype = 'e'");
  });
});

describe("checkSourceDumpLocks", () => {
  test("a small schema is a pass quoting the demand and the capacity", async () => {
    const { db } = sourceDb(40);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("193"); // 40 + 153
    expect(s.out[0]?.msg).toContain("2,752");
    expect(s.out[0]?.msg).toContain("max_locks_per_transaction 64");
  });

  test("no application tables: nothing for pg_dump to lock", async () => {
    const { db } = sourceDb(0);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toEqual([{ level: "ok", msg: expect.stringContaining("no application tables") }]);
  });

  test("half of capacity warns and names the fix before bootstrap", async () => {
    const { db } = sourceDb(1500);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("60%"); // 1653 / 2752
    expect(s.out[0]?.msg).toContain("source lock table");
    expect(s.out[0]?.msg).toContain("Fix before bootstrap");
  });

  test("past capacity fails: SQLSTATE 53200, the demand, the remedy and the batch alternative", async () => {
    const { db } = sourceDb(3000);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    const { level, msg } = s.out[0] as (typeof s.out)[number];
    expect(level).toBe("fail");
    expect(msg).toContain("source lock table too small for pg_dump");
    expect(msg).toContain("3,000 tables");
    expect(msg).toContain("3,153"); // tables + catalog locks
    expect(msg).toContain("2,752");
    expect(msg).toContain("53200");
    expect(msg).toContain("ACCESS SHARE");
    // suggested value: 3153 / 0.5 / 43 backend slots -> 147 -> next multiple of 64
    expect(msg).toContain("max_locks_per_transaction >= 192");
    // the source is usually not restartable mid-migration: say what pgmig does and does not offer
    expect(msg).toContain("no schema-batch option");
    expect(msg).toContain("--schema=");
    // the nominal figure is a floor, not a guarantee either way
    expect(msg).toContain("nominal");
  });

  test("a Supabase source gets the CLI remedy with its ref", async () => {
    const { db } = sourceDb(3000);
    const s = sink();
    await checkSourceDumpLocks(
      db,
      { supabaseSource: true, sourceProvider: "supabase", sourceRef: "aaaaaaaaaaaaaaaaaaaa" },
      s,
    );
    expect(s.out[0]?.msg).toContain(
      "supabase postgres-config update --remote=aaaaaaaaaaaaaaaaaaaa --experimental --config max_locks_per_transaction=192",
    );
  });

  test("the count query reaches the server with the Supabase exclusions only for a Supabase source", async () => {
    const a = sourceDb(10);
    await checkSourceDumpLocks(a.db, { supabaseSource: true }, sink());
    expect(a.seen.find((q) => q.includes("FROM pg_class"))).toContain("storage");
    const b = sourceDb(10);
    await checkSourceDumpLocks(b.db, { supabaseSource: false }, sink());
    expect(b.seen.find((q) => q.includes("FROM pg_class"))).not.toContain("storage");
  });

  test("PG18 names the autovacuum slots GUC; the capacity line uses it", async () => {
    const { db, seen } = sourceDb(40, { ...GUCS_17, versionNum: 180007, autovacuumSlots: 16 });
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(seen[0]).toContain("autovacuum_worker_slots");
    // 64 x (20 + 16 + 8 + 10 + 2) = 3584
    expect(s.out[0]?.msg).toContain("3,584");
  });

  test("a query the role may not run becomes one warn, never an exception", async () => {
    const db = {
      unsafe: async () => {
        throw new Error("permission denied for view pg_settings");
      },
    } as unknown as Db;
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("could not check pg_dump lock-table capacity");
    expect(s.out[0]?.msg).toContain("permission denied");
  });
});
