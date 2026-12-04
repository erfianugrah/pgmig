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
 * Source-side lock-table capacity for the schema dump (work-pgmig#37, #41). `bootstrap` runs one
 * `pg_dump --schema-only` over the source. pg_dump opens a REPEATABLE READ transaction
 * (`BEGIN`, then `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`) and in getTables()
 * sends `LOCK TABLE ... IN ACCESS SHARE MODE` for every table it dumps; the locks are held until
 * the dump's transaction ends. A source with more tables than its lock table holds fails with
 * SQLSTATE 53200 "out of shared memory", the same way the schema load can on the target
 * (doctor-target.ts, checkLockCapacity).
 *
 * What pg_dump's own LOCK TABLE covers. The relkind test is the same in REL_14, REL_15, REL_16,
 * REL_17 and REL_18 (src/bin/pg_dump/pg_dump.c getTables(), read 2026-12-04, e.g.
 * https://raw.githubusercontent.com/postgres/postgres/REL_15_STABLE/src/bin/pg_dump/pg_dump.c,
 * line 6724; REL_16_STABLE 6873, REL_17_STABLE 7227, REL_18_STABLE 7477; REL_14_STABLE 7270-7273
 * tests the same relkinds and mask, with a leading `tblinfo[i].dobj.dump &&`):
 *
 *     if ((tblinfo[i].dobj.dump & DUMP_COMPONENTS_REQUIRING_LOCK) &&
 *         (tblinfo[i].relkind == RELKIND_RELATION ||
 *          tblinfo[i].relkind == RELKIND_PARTITIONED_TABLE))
 *
 * and the comment above it: "NOTE: it'd be kinda nice to lock other relations too, not only plain
 * or partitioned tables, but the backend doesn't presently allow that." The mask is DEFINITION |
 * DATA | POLICY (pg_dump.h; REL_18 adds STATISTICS). REL_15 sends one LOCK TABLE per table, REL_16
 * and later batch the names at 100 kB of statement text: the same relations either way. So the
 * client sends no lock for an index, TOAST table, sequence, view, matview or foreign table, and a
 * table's own LOCK TABLE does not take its indexes' locks either.
 *
 * Views and matviews still cost an entry on a PG 15 server, and which major decides it is the
 * SERVER's, not the pg_dump client's. For every dumped view and matview pg_dump runs
 * `SELECT pg_catalog.pg_get_viewdef('%u'::pg_catalog.oid) AS viewdef` (createViewAsClause, REL_15
 * line 15402, REL_16 15584, REL_17 15966), and a PG 15 server keeps the ACCESS SHARE lock that
 * call takes on the view until the transaction ends; 16 and later release it. Measured
 * 2026-12-04 by sampling pg_locks for the pg_dump backend while it was held up writing its output
 * (80 tables, 20 views, --schema-only): server 15.20 held 80 + 20 schema locks whichever client
 * ran (pg_dump 15, 16 or 17); servers 16.16, 17.12 and 18.7 held the 80 only with their own
 * client, and so did a 17 client against a 16 server. A second schema with tables, a partitioned
 * table and two partitions, 10 views, 10 matviews, 10 foreign tables, 10 sequences and an index
 * gave the same on 15.20, 16.16, 17.12, 18.7 and 19.0: tables, the partitioned table and its
 * partitions locked everywhere, views and matviews on 15.20 only, foreign tables, sequences and
 * indexes never. A plain `BEGIN; SELECT pg_get_viewdef(...)` shows the same 15 against 16 split
 * without pg_dump. Why the 15 server does not release the lock was not traced in the server
 * source. pgmig runs the `pg_dump` on PATH, which doctor already requires to be at least the
 * server's major, so the source server's server_version_num (read with the lock GUCs) is the
 * figure to branch on. Servers older than 15 were not measured; they are counted like 15, the
 * safe side, and pgmig supports 15 and later.
 *
 * Measured on postgres:15/16/17-bookworm and 18-alpine servers with the pg_dump of the same
 * image (sampling pg_locks for the pg_dump backend while it ran, 80 tables, 240 relations in the
 * schema, --schema-only): the schema's own locks were exactly the 80 tables, no index, sequence
 * or TOAST relation (and no view except on the 15 server: 253 against 233 with 20 views), plus
 * 153 system-catalog relations (101 indexes, 50 tables, 2 views) that pg_dump's own queries hold
 * until the end. That constant is PG_DUMP_SYSTEM_LOCKS.
 *
 * The capacity formula is the nominal lock.c NLOCKENTS figure, as on the target side. The real
 * limit sits above it: on a PG 17.12 server with max_connections 20 (2,752 nominal entries)
 * pg_dump dumped 4,800 plain tables and failed at 4,900, about 1.8x nominal. The server grows the
 * lock hash into spare shared memory, which nothing guarantees, so doctor grades against the
 * nominal figure and says so in the failure text.
 *
 * Scope: `bootstrap` passes `--exclude-schema` for the managed Supabase schemas of a Supabase
 * source unless `--all-schemas` is set (bootstrap.ts), about a hundred tables, so `allSchemas`
 * moves them into the count.
 *
 * simplify: a partition that sits outside the dumped schemas is not counted. If a dump fails with
 * 53200 on a source doctor passed, look there first.
 */

/** System-catalog relation locks pg_dump 15-18 holds for its own queries (measured, see above). */
export const PG_DUMP_SYSTEM_LOCKS = 153;

/** A source server below this major (16) keeps one lock per view and matview pg_dump reads. */
export const VIEW_LOCK_BELOW_VERSION_NUM = 160000;

/** Lock entries the views and matviews cost on a source with this `server_version_num`. */
export function viewLockEntries(views: number, serverVersionNum: number): number {
  return serverVersionNum < VIEW_LOCK_BELOW_VERSION_NUM ? views : 0;
}

/**
 * Tables pg_dump locks (plain and partitioned) and views plus matviews (locked on a PG 15 server
 * only) in the schemas bootstrap dumps: the managed Supabase schemas are in scope only with
 * `allSchemas` (bootstrap --all-schemas); a source that is not Supabase never excluded them.
 */
export const dumpedTablesSql = (supabaseSource: boolean, allSchemas = false) => `
  SELECT count(*) FILTER (WHERE c.relkind IN ('r','p'))::int AS tables,
         count(*) FILTER (WHERE c.relkind IN ('v','m'))::int AS views
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p','v','m')
  ${dumpedRelationFilter("c", "n", supabaseSource && !allSchemas)}`;

/**
 * Grade the dump's lock demand: pg_dump is one transaction, so past capacity is a failure.
 * `viewLocks` is the already version-gated view entries (viewLockEntries).
 */
export function gradeDumpLocks(
  tables: number,
  g: LockGucs,
  viewLocks = 0,
): { needed: number; slots: number; level: "ok" | "warn" | "fail"; pct: number } {
  const needed = tables + viewLocks + PG_DUMP_SYSTEM_LOCKS;
  const slots = lockTableSlots(g);
  return { needed, slots, ...gradeLockLoad(needed, slots, true) };
}

export interface DumpLockOpts {
  supabaseSource: boolean;
  /** `bootstrap --all-schemas`: the managed Supabase schemas are dumped, so their tables count. */
  allSchemas?: boolean;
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
      source.unsafe(dumpedTablesSql(opts.supabaseSource, opts.allSchemas)) as Promise<
        { tables: number; views: number }[]
      >,
    ]);
    const tables = Number(rows[0]?.tables ?? 0);
    const views = viewLockEntries(Number(rows[0]?.views ?? 0), g.versionNum);
    if (tables + views === 0) {
      s.ok("pg_dump lock table: no application tables on the source, nothing for pg_dump to lock");
      return;
    }
    const { needed, slots, level, pct } = gradeDumpLocks(tables, g, views);
    const capacity = describeLockCapacity(g);
    const scope =
      opts.allSchemas && opts.supabaseSource ? "; managed schemas included (--all-schemas)" : "";
    if (level === "ok") {
      const viewLocks = views > 0 ? ` + ${fmt(views)} view locks` : "";
      s.ok(
        `source lock table fits the schema dump: ~${fmt(needed)} lock entries of ${fmt(slots)} ` +
          `(${pct}%; ${fmt(tables)} tables${viewLocks} + ${PG_DUMP_SYSTEM_LOCKS} catalog locks` +
          `${scope}; ${capacity})`,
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
      "pg_dump over every app schema (plus the managed ones with --all-schemas) and has no " +
      "schema-batch option, so run `pg_dump --schema-only --schema=<name>` by hand per group of " +
      "schemas (each run is its own transaction and locks only its own tables) and load the " +
      "files onto the target yourself in place of bootstrap's schema step";
    const viewPart =
      views > 0
        ? `, + ${fmt(views)} views and materialized views (a source server older than PG 16 keeps ` +
          "a lock on each one pg_dump reads the definition of)"
        : "";
    const demand =
      `pg_dump needs ~${fmt(needed)} lock entries (${fmt(tables)} tables, partitions included` +
      `${viewPart}, + ${PG_DUMP_SYSTEM_LOCKS} catalog locks of its own${scope}) against ` +
      `${fmt(slots)} nominal (${pct}%; ${capacity})`;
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
