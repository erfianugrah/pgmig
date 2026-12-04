import { describe, expect, test } from "bun:test";
import type { Secrets } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { restoreSchemaCmd } from "../src/steps/bootstrap.ts";
import {
  archFinding,
  type CollationRow,
  charSignedness,
  checkArchitecture,
  checkLibcParity,
  checkLocaleParity,
  checkLockCapacity,
  checkTargetParity,
  type DbLocale,
  diffCollations,
  diffDbLocale,
  gradeLockLoad,
  type LibcSide,
  type LockGucs,
  libcFinding,
  lockTableSlots,
  maxBackends,
  nonAppSchemaRegex,
  parseArch,
  parseCollation,
  parseDbLocale,
  parseLibc,
  SCHEMA_LOAD_IS_ATOMIC,
  staleDbLocale,
  suggestedMaxLocks,
  summarizeRelations,
} from "../src/steps/doctor-target.ts";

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

/** A Db whose `unsafe` answers by matching a substring of the SQL text. */
function fakeDb(routes: [needle: string, rows: unknown[] | (() => unknown[])][]): Db {
  return {
    unsafe: async (sql: string) => {
      for (const [needle, rows] of routes) {
        if (sql.includes(needle)) return typeof rows === "function" ? rows() : rows;
      }
      throw new Error(`fakeDb: no route for SQL: ${sql.slice(0, 80)}`);
    },
  } as unknown as Db;
}

// Defaults of a stock PostgreSQL 17 started with max_connections=20 (the lab target).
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

describe("lock table capacity (lock.c NLOCKENTS)", () => {
  test("MaxBackends: max_connections + autovacuum + worker processes + wal senders + special workers", () => {
    // PG17 and later: two special workers (autovacuum launcher + slotsync worker).
    expect(maxBackends(GUCS_17)).toBe(20 + 3 + 8 + 10 + 2);
    // PG15/16: one (the autovacuum launcher).
    expect(maxBackends({ ...GUCS_17, versionNum: 160004 })).toBe(20 + 3 + 8 + 10 + 1);
  });

  test("slots = max_locks_per_transaction * (MaxBackends + max_prepared_transactions)", () => {
    expect(lockTableSlots(GUCS_17)).toBe(64 * 43);
    expect(lockTableSlots({ ...GUCS_17, maxPrepared: 5 })).toBe(64 * 48);
    expect(lockTableSlots({ ...GUCS_17, maxLocks: 128 })).toBe(128 * 43);
  });

  test("grading: ok below 50%, warn from 50%, fail from 100% when the load is one transaction", () => {
    const slots = 2752;
    expect(gradeLockLoad(0, slots, true).level).toBe("ok");
    expect(gradeLockLoad(1375, slots, true).level).toBe("ok");
    expect(gradeLockLoad(1376, slots, true).level).toBe("warn");
    expect(gradeLockLoad(2751, slots, true).level).toBe("warn");
    expect(gradeLockLoad(2752, slots, true).level).toBe("fail");
    expect(gradeLockLoad(4000, slots, true)).toEqual({ level: "fail", pct: 145 });
  });

  test("grading: a load split over several transactions never fails, only warns", () => {
    expect(gradeLockLoad(4000, 2752, false).level).toBe("warn");
    expect(gradeLockLoad(100, 2752, false).level).toBe("ok");
  });

  test("bootstrap's schema restore is one transaction (derived from the real argv)", () => {
    expect(restoreSchemaCmd("postgres://x", "f.sql")).toContain("--single-transaction");
    expect(SCHEMA_LOAD_IS_ATOMIC).toBe(true);
  });

  test("suggested max_locks_per_transaction brings the load under the warn line, in steps of 64", () => {
    // 4000 relations need slots >= 8000 -> 8000 / 43 backends = 186 -> 192
    expect(suggestedMaxLocks(4000, GUCS_17)).toBe(192);
    // never suggests less than the current value
    expect(suggestedMaxLocks(10, GUCS_17)).toBe(64);
  });

  test("summarizeRelations counts relations and adds a TOAST table + index per toasted relation", () => {
    const s = summarizeRelations([
      { relkind: "r", n: 1000, toasted: 1000 },
      { relkind: "i", n: 1000, toasted: 0 },
      { relkind: "p", n: 2, toasted: 0 },
      { relkind: "I", n: 3, toasted: 0 },
      { relkind: "S", n: 7, toasted: 0 },
      { relkind: "v", n: 4, toasted: 0 },
      { relkind: "m", n: 1, toasted: 1 },
    ]);
    expect(s).toMatchObject({ tables: 1002, indexes: 1003, sequences: 7, views: 5, toast: 2002 });
    expect(s.total).toBe(1002 + 1003 + 7 + 5 + 2002);
  });

  test("nonAppSchemaRegex covers the Supabase-managed schemas incl. wildcard patterns", () => {
    const re = new RegExp(nonAppSchemaRegex());
    expect(re.test("auth")).toBe(true);
    expect(re.test("timescaledb_information")).toBe(true);
    expect(re.test("_timescaledb_catalog")).toBe(true);
    expect(re.test("public")).toBe(false);
    expect(re.test("authx")).toBe(false);
  });

  const relRows = (n: number) => [
    { relkind: "r", n, toasted: n },
    { relkind: "i", n, toasted: 0 },
  ];

  function lockDbs(tgtRelations: number, srcRelations: number, tgt = GUCS_17) {
    const source = fakeDb([
      ["max_locks_per_transaction", [gucRow(GUCS_17)]],
      ["FROM pg_class", relRows(srcRelations)],
    ]);
    const target = fakeDb([
      ["max_locks_per_transaction", [gucRow(tgt)]],
      ["FROM pg_class", tgtRelations === 0 ? [] : relRows(tgtRelations)],
    ]);
    return { source, target };
  }

  test("1000 tables with a PK and a TOAST table need 4000 lock entries; 2752 available -> fail", async () => {
    const { source, target } = lockDbs(0, 1000);
    const s = sink();
    await checkLockCapacity(source, target, { supabaseSource: false }, s);
    expect(s.out).toHaveLength(1);
    const { level, msg } = s.out[0] as (typeof s.out)[number];
    expect(level).toBe("fail");
    expect(msg).toContain("4,000");
    expect(msg).toContain("2,752");
    expect(msg).toContain("145%");
    expect(msg).toContain("max_locks_per_transaction");
    expect(msg).toContain("53200");
    expect(msg).toContain("192"); // the suggested value
  });

  test("a Supabase target gets the CLI remedy, with the ref", async () => {
    const { source, target } = lockDbs(0, 1000);
    const s = sink();
    await checkLockCapacity(
      source,
      target,
      {
        supabaseSource: false,
        targetProvider: "supabase",
        targetRef: "bbbbbbbbbbbbbbbbbbbb",
      },
      s,
    );
    expect(s.out[0]?.msg).toContain(
      "supabase postgres-config update --remote=bbbbbbbbbbbbbbbbbbbb --experimental --config max_locks_per_transaction=192",
    );
  });

  test("500 tables = 2000 of 2752 (73%) -> warn", async () => {
    const { source, target } = lockDbs(0, 500);
    const s = sink();
    await checkLockCapacity(source, target, { supabaseSource: false }, s);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("73%");
  });

  test("a small schema is a pass that still quotes both figures", async () => {
    const { source, target } = lockDbs(0, 20);
    const s = sink();
    await checkLockCapacity(source, target, { supabaseSource: false }, s);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("2,752");
    expect(s.out[0]?.msg).toContain("80");
  });

  test("schema already on the target: nothing left to load, no false fail on a re-run", async () => {
    const { source, target } = lockDbs(1000, 1000);
    const s = sink();
    await checkLockCapacity(source, target, { supabaseSource: false }, s);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("already");
  });

  test("a Supabase source excludes the managed schemas in the count; other sources do not", async () => {
    const seen: string[] = [];
    const mk = (g: LockGucs) =>
      ({
        unsafe: async (sql: string) => {
          if (sql.includes("max_locks_per_transaction")) return [gucRow(g)];
          seen.push(sql);
          return [];
        },
      }) as unknown as Db;
    await checkLockCapacity(mk(GUCS_17), mk(GUCS_17), { supabaseSource: true }, sink());
    expect(seen[0]).toContain("storage");
    seen.length = 0;
    await checkLockCapacity(mk(GUCS_17), mk(GUCS_17), { supabaseSource: false }, sink());
    expect(seen[0]).not.toContain("storage");
  });
});

describe("locale parity", () => {
  const libc17 = {
    d: {
      datlocprovider: "c",
      datcollate: "en_US.utf8",
      datctype: "en_US.utf8",
      datlocale: null,
      datcollversion: null,
    },
    encoding: "UTF8",
    actual_version: "2.36",
  };

  test("parseDbLocale reads a PG17 libc database", () => {
    expect(parseDbLocale(libc17)).toEqual({
      provider: "libc",
      collate: "en_US.utf8",
      ctype: "en_US.utf8",
      locale: null,
      encoding: "UTF8",
      recordedVersion: null,
      actualVersion: "2.36",
    });
  });

  test("parseDbLocale reads an ICU database (PG16 names the locale daticulocale)", () => {
    const l = parseDbLocale({
      d: {
        datlocprovider: "i",
        datcollate: "en_US.UTF-8",
        datctype: "en_US.UTF-8",
        daticulocale: "en-US",
        datcollversion: "153.120",
      },
      encoding: "UTF8",
      actual_version: "153.120",
    });
    expect(l).toMatchObject({ provider: "icu", locale: "en-US", recordedVersion: "153.120" });
  });

  test("parseDbLocale: before PG15 there is no provider column, so the provider is libc", () => {
    const l = parseDbLocale({
      d: { datcollate: "C", datctype: "C" },
      encoding: "UTF8",
      actual_version: null,
    });
    expect(l.provider).toBe("libc");
    expect(l.recordedVersion).toBeNull();
  });

  const base: DbLocale = parseDbLocale(libc17);

  test("identical locales -> no differences", () => {
    expect(diffDbLocale(base, { ...base })).toEqual([]);
  });

  test("spelling differences of the same locale are not differences (UTF-8 vs utf8, C vs POSIX)", () => {
    expect(diffDbLocale(base, { ...base, collate: "en_US.UTF-8", ctype: "EN_US.UTF-8" })).toEqual(
      [],
    );
    const c = { ...base, collate: "C", ctype: "C" };
    expect(diffDbLocale(c, { ...c, collate: "POSIX", ctype: "POSIX" })).toEqual([]);
  });

  test("datcollate differs", () => {
    const d = diffDbLocale(base, { ...base, collate: "C" });
    expect(d).toHaveLength(1);
    expect(d[0]).toContain("datcollate");
    expect(d[0]).toContain("en_US.utf8");
  });

  test("datctype differs", () => {
    const d = diffDbLocale(base, { ...base, ctype: "C.utf8" });
    expect(d.some((x) => x.includes("datctype"))).toBe(true);
  });

  test("provider differs (libc vs icu)", () => {
    const d = diffDbLocale(base, { ...base, provider: "icu", locale: "en-US" });
    expect(
      d.some((x) => x.includes("datlocprovider") && x.includes("libc") && x.includes("icu")),
    ).toBe(true);
  });

  test("same locale, different provider library version", () => {
    const d = diffDbLocale(base, { ...base, actualVersion: "2.31" });
    expect(d).toHaveLength(1);
    expect(d[0]).toContain("2.36");
    expect(d[0]).toContain("2.31");
  });

  test("a recorded version that no longer matches the installed library is reported", () => {
    const stale = staleDbLocale({ ...base, recordedVersion: "2.28", actualVersion: "2.36" });
    expect(stale).toContain("2.28");
    expect(stale).toContain("2.36");
    expect(staleDbLocale(base)).toBeNull();
    expect(staleDbLocale({ ...base, recordedVersion: "2.36", actualVersion: "2.36" })).toBeNull();
  });

  const row = (over: Partial<CollationRow> & { name: string }): CollationRow => ({
    schema: "pg_catalog",
    provider: "icu",
    collate: null,
    ctype: null,
    locale: "de-DE",
    recordedVersion: "153.120",
    actualVersion: "153.120",
    indexes: 2,
    ...over,
  });

  test("parseCollation reads libc and ICU rows (PG16 colliculocale / PG17 colllocale)", () => {
    expect(
      parseCollation({
        schema: "pg_catalog",
        name: "en_US",
        c: {
          collprovider: "c",
          collcollate: "en_US.utf8",
          collctype: "en_US.utf8",
          collversion: "2.36",
        },
        actual_version: "2.36",
        indexes: 3,
      }),
    ).toMatchObject({
      provider: "libc",
      collate: "en_US.utf8",
      recordedVersion: "2.36",
      indexes: 3,
    });
    expect(
      parseCollation({
        schema: "pg_catalog",
        name: "de-DE-x-icu",
        c: { collprovider: "i", colliculocale: "de-DE" },
        actual_version: "153.120",
      }).locale,
    ).toBe("de-DE");
    expect(
      parseCollation({
        schema: "pg_catalog",
        name: "de-DE-x-icu",
        c: { collprovider: "i", colllocale: "de-DE" },
        actual_version: "153.120",
      }).locale,
    ).toBe("de-DE");
  });

  test("a system collation missing on the target is flagged; a user-defined one is not (pg_dump creates it)", () => {
    const src = [
      row({ name: "de-DE-x-icu" }),
      row({ schema: "app", name: "my_ci" }),
      row({
        name: "en_US",
        provider: "libc",
        collate: "en_US.utf8",
        ctype: "en_US.utf8",
        locale: null,
      }),
    ];
    const tgt = [row({ name: "de-DE-x-icu" })];
    const f = diffCollations(src, tgt);
    expect(f.missing.map((c) => c.name)).toEqual(["en_US"]);
  });

  test("present on both with another locale definition", () => {
    const f = diffCollations([row({ name: "x" })], [row({ name: "x", locale: "fr-FR" })]);
    expect(f.definitionDiffers).toHaveLength(1);
    expect(f.missing).toEqual([]);
  });

  test("present on both, same definition, installed library versions differ", () => {
    const f = diffCollations(
      [row({ name: "x", actualVersion: "153.120" })],
      [row({ name: "x", actualVersion: "154.1", recordedVersion: "154.1" })],
    );
    expect(f.versionDiffers).toHaveLength(1);
    expect(f.definitionDiffers).toEqual([]);
  });

  test("recorded vs installed version on either side", () => {
    const f = diffCollations(
      [row({ name: "x", recordedVersion: "2.28", actualVersion: "2.36", provider: "libc" })],
      [row({ name: "x", provider: "libc", recordedVersion: "2.31", actualVersion: "2.36" })],
    );
    expect(f.sourceStale.map((c) => c.name)).toEqual(["x"]);
    expect(f.targetStale.map((c) => c.name)).toEqual(["x"]);
  });

  test("null versions (C, POSIX, providers that record none) never count as a mismatch", () => {
    const f = diffCollations(
      [row({ name: "x", recordedVersion: null, actualVersion: null })],
      [row({ name: "x", recordedVersion: null, actualVersion: null })],
    );
    expect(f).toEqual({
      missing: [],
      definitionDiffers: [],
      versionDiffers: [],
      sourceStale: [],
      targetStale: [],
    });
  });

  // Database-level + collation-level through the fake Db.
  const dbRow = (collate: string, actual = "2.36") => ({
    d: {
      datlocprovider: "c",
      datcollate: collate,
      datctype: collate,
      datlocale: null,
      datcollversion: null,
    },
    encoding: "UTF8",
    actual_version: actual,
  });
  const verRow = (n = 170012) => [{ version_num: n }];

  test("matching locales: one pass line", async () => {
    const mk = () =>
      fakeDb([
        ["server_version_num", verRow()],
        ["FROM pg_database", [dbRow("en_US.utf8")]],
        ["FROM pg_index", []],
      ]);
    const s = sink();
    await checkLocaleParity(mk(), mk(), { supabaseSource: false }, s);
    expect(s.out.filter((o) => o.level !== "ok")).toEqual([]);
    expect(s.out.some((o) => o.msg.includes("en_US.utf8"))).toBe(true);
  });

  test("datcollate mismatch warns once, saying what sort order depends on", async () => {
    const source = fakeDb([
      ["server_version_num", verRow()],
      ["FROM pg_database", [dbRow("en_US.utf8")]],
      ["FROM pg_index", []],
    ]);
    const target = fakeDb([
      ["server_version_num", verRow()],
      ["FROM pg_database", [dbRow("C")]],
      ["FROM pg_index", []],
    ]);
    const s = sink();
    await checkLocaleParity(source, target, { supabaseSource: false }, s);
    const warns = s.out.filter((o) => o.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("datcollate");
    expect(warns[0]?.msg).toContain("sort order");
    expect(s.out.some((o) => o.level === "fail")).toBe(false);
  });

  test("a system collation used by an indexed source column but absent on the target fails", async () => {
    const source = fakeDb([
      ["server_version_num", verRow()],
      ["FROM pg_database", [dbRow("en_US.utf8")]],
      [
        "FROM pg_index",
        [
          {
            schema: "pg_catalog",
            name: "en_US",
            c: {
              collprovider: "c",
              collcollate: "en_US.utf8",
              collctype: "en_US.utf8",
              collversion: "2.36",
            },
            actual_version: "2.36",
            indexes: 4,
          },
        ],
      ],
    ]);
    const target = fakeDb([
      ["server_version_num", verRow()],
      ["FROM pg_database", [dbRow("en_US.utf8")]],
      ["jsonb_to_recordset", []],
    ]);
    const s = sink();
    await checkLocaleParity(source, target, { supabaseSource: false }, s);
    const fails = s.out.filter((o) => o.level === "fail");
    expect(fails).toHaveLength(1);
    expect(fails[0]?.msg).toContain('"en_US"');
    expect(fails[0]?.msg).toContain("4 index");
    expect(fails[0]?.msg).toContain("does not exist");
  });
});

describe("architecture", () => {
  const V_ARM =
    "PostgreSQL 17.12 (Debian 17.12-1.pgdg12+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit";
  const V_X86 =
    "PostgreSQL 15.1 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 7.3.1 20180712 (Red Hat 7.3.1-12), 64-bit";
  const V_MAC =
    "PostgreSQL 16.4 on aarch64-apple-darwin23.6.0, compiled by Apple clang version 15.0.0, 64-bit";
  const V_WIN = "PostgreSQL 14.5, compiled by Visual C++ build 1914, 64-bit";

  test("parseArch takes the CPU out of the platform triple", () => {
    expect(parseArch(V_ARM)).toBe("aarch64");
    expect(parseArch(V_X86)).toBe("x86_64");
    expect(parseArch(V_MAC)).toBe("aarch64");
    expect(parseArch("PostgreSQL 16.1 on arm64-apple-darwin, compiled by clang")).toBe("aarch64");
    expect(
      parseArch("PostgreSQL 16.1 on amd64-portbld-freebsd14.0, compiled by FreeBSD clang"),
    ).toBe("x86_64");
    expect(parseArch(V_WIN)).toBeNull();
    expect(parseArch("")).toBeNull();
  });

  test("char signedness: x86 signed, ARM unsigned (pg_upgrade docs); unlisted CPUs unknown", () => {
    expect(charSignedness("x86_64")).toBe("signed");
    expect(charSignedness("aarch64")).toBe("unsigned");
    expect(charSignedness("arm")).toBe("unsigned");
    expect(charSignedness("s390x")).toBeNull();
  });

  test("aarch64 -> x86_64 warns, and says physical copies are affected, logical ones are not", () => {
    const f = archFinding(V_ARM, V_X86);
    expect(f?.level).toBe("warn");
    expect(f?.message).toContain("aarch64");
    expect(f?.message).toContain("x86_64");
    expect(f?.message).toContain("pg_trgm");
    expect(f?.message).toContain("physical");
    expect(f?.message).toContain("logical");
    expect(f?.message).toContain("nothing to change");
  });

  test("same architecture -> a pass line", () => {
    const f = archFinding(V_ARM, V_MAC);
    expect(f?.level).toBe("ok");
    expect(f?.message).toContain("aarch64");
  });

  test("either side unparseable -> no finding (nothing to compare)", () => {
    expect(archFinding(V_WIN, V_X86)).toBeNull();
    expect(archFinding(V_ARM, V_WIN)).toBeNull();
  });

  test("two CPUs not covered by the docs differ but their signedness is unknown: still a warn, no claim", () => {
    const f = archFinding(
      "PostgreSQL 17.1 on s390x-ibm-linux-gnu, compiled by gcc",
      "PostgreSQL 17.1 on ppc64le-linux-gnu, compiled by gcc",
    );
    expect(f?.level).toBe("warn");
    expect(f?.message).not.toContain("signed char");
  });

  test("checkArchitecture reads version() on both sides", async () => {
    const s = sink();
    await checkArchitecture(
      fakeDb([["version()", [{ v: V_ARM }]]]),
      fakeDb([["version()", [{ v: V_X86 }]]]),
      s,
    );
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
  });
});

describe("libc flavor (glibc vs musl)", () => {
  // Captured 2026-12-04 from `select version()` in the official images.
  const V_ALPINE =
    "PostgreSQL 17.12 on aarch64-unknown-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit";
  const V_DEBIAN =
    "PostgreSQL 17.12 (Debian 17.12-1.pgdg12+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit";
  const V_SUPABASE =
    "PostgreSQL 17.12 on aarch64-unknown-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit";

  test("parseLibc reads the C library out of the platform triple", () => {
    expect(parseLibc(V_ALPINE)).toBe("musl");
    expect(parseLibc(V_DEBIAN)).toBe("glibc");
    expect(parseLibc(V_SUPABASE)).toBe("glibc");
    // other spellings of the same two triples
    expect(
      parseLibc("PostgreSQL 16.4 on x86_64-pc-linux-musl, compiled by gcc (Alpine 13.2.1)"),
    ).toBe("musl");
    expect(parseLibc("PostgreSQL 15.1 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 7.3.1")).toBe(
      "glibc",
    );
    expect(parseLibc("PostgreSQL 16.1 on arm-unknown-linux-gnueabihf, compiled by gcc")).toBe(
      "glibc",
    );
  });

  test("parseLibc: platforms without a glibc/musl choice, and strings it cannot read, give null", () => {
    expect(
      parseLibc("PostgreSQL 16.4 on aarch64-apple-darwin23.6.0, compiled by Apple clang"),
    ).toBe(null);
    expect(parseLibc("PostgreSQL 14.5, compiled by Visual C++ build 1914, 64-bit")).toBeNull();
    expect(parseLibc("")).toBeNull();
  });

  // A database whose libc locale is en_US.utf8: aware = 'a' < 'B' under the default collation.
  const side = (over: Partial<LibcSide> = {}): LibcSide => ({
    libc: "glibc",
    provider: "libc",
    collate: "en_US.utf8",
    localeAware: true,
    ...over,
  });
  const musl = (over: Partial<LibcSide> = {}) =>
    side({ libc: "musl", localeAware: false, ...over });

  test("glibc source, musl target, default locale en_US.utf8 on both: warn, the locale name matches but the order does not", () => {
    const f = libcFinding(side(), musl());
    expect(f?.level).toBe("warn");
    const m = f?.message ?? "";
    expect(m).toContain("glibc");
    expect(m).toContain("musl");
    expect(m).toContain("codepoint");
    expect(m).toContain("'a' < 'B'");
    expect(m).toContain("target"); // names the codepoint side
    // remedies: ICU, a glibc image, or an explicit COLLATE "C" for the order the other side had
    expect(m).toContain("ICU");
    expect(m).toContain("glibc-based");
    expect(m).toContain('COLLATE "C"');
  });

  test("musl source, glibc target: the SOURCE is the codepoint side", () => {
    const f = libcFinding(musl(), side());
    expect(f?.level).toBe("warn");
    expect(f?.message).toContain(
      "source database names libc locale en_US.utf8 but orders text by codepoint",
    );
    expect(f?.message).toContain("target database orders text by locale en_US.utf8");
  });

  test("a Supabase-style target (glibc, ICU default) behind a musl libc source still warns", () => {
    const f = libcFinding(musl(), side({ provider: "icu", collate: "en_US.UTF-8" }));
    expect(f?.level).toBe("warn");
  });

  test("same C library on both sides: nothing to report", () => {
    expect(libcFinding(side(), side())).toBeNull();
    expect(libcFinding(musl(), musl())).toBeNull();
  });

  test("libraries differ but no libc locale is in use (C or ICU defaults): a pass, no warning", () => {
    const c = side({ collate: "C", localeAware: false });
    const f = libcFinding(c, musl({ collate: "C" }));
    expect(f?.level).toBe("ok");
    expect(f?.message).toContain("no libc locale in use");
    const icu = libcFinding(
      side({ provider: "icu", collate: null, localeAware: true }),
      musl({ provider: "icu", collate: null, localeAware: true }),
    );
    expect(icu?.level).toBe("ok");
    // C.UTF-8 is codepoint order under both libraries: not a locale in use
    expect(libcFinding(side({ collate: "C.UTF-8" }), musl({ collate: "C.UTF-8" }))?.level).toBe(
      "ok",
    );
  });

  test("the sort probe alone: same datcollate, libraries unknown, order differs -> warn without naming a library", () => {
    const f = libcFinding(side({ libc: null }), side({ libc: null, localeAware: false }));
    expect(f?.level).toBe("warn");
    expect(f?.message).toContain("codepoint");
    expect(f?.message).not.toContain("glibc");
    // identical behaviour on both sides: nothing
    expect(libcFinding(side({ libc: null }), side({ libc: null }))).toBeNull();
  });

  test("libraries differ and the probe could not run: still warns, says the order was not measured", () => {
    const f = libcFinding(side({ localeAware: null }), musl({ localeAware: null }));
    expect(f?.level).toBe("warn");
    expect(f?.message).toContain("not measured");
  });

  // ── through the fake Db ──
  const dbRow = (collate: string, provider = "c") => ({
    d: {
      datlocprovider: provider,
      datcollate: collate,
      datctype: collate,
      datlocale: null,
      datcollversion: null,
    },
    encoding: "UTF8",
    actual_version: null,
  });
  const mk = (version: string, aware: boolean | null, collate = "en_US.utf8") =>
    fakeDb([
      ["version()", [{ v: version }]],
      ["server_version_num", [{ version_num: 170012 }]],
      ["FROM pg_database", [dbRow(collate)]],
      ...(aware === null
        ? []
        : ([["locale_aware", [{ locale_aware: aware }]]] as [string, unknown[]][])),
    ]);

  test("checkLibcParity: Debian source, Alpine target (the postgres:17-alpine case): one warn", async () => {
    const s = sink();
    await checkLibcParity(mk(V_DEBIAN, true), mk(V_ALPINE, false), s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("musl");
  });

  test("checkLibcParity: same image on both sides is silent", async () => {
    const s = sink();
    await checkLibcParity(mk(V_DEBIAN, true), mk(V_SUPABASE, true), s);
    expect(s.out).toEqual([]);
  });

  test("checkLibcParity: a failing sort probe does not hide the library difference", async () => {
    const s = sink();
    await checkLibcParity(mk(V_DEBIAN, null), mk(V_ALPINE, null), s);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("not measured");
  });

  test("checkLibcParity: the probe compares text under the default collation, nothing else", async () => {
    const seen: string[] = [];
    const db = {
      unsafe: async (sql: string) => {
        seen.push(sql);
        if (sql.includes("version()")) return [{ v: V_DEBIAN }];
        if (sql.includes("server_version_num")) return [{ version_num: 170012 }];
        if (sql.includes("FROM pg_database")) return [dbRow("en_US.utf8")];
        return [{ locale_aware: true }];
      },
    } as unknown as Db;
    await checkLibcParity(db, db, sink());
    const probe = seen.find((q) => q.includes("locale_aware")) ?? "";
    expect(probe).toContain("'a'::text < 'B'::text");
    expect(probe).not.toMatch(/COLLATE/i);
  });
});

describe("checkTargetParity", () => {
  const secrets = {
    SOURCE_DB_URL: "postgres://u:p@src.example.com:5432/postgres",
    TARGET_DB_URL: "postgres://u:p@dst.example.com:5432/postgres",
  } as Secrets;

  test("a failing query downgrades to a warn and the other checks still run", async () => {
    const source = {
      unsafe: async (sql: string) => {
        if (sql.includes("max_locks_per_transaction")) throw new Error("permission denied");
        if (sql.includes("version()")) return [{ v: "PostgreSQL 17.1 on x86_64-pc-linux-gnu, c" }];
        if (sql.includes("server_version_num")) return [{ version_num: 170001 }];
        if (sql.includes("FROM pg_database"))
          return [
            {
              d: { datlocprovider: "c", datcollate: "C", datctype: "C" },
              encoding: "UTF8",
              actual_version: null,
            },
          ];
        return [];
      },
    } as unknown as Db;
    const s = sink();
    await checkTargetParity(source, source, secrets, s);
    expect(s.out.some((o) => o.level === "warn" && o.msg.includes("permission denied"))).toBe(true);
    expect(s.out.some((o) => o.msg.includes("x86_64"))).toBe(true);
    expect(s.out.some((o) => o.msg.includes("locale"))).toBe(true);
  });

  test("allSchemas drops the managed-schema exclusion from the relation count (bootstrap --all-schemas)", async () => {
    const supabase = {
      SOURCE_DB_URL: "postgresql://postgres:pw@db.abcdefghijklmnop.supabase.co:5432/postgres",
      TARGET_DB_URL: "postgres://u:p@dst.example.com:5432/postgres",
    } as Secrets;
    const relationQueries = async (opts?: { allSchemas?: boolean }) => {
      const seen: string[] = [];
      const db = {
        unsafe: async (sql: string) => {
          seen.push(sql);
          throw new Error("stop here, only the statements matter");
        },
      } as unknown as Db;
      await checkTargetParity(db, db, supabase, sink(), opts);
      return seen.filter((q) => q.includes("FROM pg_class"));
    };
    const appOnly = await relationQueries();
    expect(appOnly.length).toBeGreaterThan(0);
    for (const q of appOnly) expect(q).toContain("storage");
    const everything = await relationQueries({ allSchemas: true });
    expect(everything.length).toBe(appOnly.length);
    for (const q of everything) expect(q).not.toContain("storage");
  });
});
