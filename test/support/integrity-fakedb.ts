import type { Db } from "../../src/db.ts";

export interface FakeRule {
  match: RegExp;
  /**
   * Rows to return, or a function of the bound parameters and the calls so far
   * (it may throw `pgError(...)` to fail one statement and not another).
   */
  rows?: unknown[] | ((params: unknown[], calls: FakeCall[]) => unknown[]);
  /** Throw a Postgres-shaped error (`code` = SQLSTATE) instead of returning rows. */
  error?: { code: string; message: string };
}

export interface FakeCall {
  sql: string;
  params: unknown[];
}

export type FakeDb = Db & { calls: FakeCall[] };

/** Postgres-shaped error as postgres.js raises it: a message plus a SQLSTATE `code`. */
export function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Db double for the integrity checks: first rule whose regex matches the SQL
 * wins, an unmatched statement returns no rows, and every statement (with its
 * bound parameters) is recorded in `calls` so a test can assert what was and
 * was not run on the upgraded cluster.
 */
export function fakeDb(rules: FakeRule[]): FakeDb {
  const calls: FakeCall[] = [];
  const unsafe = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const before = [...calls];
    calls.push({ sql, params });
    const rule = rules.find((r) => r.match.test(sql));
    if (!rule) return [];
    if (rule.error) throw pgError(rule.error.code, rule.error.message);
    return typeof rule.rows === "function" ? rule.rows(params, before) : (rule.rows ?? []);
  };
  const fn = (() => {
    throw new Error("fakeDb: tagged-template calls are not supported, use unsafe()");
  }) as unknown as { unsafe: typeof unsafe; calls: FakeCall[] };
  fn.unsafe = unsafe;
  fn.calls = calls;
  return fn as unknown as FakeDb;
}
