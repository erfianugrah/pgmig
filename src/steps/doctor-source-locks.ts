import type { Db, PgProvider } from "../db.ts";
import {
  describeLockCapacity,
  dumpedRelationFilter,
  gradeLockLoad,
  type LockGucs,
  lockTableSlots,
  readLockGucs,
  type Sink,
  suggestedMaxLocks,
} from "./doctor-target.ts";

/**
 * Source-side lock-table capacity for the schema dump (work-pgmig#37). `bootstrap` runs one
 * `pg_dump --schema-only` over the source. pg_dump opens a REPEATABLE READ transaction
 * (`BEGIN`, then `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`) and in getTables()
 * sends `LOCK TABLE ... IN ACCESS SHARE MODE` for every table it dumps, batched at 100 kB of
 * statement text; the locks are held until the dump's transaction ends. A source with more
 * tables than its lock table holds fails with SQLSTATE 53200 "out of shared memory", the same
 * way the schema load can on the target (doctor-target.ts, checkLockCapacity).
 *
 * What pg_dump locks (REL_16, REL_17 and REL_18 pg_dump.c, read 2026-12-04): only relations whose
 * relkind is RELKIND_RELATION or RELKIND_PARTITIONED_TABLE and whose dump components include
 * DEFINITION, DATA or POLICY (the DUMP_COMPONENTS_REQUIRING_LOCK mask; REL_18 adds STATISTICS).
 * The source comment says "it'd be kinda nice to lock other relations too, not only plain or
 * partitioned tables, but the backend doesn't presently allow that". So indexes, TOAST tables,
 * sequences, views, matviews and foreign tables take no lock from that statement, and a table's
 * own LOCK TABLE does not take its indexes' locks either.
 *
 * Measured on postgres:15/16/17-bookworm and 18-alpine servers with the pg_dump of the same
 * image (sampling pg_locks for the pg_dump backend while it ran, 80 tables, 240 relations in the
 * schema, --schema-only): the schema's own locks were exactly the 80 tables, no index, sequence,
 * view or TOAST relation (pg_dump 15 additionally touched each view: 253 against 233 with 20
 * views), plus 153 system-catalog relations (101 indexes, 50 tables, 2 views) that pg_dump's own
 * queries hold until the end. That constant is PG_DUMP_SYSTEM_LOCKS.
 *
 * The capacity formula is the nominal lock.c NLOCKENTS figure, as on the target side. The real
 * limit sits above it: on a PG 17.12 server with max_connections 20 (2,752 nominal entries)
 * pg_dump dumped 4,800 plain tables and failed at 4,900, about 1.8x nominal. The server grows the
 * lock hash into spare shared memory, which nothing guarantees, so doctor grades against the
 * nominal figure and says so in the failure text.
 *
 * simplify: a source dumped with `--all-schemas` also locks the managed schemas' tables (about a
 * hundred on a Supabase source); partitions outside the dumped schemas and, for a pg_dump 15
 * client, the per-view locks are not counted. If a dump fails with 53200 on a source doctor passed,
 * count those too (work-pgmig#41).
 */

/** System-catalog relation locks pg_dump 15-18 holds for its own queries (measured, see above). */
export const PG_DUMP_SYSTEM_LOCKS = 153;

/** Tables pg_dump locks: plain and partitioned tables in the schemas bootstrap dumps. */
export const dumpedTablesSql = (supabaseSource: boolean) => `
  SELECT count(*)::int AS tables
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p')
  ${dumpedRelationFilter("c", "n", supabaseSource)}`;

/** Grade the dump's lock demand: pg_dump is one transaction, so past capacity is a failure. */
export function gradeDumpLocks(
  tables: number,
  g: LockGucs,
): { needed: number; slots: number; level: "ok" | "warn" | "fail"; pct: number } {
  const needed = tables + PG_DUMP_SYSTEM_LOCKS;
  const slots = lockTableSlots(g);
  return { needed, slots, ...gradeLockLoad(needed, slots, true) };
}

export interface DumpLockOpts {
  supabaseSource: boolean;
  sourceProvider?: PgProvider;
  sourceRef?: string;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * Will the source's lock table survive `bootstrap`'s pg_dump? One line: a pass quoting both
 * figures, a warn from half of capacity, a fail at capacity. A query the role may not run is one
 * warn, never an exception.
 */
export async function checkSourceDumpLocks(source: Db, opts: DumpLockOpts, s: Sink): Promise<void> {
  try {
    const [g, rows] = await Promise.all([
      readLockGucs(source),
      source.unsafe(dumpedTablesSql(opts.supabaseSource)) as Promise<{ tables: number }[]>,
    ]);
    const tables = Number(rows[0]?.tables ?? 0);
    if (tables === 0) {
      s.ok("pg_dump lock table: no application tables on the source, nothing for pg_dump to lock");
      return;
    }
    const { needed, slots, level, pct } = gradeDumpLocks(tables, g);
    const capacity = describeLockCapacity(g);
    if (level === "ok") {
      s.ok(
        `source lock table fits the schema dump: ~${fmt(needed)} lock entries of ${fmt(slots)} ` +
          `(${pct}%; ${fmt(tables)} tables + ${PG_DUMP_SYSTEM_LOCKS} catalog locks; ${capacity})`,
      );
      return;
    }
    const want = suggestedMaxLocks(needed, g);
    const raise =
      opts.sourceProvider === "supabase" && opts.sourceRef
        ? `supabase postgres-config update --remote=${opts.sourceRef} --experimental ` +
          `--config max_locks_per_transaction=${want} (Restart: Yes)`
        : `set max_locks_per_transaction >= ${want} on the source (server start only; on managed ` +
          "Postgres use the provider's parameter settings) and restart";
    const batches =
      "If the source cannot restart before the migration, dump in batches: bootstrap runs one " +
      "pg_dump over every schema and has no schema-batch option, so run " +
      "`pg_dump --schema-only --schema=<name>` by hand per group of schemas (each run is its own " +
      "transaction and locks only its own tables) and load the files onto the target yourself in " +
      "place of bootstrap's schema step";
    const demand =
      `pg_dump needs ~${fmt(needed)} lock entries (${fmt(tables)} tables, partitions included, ` +
      `+ ${PG_DUMP_SYSTEM_LOCKS} catalog locks of its own) against ${fmt(slots)} nominal ` +
      `(${pct}%; ${capacity})`;
    s[level](
      level === "fail"
        ? `source lock table too small for pg_dump: ${demand}. bootstrap's schema dump takes an ` +
            "ACCESS SHARE lock on every table inside one transaction and keeps them all until it " +
            'ends, so it aborts with SQLSTATE 53200 "out of shared memory" once the table is ' +
            "full. The server can hold more than the nominal figure in spare shared memory, but " +
            `nothing guarantees it. Fix: ${raise}. ${batches}.`
        : `source lock table is ${pct}% used by the schema dump: ${demand}. Other sessions hold ` +
            `some. Fix before bootstrap: ${raise}. ${batches}.`,
    );
  } catch (e) {
    s.warn(
      `could not check pg_dump lock-table capacity: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
