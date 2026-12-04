import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import {
  announceSlotCap,
  checkSlotRetention,
  formatDuration,
  idleTimeoutVerdict,
  measureWalRate,
  parseIdleSlotTimeout,
  parseSlotCap,
  pickWalRate,
  readIdleSlotTimeout,
  resolveWatchdogLimit,
  retentionVerdict,
  secondsUntil,
  suggestWatchdogMb,
  walRateBytesPerSec,
} from "../src/steps/slot-retention.ts";

const MIB = 1_048_576;

describe("parseSlotCap - pg_settings row to cap", () => {
  test("-1 is unlimited", () => {
    expect(parseSlotCap({ setting: "-1", unit: "MB" })).toEqual({ kind: "unlimited" });
  });

  test("a megabyte value is a limit", () => {
    expect(parseSlotCap({ setting: "512", unit: "MB" })).toEqual({ kind: "limited", mb: 512 });
    expect(parseSlotCap({ setting: "4096", unit: "MB" })).toEqual({ kind: "limited", mb: 4096 });
  });

  test("0 is a limit, not unlimited (slots keep nothing beyond max_wal_size)", () => {
    expect(parseSlotCap({ setting: "0", unit: "MB" })).toEqual({ kind: "limited", mb: 0 });
  });

  test("no row means the parameter does not exist (PG < 13)", () => {
    expect(parseSlotCap(undefined)).toEqual({ kind: "absent" });
  });

  test("an unexpected unit throws instead of being read as megabytes", () => {
    expect(() => parseSlotCap({ setting: "512", unit: "kB" })).toThrow(/unit/);
  });

  test("a non-numeric setting throws", () => {
    expect(() => parseSlotCap({ setting: "lots", unit: "MB" })).toThrow(/setting/);
  });
});

describe("walRateBytesPerSec", () => {
  test("bytes over elapsed seconds", () => {
    expect(walRateBytesPerSec({ bytes: 1000, atSec: 10 }, { bytes: 4000, atSec: 13 })).toBe(1000);
  });

  test("an idle source reads 0, not null", () => {
    expect(walRateBytesPerSec({ bytes: 5, atSec: 1 }, { bytes: 5, atSec: 4 })).toBe(0);
  });

  test("no elapsed time or a backwards LSN has no rate", () => {
    expect(walRateBytesPerSec({ bytes: 5, atSec: 1 }, { bytes: 9, atSec: 1 })).toBeNull();
    expect(walRateBytesPerSec({ bytes: 9, atSec: 1 }, { bytes: 5, atSec: 4 })).toBeNull();
  });
});

describe("pickWalRate - the higher of the sample and the long average", () => {
  test("takes the sample when it is higher", () => {
    const r = pickWalRate({ bps: 3 * MIB, seconds: 3 }, { bps: 1 * MIB, seconds: 86_400 });
    expect(r?.bps).toBe(3 * MIB);
    expect(r?.basis).toContain("3s sample");
  });

  test("takes the average when the sample hit a quiet moment", () => {
    const r = pickWalRate({ bps: 0, seconds: 3 }, { bps: 2 * MIB, seconds: 2 * 86_400 });
    expect(r?.bps).toBe(2 * MIB);
    expect(r?.basis).toContain("average");
    expect(r?.basis).toContain("2d");
  });

  test("one source missing uses the other; both missing is null", () => {
    expect(pickWalRate({ bps: MIB, seconds: 3 }, null)?.bps).toBe(MIB);
    expect(pickWalRate(null, { bps: MIB, seconds: 60 })?.bps).toBe(MIB);
    expect(pickWalRate(null, null)).toBeNull();
  });
});

describe("secondsUntil - time for a stalled subscriber to reach a limit", () => {
  test("remaining bytes over the rate", () => {
    // 512 MiB at 2 MiB/s from an empty slot.
    expect(secondsUntil(512, 0, 2 * MIB)).toBe(256);
  });

  test("starts from what the slot already retains", () => {
    expect(secondsUntil(512, 256 * MIB, 2 * MIB)).toBe(128);
  });

  test("already at or past the limit is 0", () => {
    expect(secondsUntil(512, 512 * MIB, MIB)).toBe(0);
    expect(secondsUntil(512, 900 * MIB, MIB)).toBe(0);
  });

  test("no rate or an idle source has no estimate", () => {
    expect(secondsUntil(512, 0, null)).toBeNull();
    expect(secondsUntil(512, 0, 0)).toBeNull();
  });
});

describe("formatDuration", () => {
  test.each([
    [0.4, "<1s"],
    [45, "45s"],
    [160, "2m 40s"],
    [3600, "1h 0m"],
    [3 * 3600 + 12 * 60 + 5, "3h 12m"],
    [26 * 3600, "1d 2h"],
    [40 * 86_400, ">30d"],
  ])("%p seconds -> %p", (sec, out) => {
    expect(formatDuration(sec)).toBe(out);
  });
});

describe("suggestWatchdogMb", () => {
  test("leaves a quarter of the cap as headroom", () => {
    expect(suggestWatchdogMb(512)).toBe(384);
    expect(suggestWatchdogMb(4096)).toBe(3072);
  });

  test("never suggests less than 1", () => {
    expect(suggestWatchdogMb(0)).toBe(1);
    expect(suggestWatchdogMb(1)).toBe(1);
  });
});

describe("resolveWatchdogLimit - explicit setting, else derived from the live cap (work-pgmig#38)", () => {
  test("unset with a 512 MB cap derives 75% of it", () => {
    expect(resolveWatchdogLimit(undefined, { kind: "limited", mb: 512 })).toEqual({
      mb: 384,
      source: "derived",
    });
  });

  test("the derivation is suggestWatchdogMb, the value doctor suggests", () => {
    for (const mb of [1, 100, 512, 4096, 10_000]) {
      expect(resolveWatchdogLimit(undefined, { kind: "limited", mb }).mb).toBe(
        suggestWatchdogMb(mb),
      );
    }
  });

  test("unset with an unlimited cap keeps the 2048 MB default", () => {
    expect(resolveWatchdogLimit(undefined, { kind: "unlimited" })).toEqual({
      mb: 2048,
      source: "default",
    });
  });

  test("unset with an unreadable cap (null) keeps the 2048 MB default", () => {
    expect(resolveWatchdogLimit(undefined, null)).toEqual({ mb: 2048, source: "default" });
  });

  test("unset on a source without the parameter (PG < 13) keeps the default", () => {
    expect(resolveWatchdogLimit(undefined, { kind: "absent" })).toEqual({
      mb: 2048,
      source: "default",
    });
  });

  test("an explicit setting wins over a lower cap, and the verdict warns about it", () => {
    const cap = { kind: "limited", mb: 512 } as const;
    const limit = resolveWatchdogLimit(1000, cap);
    expect(limit).toEqual({ mb: 1000, source: "config" });
    const v = retentionVerdict({
      cap,
      watchdogMb: limit.mb,
      watchdogSource: limit.source,
      retainedBytes: 0,
      rate: null,
    });
    expect(v.level).toBe("warn");
    expect(v.message).toContain("watchdog.maxRetainedWalMb=1000");
    expect(v.message).toContain("max_slot_wal_keep_size=512MB");
  });

  test("an explicit setting below the cap is kept and does not warn", () => {
    const cap = { kind: "limited", mb: 4096 } as const;
    const limit = resolveWatchdogLimit(1000, cap);
    expect(limit).toEqual({ mb: 1000, source: "config" });
    const v = retentionVerdict({
      cap,
      watchdogMb: limit.mb,
      watchdogSource: limit.source,
      retainedBytes: 0,
      rate: null,
    });
    expect(v.level).toBe("ok");
  });

  test("an explicit 2048 is explicit: it is not replaced by the derived value", () => {
    expect(resolveWatchdogLimit(2048, { kind: "limited", mb: 512 })).toEqual({
      mb: 2048,
      source: "config",
    });
  });

  test("a derived limit is always below the cap it came from, so it never warns", () => {
    for (const mb of [2, 100, 512, 4096]) {
      const cap = { kind: "limited", mb } as const;
      const limit = resolveWatchdogLimit(undefined, cap);
      expect(limit.mb).toBeLessThan(mb);
      const v = retentionVerdict({
        cap,
        watchdogMb: limit.mb,
        watchdogSource: limit.source,
        retainedBytes: 0,
        rate: null,
      });
      expect(v.level).toBe("ok");
    }
  });
});

describe("retentionVerdict - says where the watchdog limit came from", () => {
  test("a derived limit names the 75% rule and the unset option", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 512 },
      watchdogMb: 384,
      watchdogSource: "derived",
      retainedBytes: 0,
      rate: null,
    });
    expect(v.level).toBe("ok");
    expect(v.message).toContain("max_slot_wal_keep_size=512MB");
    expect(v.message).toContain("384MB");
    expect(v.message).toContain("75% of the cap");
    expect(v.message).toContain("watchdog.maxRetainedWalMb not set");
  });

  test("the default against an unlimited cap says it is the default", () => {
    const v = retentionVerdict({
      cap: { kind: "unlimited" },
      watchdogMb: 2048,
      watchdogSource: "default",
      retainedBytes: 0,
      rate: null,
    });
    expect(v.message).toContain("2048MB, default");
    expect(v.message).toContain("watchdog.maxRetainedWalMb not set");
  });

  test("an explicit limit says it was set in config", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 4096 },
      watchdogMb: 2048,
      watchdogSource: "config",
      retainedBytes: 0,
      rate: null,
    });
    expect(v.message).toContain("2048MB, set in watchdog.maxRetainedWalMb");
  });

  test("no source given reads as an explicit setting", () => {
    const v = retentionVerdict({
      cap: { kind: "unlimited" },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate: null,
    });
    expect(v.message).toContain("set in watchdog.maxRetainedWalMb");
  });
});

describe("parseIdleSlotTimeout - pg_settings row to the PG18 idle timeout", () => {
  test("no row means the parameter does not exist (PG < 18)", () => {
    expect(parseIdleSlotTimeout(undefined)).toEqual({ kind: "absent" });
  });

  test("0 is the default and means disabled", () => {
    expect(parseIdleSlotTimeout({ setting: "0", unit: "s" })).toEqual({ kind: "disabled" });
  });

  test("a positive value is a timeout in seconds", () => {
    expect(parseIdleSlotTimeout({ setting: "300", unit: "s" })).toEqual({
      kind: "timeout",
      seconds: 300,
    });
    expect(parseIdleSlotTimeout({ setting: "86400", unit: "s" })).toEqual({
      kind: "timeout",
      seconds: 86_400,
    });
  });

  test("an unexpected unit or a non-number throws instead of being read as seconds", () => {
    expect(() => parseIdleSlotTimeout({ setting: "5", unit: "min" })).toThrow(/unit/);
    expect(() => parseIdleSlotTimeout({ setting: "5", unit: null })).toThrow(/unit/);
    expect(() => parseIdleSlotTimeout({ setting: "soon", unit: "s" })).toThrow(/setting/);
    expect(() => parseIdleSlotTimeout({ setting: "-1", unit: "s" })).toThrow(/setting/);
  });
});

describe("idleTimeoutVerdict", () => {
  test("PG < 18 has nothing to say", () => {
    expect(idleTimeoutVerdict({ kind: "absent" })).toBeNull();
  });

  test("disabled is ok and says no slot is invalidated for being idle", () => {
    const v = idleTimeoutVerdict({ kind: "disabled" });
    expect(v?.level).toBe("ok");
    expect(v?.message).toContain("idle_replication_slot_timeout=0");
  });

  test("a timeout warns with the value, the docs' meaning, the consequence and the fix", () => {
    const v = idleTimeoutVerdict({ kind: "timeout", seconds: 3600 });
    expect(v?.level).toBe("warn");
    const m = v?.message ?? "";
    expect(m).toContain("idle_replication_slot_timeout=3600s");
    expect(m).toContain("1h 0m");
    // the docs' wording: inactive = not used by a replication connection, invalidated at checkpoint
    expect(m).toContain("not used by a replication connection");
    expect(m).toContain("checkpoint");
    expect(m).toContain("independently of max_slot_wal_keep_size");
    expect(m).toContain("cannot resume");
    expect(m).toContain("idle_replication_slot_timeout = 0");
    expect(m).toContain("https://www.postgresql.org/docs/18/runtime-config-replication.html");
  });
});

describe("retentionVerdict - does the watchdog fire before Postgres drops the slot?", () => {
  const rate = { bps: 2 * MIB, basis: "3s sample" };

  test("watchdog below the cap is ok and says it fires first", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 4096 },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate,
    });
    expect(v.level).toBe("ok");
    expect(v.message).toContain("max_slot_wal_keep_size=4096MB");
    expect(v.message).toContain("fires first");
    // 2048 MiB at 2 MiB/s = 17m 4s; 4096 MiB = 34m 8s.
    expect(v.detail).toContain("34m 8s");
    expect(v.detail).toContain("17m 4s");
  });

  test("watchdog equal to the cap warns: the watchdog cannot fire first", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 2048 },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate,
    });
    expect(v.level).toBe("warn");
  });

  test("watchdog above the cap warns with both fixes and the loss estimate", () => {
    // pgmig default watchdog (2048) against a 512 MB cap.
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 512 },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate,
    });
    expect(v.level).toBe("warn");
    expect(v.message).toContain("watchdog.maxRetainedWalMb=2048");
    expect(v.message).toContain("max_slot_wal_keep_size=512MB");
    expect(v.message).toContain("wal_status=lost");
    // 512 MiB at 2 MiB/s = 4m 16s to loss.
    expect(v.message).toContain("4m 16s");
    // lower the watchdog (75% of 512 = 384) or raise the cap
    expect(v.message).toContain("below 512");
    expect(v.message).toContain("384");
    expect(v.message).toContain("postgres-config update");
  });

  test("the warning still reads when the rate is unknown", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 512 },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate: null,
    });
    expect(v.level).toBe("warn");
    expect(v.message).not.toContain("NaN");
    expect(v.message).not.toContain("undefined");
  });

  test("a slot that already retains past the cap reads as lost at once", () => {
    const v = retentionVerdict({
      cap: { kind: "limited", mb: 512 },
      watchdogMb: 2048,
      retainedBytes: 600 * MIB,
      rate,
    });
    expect(v.message).toContain("<1s");
  });

  test("an unlimited cap is ok: the watchdog is the only guard", () => {
    const v = retentionVerdict({
      cap: { kind: "unlimited" },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate,
    });
    expect(v.level).toBe("ok");
    expect(v.message).toContain("unlimited");
    expect(v.message).toContain("only guard");
    expect(v.detail).toContain("17m 4s");
  });

  test("a source without the parameter (PG < 13) is ok", () => {
    const v = retentionVerdict({
      cap: { kind: "absent" },
      watchdogMb: 2048,
      retainedBytes: 0,
      rate: null,
    });
    expect(v.level).toBe("ok");
    expect(v.message).toContain("PG < 13");
  });
});

// --- readers against a fake Db: answers `unsafe` by a substring of the SQL text ---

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

/** `undefined` leaves watchdog.maxRetainedWalMb unset, as a config without the key does. */
const cfg = (watchdogMb?: number) =>
  ConfigSchema.parse({
    source: { ref: "a".repeat(20) },
    target: { ref: "b".repeat(20) },
    replication: { tables: ["public.t"], slot: "slot_x" },
    reconcile: { tables: [{ name: "public.t" }] },
    watchdog: watchdogMb === undefined ? {} : { maxRetainedWalMb: watchdogMb },
  });

function sink() {
  const out: { level: "ok" | "warn"; msg: string }[] = [];
  return {
    out,
    ok: (msg: string) => out.push({ level: "ok", msg }),
    warn: (msg: string) => out.push({ level: "warn", msg }),
  };
}

/** Two LSN samples 2 s apart at 1 MiB/s, then pg_stat_wal averaging 0.5 MiB/s over a day. */
function walRoutes(
  settingMb: string | null,
  opts: { statWal?: boolean; idleSeconds?: string } = {},
) {
  let lsnCalls = 0;
  return [
    ["max_slot_wal_keep_size", settingMb === null ? [] : [{ setting: settingMb, unit: "MB" }]],
    [
      "idle_replication_slot_timeout",
      opts.idleSeconds === undefined ? [] : [{ setting: opts.idleSeconds, unit: "s" }],
    ],
    ["pg_replication_slots", []],
    [
      "pg_current_wal_lsn",
      () => {
        lsnCalls++;
        return [
          {
            bytes: lsnCalls === 1 ? 1_000_000 : 1_000_000 + 2 * MIB,
            t: lsnCalls === 1 ? 100 : 102,
          },
        ];
      },
    ],
    [
      "pg_stat_wal",
      opts.statWal === false
        ? () => {
            throw new Error('relation "pg_stat_wal" does not exist');
          }
        : [{ bytes: 0.5 * MIB * 86_400, secs: 86_400 }],
    ],
  ] as [string, unknown[] | (() => unknown[])][];
}

describe("measureWalRate", () => {
  test("samples the LSN twice and reads the stats average", async () => {
    const slept: number[] = [];
    const r = await measureWalRate(fakeDb(walRoutes("512")), {
      sampleMs: 2000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(slept).toEqual([2000]);
    // sample 1 MiB/s beats the 0.5 MiB/s average
    expect(r?.bps).toBe(MIB);
    expect(r?.basis).toContain("2s sample");
  });

  test("pg_stat_wal missing (PG < 14) leaves the sample alone", async () => {
    const r = await measureWalRate(fakeDb(walRoutes("512", { statWal: false })), {
      sampleMs: 2000,
      sleep: async () => {},
    });
    expect(r?.bps).toBe(MIB);
  });

  test("no readable WAL position gives null, never throws", async () => {
    const db = fakeDb([
      [
        "pg_current_wal_lsn",
        () => {
          throw new Error("recovery is in progress");
        },
      ],
      [
        "pg_stat_wal",
        () => {
          throw new Error("nope");
        },
      ],
    ]);
    expect(await measureWalRate(db, { sampleMs: 10, sleep: async () => {} })).toBeNull();
  });
});

describe("checkSlotRetention - the doctor check", () => {
  const opts = { sampleMs: 2000, sleep: async () => {} };

  test("default watchdog against a 512 MB cap warns", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("512")), cfg(2048), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("512MB");
  });

  test("a watchdog under the cap passes", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("4096")), cfg(2048), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("ok");
  });

  test("unlimited passes", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("-1")), cfg(2048), s, opts);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("unlimited");
  });

  test("an unreadable cap is one warning, not a throw", async () => {
    const db = fakeDb([
      [
        "pg_settings",
        () => {
          throw new Error("permission denied");
        },
      ],
    ]);
    const s = sink();
    await checkSlotRetention(db, cfg(2048), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("permission denied");
  });

  test("our own slot's retained WAL is the starting point", async () => {
    const routes = walRoutes("512");
    routes[1] = ["pg_replication_slots", [{ retained_bytes: 500 * MIB }]];
    const s = sink();
    await checkSlotRetention(fakeDb(routes), cfg(2048), s, opts);
    // 12 MiB left at 1 MiB/s
    expect(s.out[0]?.msg).toContain("12s");
  });

  test("an unset watchdog against a 512 MB cap derives 384 MB and passes (work-pgmig#38)", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("512")), cfg(), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("max_slot_wal_keep_size=512MB");
    expect(s.out[0]?.msg).toContain("384MB");
    expect(s.out[0]?.msg).toContain("75% of the cap");
  });

  test("an unset watchdog against an unlimited cap keeps 2048 MB and says it is the default", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("-1")), cfg(), s, opts);
    expect(s.out[0]?.level).toBe("ok");
    expect(s.out[0]?.msg).toContain("2048MB, default");
  });

  test("an explicit 1000 against a 512 MB cap still warns", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("512")), cfg(1000), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("watchdog.maxRetainedWalMb=1000");
  });

  test("an unreadable cap with an unset watchdog names the 2048 MB default", async () => {
    const db = fakeDb([
      [
        "max_slot_wal_keep_size",
        () => {
          throw new Error("permission denied");
        },
      ],
    ]);
    const s = sink();
    await checkSlotRetention(db, cfg(), s, opts);
    expect(s.out).toHaveLength(1);
    expect(s.out[0]?.level).toBe("warn");
    expect(s.out[0]?.msg).toContain("2048MB, default");
  });
});

describe("doctor: idle_replication_slot_timeout (PG18+, work-pgmig#39)", () => {
  const opts = { sampleMs: 2000, sleep: async () => {} };

  test("a nonzero timeout adds a warning that quotes the value", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("-1", { idleSeconds: "3600" })), cfg(), s, opts);
    const idle = s.out.filter((o) => o.msg.includes("idle_replication_slot_timeout"));
    expect(idle).toHaveLength(1);
    expect(idle[0]?.level).toBe("warn");
    expect(idle[0]?.msg).toContain("idle_replication_slot_timeout=3600s");
  });

  test("the default 0 passes", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("-1", { idleSeconds: "0" })), cfg(), s, opts);
    const idle = s.out.filter((o) => o.msg.includes("idle_replication_slot_timeout"));
    expect(idle).toHaveLength(1);
    expect(idle[0]?.level).toBe("ok");
  });

  test("PG < 18 (no pg_settings row) prints nothing about it and never errors", async () => {
    const s = sink();
    await checkSlotRetention(fakeDb(walRoutes("512")), cfg(), s, opts);
    expect(s.out.filter((o) => o.msg.includes("idle_replication_slot_timeout"))).toEqual([]);
  });

  test("an unreadable setting is not a warning: the cap warning already covers a dead catalog", async () => {
    const routes = walRoutes("-1");
    routes[1] = [
      "idle_replication_slot_timeout",
      () => {
        throw new Error("permission denied");
      },
    ];
    const s = sink();
    await checkSlotRetention(fakeDb(routes), cfg(), s, opts);
    expect(s.out.filter((o) => o.msg.includes("idle_replication_slot_timeout"))).toEqual([]);
    expect(s.out).toHaveLength(1);
  });

  test("the query reads pg_settings by name, so a server without the setting returns no row", async () => {
    const sqls: string[] = [];
    const db = {
      unsafe: async (sql: string) => {
        sqls.push(sql);
        return [];
      },
    } as unknown as Db;
    expect(await readIdleSlotTimeout(db)).toEqual({ kind: "absent" });
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain("pg_settings");
    expect(sqls[0]).toContain("name = 'idle_replication_slot_timeout'");
    // current_setting()/SHOW would raise on PG13-17
    expect(sqls[0]).not.toMatch(/current_setting|SHOW/i);
  });
});

describe("announceSlotCap - the watch start-up lines and the resolved limit", () => {
  function capture() {
    const out = { info: [] as string[], warn: [] as string[], detail: [] as string[] };
    return {
      out,
      log: {
        info: (m: string) => out.info.push(m),
        warn: (m: string) => out.warn.push(m),
        detail: (m: string) => out.detail.push(m),
      },
    };
  }

  test("unset with a 512 MB cap returns the derived 384 MB and logs its origin", async () => {
    const c = capture();
    const limit = await announceSlotCap(fakeDb(walRoutes("512")), undefined, c.log);
    expect(limit).toEqual({ mb: 384, source: "derived" });
    expect(c.out.warn).toEqual([]);
    expect(c.out.info.some((m) => m.includes("384MB") && m.includes("75% of the cap"))).toBe(true);
  });

  test("an explicit 1000 against a 512 MB cap is returned unchanged with a warning", async () => {
    const c = capture();
    const limit = await announceSlotCap(fakeDb(walRoutes("512")), 1000, c.log);
    expect(limit).toEqual({ mb: 1000, source: "config" });
    expect(c.out.warn).toHaveLength(1);
    expect(c.out.warn[0]).toContain("watchdog.maxRetainedWalMb=1000");
  });

  test("an unlimited cap returns the default and says so", async () => {
    const c = capture();
    const limit = await announceSlotCap(fakeDb(walRoutes("-1")), undefined, c.log);
    expect(limit).toEqual({ mb: 2048, source: "default" });
    expect(c.out.info.some((m) => m.includes("2048MB, default"))).toBe(true);
  });

  test("a source without the parameter returns the default and says so", async () => {
    const c = capture();
    const limit = await announceSlotCap(fakeDb(walRoutes(null)), undefined, c.log);
    expect(limit).toEqual({ mb: 2048, source: "default" });
    expect(c.out.info.some((m) => m.includes("2048MB, default"))).toBe(true);
  });

  test("an unreadable cap returns the default, logs why and never throws", async () => {
    const db = fakeDb([
      [
        "pg_settings",
        () => {
          throw new Error("permission denied");
        },
      ],
    ]);
    const c = capture();
    const limit = await announceSlotCap(db, undefined, c.log);
    expect(limit).toEqual({ mb: 2048, source: "default" });
    const all = [...c.out.info, ...c.out.detail, ...c.out.warn].join("\n");
    expect(all).toContain("permission denied");
    expect(all).toContain("2048MB, default");
  });

  test("a nonzero idle timeout is printed once; zero and PG < 18 print nothing", async () => {
    const withTimeout = capture();
    await announceSlotCap(
      fakeDb(walRoutes("-1", { idleSeconds: "600" })),
      undefined,
      withTimeout.log,
    );
    const idle = [...withTimeout.out.info, ...withTimeout.out.warn].filter((m) =>
      m.includes("idle_replication_slot_timeout"),
    );
    expect(idle).toHaveLength(1);
    expect(idle[0]).toContain("idle_replication_slot_timeout=600s");

    for (const idleSeconds of ["0", undefined]) {
      const quiet = capture();
      await announceSlotCap(fakeDb(walRoutes("-1", { idleSeconds })), undefined, quiet.log);
      const all = [...quiet.out.info, ...quiet.out.warn, ...quiet.out.detail];
      expect(all.some((m) => m.includes("idle_replication_slot_timeout"))).toBe(false);
    }
  });
});
