import type { Db } from "../db.ts";
import { log } from "../log.ts";

/**
 * Subscription error counters from `pg_stat_subscription_stats`, for `watch`.
 *
 * The view's columns changed between majors (monitoring-stats chapter of each version's docs):
 * PG15 to PG18 have `apply_error_count` and `sync_error_count`; PG19 renamed the second to
 * `sync_table_error_count` (postgres commit 3edaf29, 2025-11-18) and added
 * `sync_seq_error_count` for the sequence synchronization worker. A query naming the wrong
 * column fails as a whole, so the columns are looked up in the catalog once and the SQL is
 * built from the ones that exist. Only the table-sync counter is read: pgmig resyncs
 * sequences itself at cutover and never runs the sequence synchronization worker.
 */

export interface ErrorColumns {
  /** Column counting apply-worker errors, or null when the server has none. */
  apply: string | null;
  /** Column counting table-sync errors, or null when the server has none. */
  sync: string | null;
}

/** Pure: pick the counters this server's view has. The names are a fixed allowlist, so the
 *  result is safe to interpolate into SQL. */
export function pickErrorColumns(columns: readonly string[]): ErrorColumns {
  const has = (c: string) => columns.includes(c);
  return {
    apply: has("apply_error_count") ? "apply_error_count" : null,
    sync: has("sync_error_count")
      ? "sync_error_count"
      : has("sync_table_error_count")
        ? "sync_table_error_count"
        : null,
  };
}

/** Pure: the counter query (`$1` = subscription name), or null when no counter exists. */
export function errorCountersSql(cols: ErrorColumns): string | null {
  if (!cols.apply && !cols.sync) return null;
  const sel = (col: string | null, as: string) =>
    col ? `coalesce(${col}, 0)::bigint AS ${as}` : `0::bigint AS ${as}`;
  return (
    `SELECT ${sel(cols.apply, "apply_err")}, ${sel(cols.sync, "sync_err")} ` +
    "FROM pg_stat_subscription_stats WHERE subname = $1"
  );
}

export interface ErrorCounters {
  apply: number;
  sync: number;
}

type Out = Pick<typeof log, "warn" | "detail">;

/**
 * Reader for one subscription's error counters. The first `read()` looks up the view's columns
 * (cached once found); a failed lookup or read warns ONCE and the next poll tries again, so a
 * transient blip neither floods a multi-hour watch nor hides a real failure. `null` means "no
 * reading this poll". A server whose view has no counters (PG < 15) is reported once at detail
 * level and never queried again.
 */
export function createErrorCounterReader(
  target: Db,
  subscription: string,
  out: Out = log,
): { read(): Promise<ErrorCounters | null> } {
  let sql: string | null | undefined; // undefined = columns not looked up yet; null = unavailable
  let warned = false;

  const warnOnce = (what: string, e: unknown) => {
    if (warned) return;
    warned = true;
    out.warn(
      `watch: could not read ${what} (${e instanceof Error ? e.message : String(e)}); ` +
        "subscription error-loop detection is off until the read works. Later failures are not repeated.",
    );
  };

  return {
    async read() {
      if (sql === undefined) {
        try {
          const rows = await target.unsafe(
            `SELECT attname FROM pg_attribute
             WHERE attrelid = to_regclass('pg_catalog.pg_stat_subscription_stats')
               AND attnum > 0 AND NOT attisdropped`,
          );
          sql = errorCountersSql(pickErrorColumns(rows.map((r) => String(r.attname))));
          if (sql === null)
            out.detail(
              "pg_stat_subscription_stats has no error counters on the target (PG < 15); " +
                "subscription error-loop detection is off",
            );
        } catch (e) {
          warnOnce("the pg_stat_subscription_stats columns", e);
          return null;
        }
      }
      if (sql === null) return null;
      try {
        const [row] = await target.unsafe(sql, [subscription]);
        return { apply: Number(row?.apply_err ?? 0), sync: Number(row?.sync_err ?? 0) };
      } catch (e) {
        warnOnce("pg_stat_subscription_stats", e);
        return null;
      }
    },
  };
}
