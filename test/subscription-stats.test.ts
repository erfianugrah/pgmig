import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import {
  createErrorCounterReader,
  errorCountersSql,
  pickErrorColumns,
} from "../src/steps/subscription-stats.ts";

// pg_stat_subscription_stats columns per major, from the monitoring-stats chapter of each
// version's docs. PG19 renamed sync_error_count to sync_table_error_count (postgres commit
// 3edaf29, 2025-11-18) and added sync_seq_error_count for the sequence synchronization worker.
const PG15_TO_17 = ["subid", "subname", "apply_error_count", "sync_error_count", "stats_reset"];
const PG18 = [
  ...PG15_TO_17.slice(0, 4),
  "confl_insert_exists",
  "confl_update_origin_differs",
  "stats_reset",
];
const PG19 = [
  "subid",
  "subname",
  "apply_error_count",
  "sync_seq_error_count",
  "sync_table_error_count",
  "confl_insert_exists",
  "stats_reset",
];

describe("pickErrorColumns - which counters this server has", () => {
  test("PG15 to PG18 keep sync_error_count", () => {
    for (const cols of [PG15_TO_17, PG18]) {
      expect(pickErrorColumns(cols)).toEqual({
        apply: "apply_error_count",
        sync: "sync_error_count",
      });
    }
  });

  test("PG19 reads the table-sync counter, not the sequence-sync one", () => {
    expect(pickErrorColumns(PG19)).toEqual({
      apply: "apply_error_count",
      sync: "sync_table_error_count",
    });
  });

  test("a view with neither (PG < 15 has no view at all) has no columns", () => {
    expect(pickErrorColumns([])).toEqual({ apply: null, sync: null });
  });

  test("only the counters that exist are picked", () => {
    expect(pickErrorColumns(["apply_error_count"])).toEqual({
      apply: "apply_error_count",
      sync: null,
    });
  });
});

describe("errorCountersSql", () => {
  test("PG15 to PG18 select sync_error_count", () => {
    const sql = errorCountersSql(pickErrorColumns(PG18));
    expect(sql).toContain("sync_error_count");
    expect(sql).toContain("apply_error_count");
    expect(sql).toContain("$1");
  });

  test("PG19 selects sync_table_error_count and never the removed name", () => {
    const sql = errorCountersSql(pickErrorColumns(PG19)) ?? "";
    expect(sql).toContain("sync_table_error_count");
    expect(sql).not.toMatch(/\bsync_error_count\b/);
    expect(sql).not.toContain("sync_seq_error_count");
  });

  test("a missing counter reads as 0, so the row shape is fixed", () => {
    const sql = errorCountersSql({ apply: "apply_error_count", sync: null }) ?? "";
    expect(sql).toMatch(/0::bigint AS sync_err/);
  });

  test("no counters at all has no query", () => {
    expect(errorCountersSql({ apply: null, sync: null })).toBeNull();
  });
});

// --- the reader, against a Db that records and answers by SQL substring ---

type Route = [needle: string, answer: unknown[] | (() => unknown[])];

function fakeDb(routes: Route[]) {
  const calls: string[] = [];
  const db = {
    unsafe: async (sql: string) => {
      calls.push(sql);
      for (const [needle, answer] of routes) {
        if (sql.includes(needle)) return typeof answer === "function" ? answer() : answer;
      }
      throw new Error(`fakeDb: no route for SQL: ${sql.slice(0, 80)}`);
    },
  } as unknown as Db;
  return { db, calls };
}

const columnRows = (cols: string[]) => cols.map((attname) => ({ attname }));

function messages() {
  const out = { warn: [] as string[], detail: [] as string[] };
  return {
    out,
    log: {
      warn: (m: string) => out.warn.push(m),
      detail: (m: string) => out.detail.push(m),
    },
  };
}

describe("createErrorCounterReader", () => {
  test("PG18: reads both counters", async () => {
    const { db } = fakeDb([
      ["pg_attribute", columnRows(PG18)],
      ["pg_stat_subscription_stats", [{ apply_err: 2, sync_err: 5 }]],
    ]);
    const m = messages();
    const reader = createErrorCounterReader(db, "sub", m.log);
    expect(await reader.read()).toEqual({ apply: 2, sync: 5 });
    expect(m.out.warn).toEqual([]);
  });

  test("PG19: the query names sync_table_error_count", async () => {
    const { db, calls } = fakeDb([
      ["pg_attribute", columnRows(PG19)],
      ["pg_stat_subscription_stats", [{ apply_err: 0, sync_err: 1 }]],
    ]);
    const reader = createErrorCounterReader(db, "sub", messages().log);
    expect(await reader.read()).toEqual({ apply: 0, sync: 1 });
    const stats = calls.find((c) => c.includes("FROM pg_stat_subscription_stats")) ?? "";
    expect(stats).toContain("sync_table_error_count");
    expect(stats).not.toMatch(/\bsync_error_count\b/);
  });

  test("discovers the columns once, not on every poll", async () => {
    const { db, calls } = fakeDb([
      ["pg_attribute", columnRows(PG18)],
      ["pg_stat_subscription_stats", [{ apply_err: 0, sync_err: 0 }]],
    ]);
    const reader = createErrorCounterReader(db, "sub", messages().log);
    await reader.read();
    await reader.read();
    await reader.read();
    expect(calls.filter((c) => c.includes("pg_attribute"))).toHaveLength(1);
  });

  test("a subscription with no stats row reads 0 and 0", async () => {
    const { db } = fakeDb([
      ["pg_attribute", columnRows(PG18)],
      ["pg_stat_subscription_stats", []],
    ]);
    const reader = createErrorCounterReader(db, "sub", messages().log);
    expect(await reader.read()).toEqual({ apply: 0, sync: 0 });
  });

  test("a failing read warns once with the error, then stays quiet", async () => {
    const { db } = fakeDb([
      ["pg_attribute", columnRows(PG18)],
      [
        "pg_stat_subscription_stats",
        () => {
          throw new Error('column "sync_error_count" does not exist');
        },
      ],
    ]);
    const m = messages();
    const reader = createErrorCounterReader(db, "sub", m.log);
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
    expect(m.out.warn).toHaveLength(1);
    expect(m.out.warn[0]).toContain("sync_error_count");
    expect(m.out.warn[0]).toContain("error-loop detection");
  });

  test("a failed column lookup warns once and is retried on the next read", async () => {
    let fail = true;
    const { db, calls } = fakeDb([
      [
        "pg_attribute",
        () => {
          if (fail) throw new Error("connection reset");
          return columnRows(PG18);
        },
      ],
      ["pg_stat_subscription_stats", [{ apply_err: 1, sync_err: 1 }]],
    ]);
    const m = messages();
    const reader = createErrorCounterReader(db, "sub", m.log);
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
    expect(m.out.warn).toHaveLength(1);
    fail = false;
    expect(await reader.read()).toEqual({ apply: 1, sync: 1 });
    expect(calls.filter((c) => c.includes("pg_attribute")).length).toBe(3);
  });

  test("no counters on the server says so once and stops querying", async () => {
    const { db, calls } = fakeDb([["pg_attribute", []]]);
    const m = messages();
    const reader = createErrorCounterReader(db, "sub", m.log);
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
    expect(m.out.warn).toEqual([]);
    expect(m.out.detail).toHaveLength(1);
    expect(m.out.detail[0]).toContain("pg_stat_subscription_stats");
    expect(calls).toHaveLength(1);
  });

  test("the subscription name is a bound parameter, not interpolated", async () => {
    const seen: unknown[][] = [];
    const db = {
      unsafe: async (sql: string, params?: unknown[]) => {
        if (sql.includes("pg_attribute")) return columnRows(PG18);
        seen.push(params ?? []);
        return [{ apply_err: 0, sync_err: 0 }];
      },
    } as unknown as Db;
    const reader = createErrorCounterReader(db, "weird'; drop table x; --", messages().log);
    await reader.read();
    expect(seen).toEqual([["weird'; drop table x; --"]]);
  });
});
