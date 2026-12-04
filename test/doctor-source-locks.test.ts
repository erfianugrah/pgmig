import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import {
  checkSourceDumpLocks,
  dumpedTablesSql,
  gradeDumpLocks,
  PG_DUMP_SYSTEM_LOCKS,
  viewLockEntries,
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

// The same server on PG 15: one special worker, not two (specialWorkers), so 64 x 42 = 2688 entries.
const GUCS_15: LockGucs = { ...GUCS_17, versionNum: 150020 };

const gucRow = (g: LockGucs) => ({
  version_num: g.versionNum,
  max_locks: g.maxLocks,
  max_connections: g.maxConnections,
  autovacuum_slots: g.autovacuumSlots,
  max_worker_processes: g.maxWorkerProcesses,
  max_wal_senders: g.maxWalSenders,
  max_prepared: g.maxPrepared,
});

/**
 * A Db answering the GUC query and the table count; records every statement it saw. `scoped` gives
 * the counts when the query leaves the managed Supabase schemas out, `tables` / `views` when it
 * counts every schema (a plain source has no managed schemas, so there the two are the same).
 */
function sourceDb(tables: number, g: LockGucs = GUCS_17, views = 0, scoped?: { tables: number }) {
  const seen: string[] = [];
  const db = {
    unsafe: async (sql: string) => {
      seen.push(sql);
      if (sql.includes("max_locks_per_transaction")) return [gucRow(g)];
      if (sql.includes("FROM pg_class")) {
        // the managed-schema exclusion names `storage` in its regex; `all schemas` leaves it out
        const excluded = sql.includes("storage");
        return [{ tables: excluded && scoped ? scoped.tables : tables, views }];
      }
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

  test("pg_dump's own LOCK TABLE covers plain and partitioned tables only; views and matviews are a separate column", () => {
    const sql = dumpedTablesSql(false);
    expect(sql).toContain("relkind IN ('r','p')");
    // views and matviews: a PG 15 server keeps a lock per pg_get_viewdef call (viewLockEntries)
    expect(sql).toContain("relkind IN ('v','m')");
    // never indexes, TOAST tables, sequences or foreign tables: no lock on any server major
    for (const kind of ["'S'", "'i'", "'I'", "'f'", "'t'"]) expect(sql).not.toContain(kind);
  });

  test("the count uses the schema scope bootstrap dumps: managed schemas only for a Supabase source", () => {
    expect(dumpedTablesSql(true)).toContain("storage");
    expect(dumpedTablesSql(false)).not.toContain("storage");
    // system schemas and extension members are never dumped by the schema dump
    expect(dumpedTablesSql(false)).toContain("information_schema");
    expect(dumpedTablesSql(false)).toContain("deptype = 'e'");
  });

  test("--all-schemas puts the managed schemas back in the count (work-pgmig#41)", () => {
    // bootstrap --all-schemas passes no --exclude-schema, so auth, storage, extensions and the rest
    // are dumped and their tables locked
    expect(dumpedTablesSql(true, true)).not.toContain("storage");
    expect(dumpedTablesSql(true, false)).toContain("storage");
    // a source that is not Supabase never had the exclusion, so the flag changes nothing there
    expect(dumpedTablesSql(false, true)).toBe(dumpedTablesSql(false, false));
    // the system schemas and extension members stay out whatever the flag
    expect(dumpedTablesSql(true, true)).toContain("information_schema");
    expect(dumpedTablesSql(true, true)).toContain("deptype = 'e'");
  });
});

describe("per-view locks follow the SOURCE SERVER major, not the pg_dump client (work-pgmig#41)", () => {
  // Measured 2026-12-04 on postgres:15/16/17 images: with the server on 15, pg_dump 15, 16 and 17
  // alike held an ACCESS SHARE lock on every view and matview until it ended; with the server on
  // 16, 17, 18 and 19 none did, and `begin; select pg_get_viewdef(...)` shows the same split.
  test("a server older than PG 16 adds one entry per view and matview; 16 and later add none", () => {
    expect(viewLockEntries(20, 150020)).toBe(20);
    expect(viewLockEntries(20, 160000)).toBe(0);
    expect(viewLockEntries(20, 170012)).toBe(0);
    expect(viewLockEntries(20, 180007)).toBe(0);
    expect(viewLockEntries(0, 150020)).toBe(0);
  });

  test("PG 15 source: the views are in the quoted demand, on top of the tables and catalog locks", async () => {
    const { db } = sourceDb(100, GUCS_15, 20);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain(`${100 + 20 + PG_DUMP_SYSTEM_LOCKS}`); // 273
    expect(s.out[0]?.msg).toContain("20 view");
    expect(s.out[0]?.msg).toContain("2,688"); // 64 x 42 on PG 15
  });

  test("PG 17 source: the same views add nothing and the message does not mention them", async () => {
    const { db } = sourceDb(100, GUCS_17, 20);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    expect(s.out[0]?.msg).toContain(`${100 + PG_DUMP_SYSTEM_LOCKS}`); // 253
    expect(s.out[0]?.msg).not.toContain("view");
  });

  test("views can tip a PG 15 source over capacity: the fail names them and the server version", async () => {
    // 2,500 tables + 153 = 2,653 of 2,688 (99%) is a warn; 40 views make it 2,693, past capacity
    const near = sink();
    await checkSourceDumpLocks(sourceDb(2500, GUCS_15, 0).db, { supabaseSource: false }, near);
    expect(near.out[0]?.level).toBe("warn");
    const s = sink();
    await checkSourceDumpLocks(sourceDb(2500, GUCS_15, 40).db, { supabaseSource: false }, s);
    expect(s.out[0]?.level).toBe("fail");
    expect(s.out[0]?.msg).toContain("40 views and materialized views");
    expect(s.out[0]?.msg).toContain("older than PG 16");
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

  test("--all-schemas counts the managed schemas too: the app-only count hid a warn (work-pgmig#41)", async () => {
    // the app schemas hold 1,200 tables (1,353 of 2,752 entries: 49%, ok); the managed schemas add
    // 100 more, which `bootstrap --all-schemas` dumps and locks (1,453: 53%, warn)
    const app = sink();
    await checkSourceDumpLocks(
      sourceDb(1300, GUCS_17, 0, { tables: 1200 }).db,
      { supabaseSource: true },
      app,
    );
    expect(app.out[0]?.level).toBe("ok");
    expect(app.out[0]?.msg).toContain("1,200 tables");
    expect(app.out[0]?.msg).not.toContain("--all-schemas");

    const { db, seen } = sourceDb(1300, GUCS_17, 0, { tables: 1200 });
    const all = sink();
    await checkSourceDumpLocks(db, { supabaseSource: true, allSchemas: true }, all);
    expect(all.out).toHaveLength(1);
    expect(all.out[0]?.level).toBe("warn");
    expect(all.out[0]?.msg).toContain("53%");
    expect(all.out[0]?.msg).toContain("1,300 tables");
    expect(all.out[0]?.msg).toContain("managed schemas included (--all-schemas)");
    expect(seen.find((q) => q.includes("FROM pg_class"))).not.toContain("storage");
  });

  test("--all-schemas on a source that is not Supabase changes nothing and says nothing", async () => {
    const { db } = sourceDb(40);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false, allSchemas: true }, s);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).not.toContain("--all-schemas");
  });

  test("the batch advice names bootstrap's pg_dump scope as the README does (work-pgmig#42)", async () => {
    const { db } = sourceDb(3000);
    const s = sink();
    await checkSourceDumpLocks(db, { supabaseSource: false }, s);
    const msg = s.out[0]?.msg ?? "";
    expect(msg).toContain("every app schema (plus the managed ones with --all-schemas)");
    expect(msg).not.toContain("over every schema");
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
