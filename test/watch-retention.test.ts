/**
 * watch: the source's slot-retention cap line and the version-aware subscription error counters
 * (work-pgmig#36), against fake source/target clients.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { log } from "../src/log.ts";

// Same registry trick as watch.test.ts: engine.test.ts replaces watch.ts process-wide.
const realModule = "../src/steps/watch.ts?real-retention";
const { watch } = (await import(realModule)) as typeof import("../src/steps/watch.ts");

const cfg = (opts: { watchdogMb?: number; polls?: number } = {}) => {
  const c = ConfigSchema.parse({
    source: { ref: "a".repeat(20) },
    target: { ref: "b".repeat(20) },
    replication: { tables: ["public.t"], publication: "p", slot: "s", subscription: "sub" },
    reconcile: { tables: [{ name: "public.t" }] },
    watchdog: {
      pollIntervalSec: 1,
      ...(opts.watchdogMb ? { maxRetainedWalMb: opts.watchdogMb } : {}),
    },
  });
  // Deadline in the first second after N-1 polls: `polls` polls one second apart, then the deadline.
  c.watchdog.syncTimeoutMin = ((opts.polls ?? 1) - 0.5) / 60;
  return c;
};

type Unsafe = (sql: string, params?: unknown[]) => unknown[];

// biome-ignore lint/suspicious/noExplicitAny: minimal postgres.js shape for watch's calls
function fakeDb(template: (sql: string, values: unknown[]) => unknown[], unsafe?: Unsafe): any {
  // biome-ignore lint/suspicious/noExplicitAny: minimal postgres.js shape for watch's calls
  const fn: any = (strings: TemplateStringsArray, ...values: unknown[]) =>
    Promise.resolve(template(strings.join(" ? "), values));
  fn.unsafe = (sql: string, params?: unknown[]) => {
    try {
      return Promise.resolve(unsafe ? unsafe(sql, params) : []);
    } catch (e) {
      return Promise.reject(e);
    }
  };
  return fn as Db;
}

const healthySource = (
  cap?: { setting: string; unit: string },
  opts: { retainedMb?: number; idle?: { setting: string; unit: string } } = {},
) =>
  fakeDb(
    (sql) =>
      sql.includes("pg_replication_slots")
        ? [
            {
              retained_bytes: (opts.retainedMb ?? 0) * 1_048_576,
              active: true,
              wal_status: "reserved",
            },
          ]
        : [],
    (sql) => {
      if (cap && sql.includes("max_slot_wal_keep_size")) return [cap];
      if (opts.idle && sql.includes("idle_replication_slot_timeout")) return [opts.idle];
      return [];
    },
  );

const syncingTarget = (unsafe?: Unsafe) =>
  fakeDb((sql) => {
    if (sql.includes("pg_subscription_rel")) return [{ srsubstate: "d", n: 1 }];
    if (sql.includes("AS workers")) return [{ workers: 1 }];
    return [];
  }, unsafe);

let warnings: string[];
let infos: string[];
let details: string[];
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  warnings = [];
  infos = [];
  details = [];
  spies.push(
    spyOn(log, "warn").mockImplementation((m: string) => {
      warnings.push(m);
    }),
    spyOn(log, "info").mockImplementation((m: string) => {
      infos.push(m);
    }),
    spyOn(log, "detail").mockImplementation((m: string) => {
      details.push(m);
    }),
  );
});

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

describe("watch: slot-retention cap line", () => {
  test("a cap below the watchdog limit is a warning naming both", async () => {
    await expect(
      watch(
        healthySource({ setting: "512", unit: "MB" }),
        syncingTarget(),
        cfg({ watchdogMb: 2048 }),
      ),
    ).rejects.toThrow("sync did not complete");
    const w = warnings.filter((m) => m.includes("max_slot_wal_keep_size"));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("512MB");
    expect(w[0]).toContain("watchdog.maxRetainedWalMb=2048");
  });

  test("a cap above the watchdog limit is printed once, not warned", async () => {
    await expect(
      watch(
        healthySource({ setting: "4096", unit: "MB" }),
        syncingTarget(),
        cfg({ watchdogMb: 2048 }),
      ),
    ).rejects.toThrow("sync did not complete");
    expect(warnings.filter((m) => m.includes("max_slot_wal_keep_size"))).toEqual([]);
    expect(infos.filter((m) => m.includes("max_slot_wal_keep_size=4096MB"))).toHaveLength(1);
  });

  test("an unlimited cap is printed", async () => {
    await expect(
      watch(healthySource({ setting: "-1", unit: "MB" }), syncingTarget(), cfg()),
    ).rejects.toThrow("sync did not complete");
    expect(infos.some((m) => m.includes("unlimited"))).toBe(true);
  });

  test("a source without the parameter logs the default limit and its origin", async () => {
    await expect(watch(healthySource(), syncingTarget(), cfg())).rejects.toThrow(
      "sync did not complete",
    );
    expect(warnings.some((m) => m.includes("max_slot_wal_keep_size"))).toBe(false);
    expect(infos.filter((m) => m.includes("2048MB, default"))).toHaveLength(1);
  });
});

describe("watch: watchdog limit derived from the source's cap (work-pgmig#38)", () => {
  test("unset limit on a 512 MB cap is 384 MB, logged with its origin, no warning", async () => {
    await expect(
      watch(healthySource({ setting: "512", unit: "MB" }), syncingTarget(), cfg()),
    ).rejects.toThrow("sync did not complete");
    expect(warnings.filter((m) => m.includes("max_slot_wal_keep_size"))).toEqual([]);
    const line = infos.filter((m) => m.includes("384MB") && m.includes("75% of the cap"));
    expect(line).toHaveLength(1);
    expect(line[0]).toContain("watchdog.maxRetainedWalMb not set");
  });

  test("the watchdog aborts at the derived limit, before the 512 MB cap", async () => {
    await expect(
      watch(
        healthySource({ setting: "512", unit: "MB" }, { retainedMb: 400 }),
        syncingTarget(),
        cfg(),
      ),
    ).rejects.toThrow(/WAL watchdog: slot retains 400MB > 384MB limit \(75% of the cap/);
  });

  test("below the derived limit the watch keeps polling", async () => {
    await expect(
      watch(
        healthySource({ setting: "512", unit: "MB" }, { retainedMb: 300 }),
        syncingTarget(),
        cfg(),
      ),
    ).rejects.toThrow("sync did not complete");
  });

  test("an explicit limit above the cap is kept: the watch warns instead of aborting at 384", async () => {
    await expect(
      watch(
        healthySource({ setting: "512", unit: "MB" }, { retainedMb: 400 }),
        syncingTarget(),
        cfg({ watchdogMb: 1000 }),
      ),
    ).rejects.toThrow("sync did not complete");
    const w = warnings.filter((m) => m.includes("max_slot_wal_keep_size"));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("watchdog.maxRetainedWalMb=1000");
  });

  test("an unlimited cap keeps the 2048 MB default and aborts there", async () => {
    await expect(
      watch(
        healthySource({ setting: "-1", unit: "MB" }, { retainedMb: 2100 }),
        syncingTarget(),
        cfg(),
      ),
    ).rejects.toThrow(/slot retains 2100MB > 2048MB limit \(default/);
  });
});

describe("watch: idle_replication_slot_timeout (PG18+, work-pgmig#39)", () => {
  test("a nonzero timeout is printed once at start with the value", async () => {
    await expect(
      watch(
        healthySource({ setting: "-1", unit: "MB" }, { idle: { setting: "900", unit: "s" } }),
        syncingTarget(),
        cfg({ polls: 3 }),
      ),
    ).rejects.toThrow("sync did not complete");
    const lines = infos.concat(warnings).filter((m) => m.includes("idle_replication_slot_timeout"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("idle_replication_slot_timeout=900s");
  }, 15_000);

  test("zero and a server without the setting print nothing", async () => {
    for (const idle of [{ setting: "0", unit: "s" }, undefined]) {
      infos.length = 0;
      warnings.length = 0;
      await expect(
        watch(healthySource({ setting: "-1", unit: "MB" }, { idle }), syncingTarget(), cfg()),
      ).rejects.toThrow("sync did not complete");
      expect(
        infos.concat(warnings, details).some((m) => m.includes("idle_replication_slot_timeout")),
      ).toBe(false);
    }
  });
});

describe("watch: subscription error counters", () => {
  // PG19 view: sync_error_count is gone, sync_table_error_count replaces it.
  const pg19Columns = [
    "subid",
    "subname",
    "apply_error_count",
    "sync_seq_error_count",
    "sync_table_error_count",
  ];

  test("PG19: reads sync_table_error_count and warns when it rises", async () => {
    const statsSql: string[] = [];
    let polls = 0;
    const target = syncingTarget((sql) => {
      if (sql.includes("pg_attribute")) return pg19Columns.map((attname) => ({ attname }));
      if (sql.includes("FROM pg_stat_subscription_stats")) {
        statsSql.push(sql);
        polls++;
        return [{ apply_err: 0, sync_err: polls }]; // table-sync errors climb every poll
      }
      return [];
    });
    await expect(watch(healthySource(), target, cfg({ polls: 3 }))).rejects.toThrow(
      "sync did not complete",
    );
    expect(statsSql.length).toBeGreaterThanOrEqual(2);
    for (const sql of statsSql) {
      expect(sql).toContain("sync_table_error_count");
      expect(sql).not.toMatch(/\bsync_error_count\b/);
    }
    expect(warnings.some((m) => m.includes("ERRORING"))).toBe(true);
  }, 15_000);

  test("a failing counter read warns once across polls", async () => {
    const target = syncingTarget((sql) => {
      if (sql.includes("pg_attribute")) return [{ attname: "apply_error_count" }];
      if (sql.includes("FROM pg_stat_subscription_stats"))
        throw new Error("boom: stats unavailable");
      return [];
    });
    await expect(watch(healthySource(), target, cfg({ polls: 3 }))).rejects.toThrow(
      "sync did not complete",
    );
    const w = warnings.filter((m) => m.includes("pg_stat_subscription_stats"));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("boom: stats unavailable");
  }, 15_000);
});
