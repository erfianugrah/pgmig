import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import {
  type CheckSink,
  COLLATION_VERSION_MISMATCH_SQL,
  capacityChecks,
  collationIndexesSql,
  databaseUrl,
  dbCollationSql,
  FREEZE_DBS_SQL,
  FREEZE_TABLES_SQL,
  fmtBytes,
  lockTableCapacity,
  OTHER_DATABASES_SQL,
  PHYSICAL_REPLICAS_SQL,
  RELATION_COUNT_SQL,
  SETTINGS_SQL,
} from "../src/upgrade/doctor-capacity.ts";

// work-pgmig#29 (M1): collation + REINDEX plan, lock-table headroom, freeze debt and
// hot-standby parameters in `upgrade doctor`. The fake Db answers by EXACT sql text so a
// test names the query it feeds; an Error value makes that query throw.

type Rows = unknown[] | Error;

function fakeDb(map: Map<string, Rows>, seen: string[] = []): Db {
  const unsafe = async (sql: string) => {
    seen.push(sql);
    const r = map.get(sql);
    if (r instanceof Error) throw r;
    return r ?? [];
  };
  return { unsafe } as unknown as Db;
}

function collector() {
  const out = { ok: [] as string[], warn: [] as string[], fail: [] as string[] };
  const s: CheckSink = {
    ok: (m) => out.ok.push(m),
    warn: (m) => out.warn.push(m),
    fail: (m) => out.fail.push(m),
  };
  return { s, out };
}

function settings(over: Record<string, string> = {}) {
  return Object.entries({
    max_locks_per_transaction: "64",
    max_connections: "100",
    max_prepared_transactions: "0",
    max_worker_processes: "8",
    max_wal_senders: "10",
    autovacuum_freeze_max_age: "200000000",
    autovacuum_multixact_freeze_max_age: "400000000",
    ...over,
  }).map(([name, setting]) => ({ name, setting }));
}

const OPTS = { fromMajor: 15, to: 17, sourceUrl: "postgresql://u:p@h:5432/postgres" };
const GIB = 1024 ** 3;

const libcDb = {
  datname: "postgres",
  datcollate: "en_US.utf8",
  datctype: "en_US.utf8",
  provider: "c",
  locale: null,
  recorded_version: "2.36",
  actual_version: "2.36",
  version_mismatch: false,
};

const relCount = (total: number) => ({
  tables: total,
  indexes: 0,
  other: 0,
  toast: 0,
  total,
});

function baseMap(extra: Array<[string, Rows]> = []): Map<string, Rows> {
  return new Map<string, Rows>([
    [SETTINGS_SQL, settings()],
    [dbCollationSql(15), [libcDb]],
    [RELATION_COUNT_SQL, [relCount(10)]],
    [FREEZE_DBS_SQL, [{ datname: "postgres", xid_age: 1000, mxid_age: 10 }]],
    ...extra,
  ]);
}

describe("collation record + REINDEX plan", () => {
  const indexRows = [
    {
      index_name: "public.users_email_idx",
      table_name: "public.users",
      am: "btree",
      bytes: String(300 * 1024 * 1024),
      collations: "database default (libc en_US.utf8)",
      total_n: 3,
      total_bytes: String(400 * 1024 * 1024),
    },
    {
      index_name: "public.docs_title_idx",
      table_name: "public.docs",
      am: "btree",
      bytes: String(100 * 1024 * 1024),
      collations: "und-x-icu (icu)",
      total_n: 3,
      total_bytes: String(400 * 1024 * 1024),
    },
  ];

  test("text indexes under a libc/ICU collation: warn, REINDEX plan with sizes, never fail", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(baseMap([[collationIndexesSql(15), indexRows]])), s, OPTS);
    expect(out.fail).toEqual([]);
    const w = out.warn.find((m) => m.includes("REINDEX"));
    expect(w).toBeDefined();
    expect(w).toContain("as-is");
    expect(w).toContain("3 index(es)");
    expect(w).toContain("400.0 MiB");
    expect(w).toContain("libc");
  });

  test("plan lines name the index, size, access method and collation", async () => {
    const { s } = collector();
    const printed: string[] = [];
    const orig = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      printed.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await capacityChecks(fakeDb(baseMap([[collationIndexesSql(15), indexRows]])), s, OPTS);
    } finally {
      process.stdout.write = orig;
    }
    const plan = printed.join("\n");
    expect(plan).toContain("REINDEX INDEX CONCURRENTLY public.users_email_idx;");
    expect(plan).toContain("300.0 MiB");
    expect(plan).toContain("btree");
    expect(plan).toContain("und-x-icu");
  });

  test("no version-sensitive collation in use: ok line, no REINDEX warning", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(baseMap()), s, OPTS);
    expect(out.warn.filter((m) => m.includes("REINDEX"))).toEqual([]);
    expect(out.ok.some((m) => m.includes("collation"))).toBe(true);
  });

  test("recorded database collation version differs from the library now: warn naming both", async () => {
    const { s, out } = collector();
    const mismatch = {
      ...libcDb,
      recorded_version: "0.0",
      actual_version: "2.36",
      version_mismatch: true,
    };
    await capacityChecks(fakeDb(baseMap([[dbCollationSql(15), [mismatch]]])), s, OPTS);
    const w = out.warn.find((m) => m.includes("version mismatch"));
    expect(w).toContain("0.0");
    expect(w).toContain("2.36");
    expect(w).toContain("REFRESH COLLATION VERSION");
    expect(out.fail).toEqual([]);
  });

  test("pg_collation objects with a stale recorded version are listed", async () => {
    const { s, out } = collector();
    const rows = [
      {
        provider: "c",
        recorded: "2.31",
        actual: "2.36",
        n: 7,
        sample: ["de_DE", "en_US", "fr_FR"],
      },
    ];
    await capacityChecks(fakeDb(baseMap([[COLLATION_VERSION_MISMATCH_SQL, rows]])), s, OPTS);
    const w = out.warn.find((m) => m.includes("pg_collation"));
    expect(w).toContain("7");
    expect(w).toContain("2.31");
    expect(w).toContain("de_DE");
  });

  test("source before PG15: no datlocprovider / actual-version columns are queried", () => {
    const old = dbCollationSql(13);
    expect(old).not.toContain("datlocprovider");
    expect(old).not.toContain("pg_database_collation_actual_version");
    expect(collationIndexesSql(13)).not.toContain("datlocprovider");
    const modern = dbCollationSql(15);
    expect(modern).toContain("datlocprovider");
    expect(modern).toContain("pg_database_collation_actual_version(oid)");
    expect(modern).toContain("datcollversion");
    // the ICU locale column was renamed in PG17
    expect(dbCollationSql(16)).toContain("daticulocale");
    expect(dbCollationSql(17)).toContain("datlocale");
    expect(dbCollationSql(17)).not.toContain("daticulocale");
  });

  test("index query reads per-column collations from pg_index.indcollation and skips C/POSIX", () => {
    const sql = collationIndexesSql(15);
    expect(sql).toContain("indcollation");
    expect(sql).toContain("indnkeyatts");
    expect(sql).toContain("'POSIX'");
    expect(sql).toMatch(/NOT IN \('C', 'POSIX'\)/);
  });

  test("*_pattern_ops indexes compare character by character, so they are not collation-dependent", () => {
    const sql = collationIndexesSql(15);
    expect(sql).toContain("indclass");
    expect(sql).toContain("NOT LIKE '%!_pattern!_ops' ESCAPE '!'");
  });

  test("freeze table names resolve a toast table to its owner", () => {
    expect(FREEZE_TABLES_SQL).toContain("(toast)");
  });
});

describe("lock-table headroom", () => {
  test("lockTableCapacity = max_locks_per_transaction x (max_connections + max_prepared_transactions)", () => {
    expect(
      lockTableCapacity({
        max_locks_per_transaction: 64,
        max_connections: 100,
        max_prepared_transactions: 10,
      }),
    ).toBe(64 * 110);
    expect(lockTableCapacity({ max_connections: 100 })).toBeNull();
  });

  test("relations >= 50% of the lock table: warn with both figures and the remedy", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(baseMap([[RELATION_COUNT_SQL, [relCount(4000)]]])), s, OPTS);
    const w = out.warn.find((m) => m.includes("lock table"));
    expect(w).toBeDefined();
    expect(w).toContain("4000");
    expect(w).toContain("6400");
    expect(w).toContain("63%");
    expect(w).toContain("53200");
    expect(w).toContain("max_locks_per_transaction");
    expect(w).toContain("source and target");
    expect(out.fail).toEqual([]);
  });

  test("exactly 50% warns, just under does not", async () => {
    const at = collector();
    await capacityChecks(fakeDb(baseMap([[RELATION_COUNT_SQL, [relCount(3200)]]])), at.s, OPTS);
    expect(at.out.warn.some((m) => m.includes("lock table"))).toBe(true);
    const under = collector();
    await capacityChecks(fakeDb(baseMap([[RELATION_COUNT_SQL, [relCount(3199)]]])), under.s, OPTS);
    expect(under.out.warn.some((m) => m.includes("lock table"))).toBe(false);
    expect(under.out.ok.some((m) => m.includes("lock table"))).toBe(true);
  });

  test("the formula follows max_prepared_transactions", async () => {
    const { s, out } = collector();
    const map = baseMap([
      [
        SETTINGS_SQL,
        settings({ max_prepared_transactions: "100", max_locks_per_transaction: "10" }),
      ],
      [RELATION_COUNT_SQL, [relCount(500)]],
    ]);
    await capacityChecks(fakeDb(map), s, OPTS);
    // 10 x (100 + 100) = 2000, 500 is 25%
    expect(out.ok.find((m) => m.includes("lock table"))).toContain("2000");
  });

  test("every other database is counted too, and the worst one is named", async () => {
    const { s, out } = collector();
    const other = fakeDb(new Map<string, Rows>([[RELATION_COUNT_SQL, [relCount(5000)]]]));
    const opened: string[] = [];
    const map = baseMap([[OTHER_DATABASES_SQL, [{ datname: "_platform" }]]]);
    await capacityChecks(fakeDb(map), s, {
      ...OPTS,
      openDb: (name) => {
        opened.push(name);
        return other;
      },
    });
    expect(opened).toEqual(["_platform"]);
    const w = out.warn.find((m) => m.includes("lock table"));
    expect(w).toContain("_platform");
    expect(w).toContain("5000");
  });

  test("a database that cannot be opened is reported as not counted, not an error", async () => {
    const { s, out } = collector();
    const map = baseMap([[OTHER_DATABASES_SQL, [{ datname: "locked_db" }]]]);
    await capacityChecks(fakeDb(map), s, {
      ...OPTS,
      openDb: () => {
        throw new Error("permission denied for database locked_db");
      },
    });
    expect(out.fail).toEqual([]);
    const all = [...out.ok, ...out.warn].join("\n");
    expect(all).toContain("locked_db");
    expect(all).toContain("not counted");
  });

  test("databaseUrl swaps the database name and keeps credentials and options", () => {
    expect(databaseUrl("postgresql://u:p%40w@h:5432/postgres?sslmode=require", "my db")).toBe(
      "postgresql://u:p%40w@h:5432/my%20db?sslmode=require",
    );
  });
});

describe("freeze debt", () => {
  test("age(datfrozenxid) above autovacuum_freeze_max_age: warn with the figure and the oldest tables", async () => {
    const { s, out } = collector();
    const map = baseMap([
      [FREEZE_DBS_SQL, [{ datname: "postgres", xid_age: 350_000_000, mxid_age: 10 }]],
      [
        FREEZE_TABLES_SQL,
        [
          { name: "public.events", xid_age: 350_000_000, mxid_age: 10 },
          { name: "public.logs", xid_age: 300_000_000, mxid_age: 5 },
        ],
      ],
    ]);
    await capacityChecks(fakeDb(map), s, OPTS);
    const w = out.warn.find((m) => m.includes("freeze debt"));
    expect(w).toBeDefined();
    expect(w).toContain("350000000");
    expect(w).toContain("200000000");
    expect(w).toContain("postgres");
    expect(w).toContain("public.events");
    expect(out.fail).toEqual([]);
  });

  test("multixact age above autovacuum_multixact_freeze_max_age warns on its own", async () => {
    const { s, out } = collector();
    const map = baseMap([
      [FREEZE_DBS_SQL, [{ datname: "postgres", xid_age: 1000, mxid_age: 500_000_000 }]],
    ]);
    await capacityChecks(fakeDb(map), s, OPTS);
    const w = out.warn.find((m) => m.includes("freeze debt"));
    expect(w).toContain("mxid_age");
    expect(w).toContain("500000000");
    expect(w).toContain("400000000");
  });

  test("debt under both limits: ok with the figures", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(baseMap()), s, OPTS);
    expect(out.warn.some((m) => m.includes("freeze debt"))).toBe(false);
    const ok = out.ok.find((m) => m.includes("freeze debt"));
    expect(ok).toContain("1000");
  });
});

describe("hot-standby parameters", () => {
  test("physical replicas present: warn listing the five parameters and the order of changes", async () => {
    const { s, out } = collector();
    const map = baseMap([
      [
        PHYSICAL_REPLICAS_SQL,
        [
          {
            pid: 41,
            application_name: "walreceiver",
            client_addr: "10.0.0.5",
            state: "streaming",
            sync_state: "async",
          },
        ],
      ],
    ]);
    await capacityChecks(fakeDb(map), s, OPTS);
    const w = out.warn.find((m) => m.includes("standby"));
    expect(w).toBeDefined();
    for (const p of [
      "max_connections=100",
      "max_worker_processes=8",
      "max_wal_senders=10",
      "max_prepared_transactions=0",
      "max_locks_per_transaction=64",
    ]) {
      expect(w).toContain(p);
    }
    expect(w).toContain("walreceiver");
    expect(w).toContain("equal to or greater");
    expect(w).toContain("standbys FIRST");
  });

  test("no replica rows: ok", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(baseMap()), s, OPTS);
    expect(out.warn.some((m) => m.includes("standby"))).toBe(false);
    expect(out.ok.some((m) => m.includes("replica"))).toBe(true);
  });

  test("the replica query ignores base backups and logical walsenders", () => {
    expect(PHYSICAL_REPLICAS_SQL).toContain("'backup'");
    expect(PHYSICAL_REPLICAS_SQL).toContain("logical");
  });
});

describe("failure handling", () => {
  test("a failing query becomes a skipped-check warning, never a throw or a fail", async () => {
    const { s, out } = collector();
    const map = baseMap([
      [collationIndexesSql(15), new Error("permission denied for table pg_index")],
    ]);
    await capacityChecks(fakeDb(map), s, OPTS);
    expect(out.fail).toEqual([]);
    expect(out.warn.some((m) => m.includes("skipped") && m.includes("permission denied"))).toBe(
      true,
    );
    // the other sections still ran
    expect(out.ok.some((m) => m.includes("lock table"))).toBe(true);
  });

  test("an empty database (no rows for any query) neither throws nor fails", async () => {
    const { s, out } = collector();
    await capacityChecks(fakeDb(new Map()), s, OPTS);
    expect(out.fail).toEqual([]);
  });

  test("unparseable source major uses the pre-PG15 column set", async () => {
    const seen: string[] = [];
    const { s } = collector();
    await capacityChecks(fakeDb(new Map(), seen), s, { ...OPTS, fromMajor: Number.NaN });
    expect(seen).toContain(dbCollationSql(0));
    expect(seen.some((q) => q.includes("datlocprovider"))).toBe(false);
  });
});

describe("fmtBytes", () => {
  test("binary units with one decimal", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1536)).toBe("1.5 KiB");
    expect(fmtBytes(300 * 1024 * 1024)).toBe("300.0 MiB");
    expect(fmtBytes(2 * GIB)).toBe("2.0 GiB");
  });
});
