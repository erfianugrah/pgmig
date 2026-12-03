import { type Db, qi } from "../db.ts";
import { log } from "../log.ts";
import { connectSourceOnly } from "./source.ts";

/**
 * `upgrade doctor` capacity and carry-over checks (work-pgmig#29, part M1). Everything
 * here is a WARNING: none of it makes pg_upgrade refuse the cluster, so none of it may
 * fail the doctor.
 *
 *  1. Collation record + REINDEX plan. pg_upgrade reuses the old user data files
 *     (pgupgrade.html), index files included, and the ALTER COLLATION page names
 *     "using pg_upgrade to upgrade to server binaries linked with a newer version of
 *     ICU" as a case where dependent objects must be rebuilt with REINDEX. The source
 *     cannot see the target's glibc/ICU, so the plan lists every index whose key uses a
 *     libc/ICU collation other than C/POSIX; the operator compares versions on the target.
 *  2. Lock-table headroom (runtime-config-locks.html): the shared lock table holds
 *     max_locks_per_transaction objects per server process or prepared transaction.
 *  3. Freeze debt: age(datfrozenxid) / mxid_age(datminmxid) against the autovacuum limits.
 *  4. Hot-standby parameters (hot-standby.html): standbys must run values >= the primary's.
 */

/** Structural subset of the doctor's result sink (doctor.ts), so this module needs no import from it. */
export interface CheckSink {
  ok: (m: string) => void;
  warn: (m: string) => void;
  fail: (m: string) => void;
}

export interface CapacityOpts {
  /** Source major version; NaN when it could not be parsed (the pre-PG15 column set is used). */
  fromMajor: number;
  to: number;
  /** Source connection string; used to open the server's other databases for the lock count. */
  sourceUrl: string;
  /** Test seam: open a connection to another database of the same server. */
  openDb?: (database: string) => Db;
}

/** Longest REINDEX plan printed; the SQL still reports the full count and size. */
const PLAN_LINES = 25;

// ---------------------------------------------------------------------------
// SQL text (read-only; PG15 added datlocprovider/datcollversion, PG17 renamed daticulocale)
// ---------------------------------------------------------------------------

/** The current database's default collation + recorded vs actual version. */
export function dbCollationSql(major: number): string {
  const v15 = major >= 15;
  const locale = major >= 17 ? "datlocale" : v15 ? "daticulocale" : "NULL::text";
  return `
SELECT datname, datcollate, datctype,
       ${v15 ? "datlocprovider::text" : "'c'::text"} AS provider,
       ${locale} AS locale,
       ${v15 ? "datcollversion" : "NULL::text"} AS recorded_version,
       ${v15 ? "pg_database_collation_actual_version(oid)" : "NULL::text"} AS actual_version,
       ${v15 ? "datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid)" : "false"} AS version_mismatch
FROM pg_database
WHERE datname = current_database()`;
}

/** pg_collation objects whose recorded version differs from the library's (ALTER COLLATION page query). */
export const COLLATION_VERSION_MISMATCH_SQL = `
SELECT collprovider::text AS provider, collversion AS recorded,
       pg_collation_actual_version(oid) AS actual,
       count(*)::int AS n, (array_agg(collname ORDER BY collname))[1:5] AS sample
FROM pg_collation
WHERE collprovider <> 'd' AND collversion IS DISTINCT FROM pg_collation_actual_version(oid)
GROUP BY 1, 2, 3
ORDER BY n DESC`;

/**
 * Indexes with at least one key column under a libc/ICU collation other than C/POSIX,
 * biggest first, plus the total count and bytes (window functions run before LIMIT).
 * pg_index.indcollation holds one collation OID per KEY column (indnkeyatts values, zero
 * for a non-collatable type); an oidvector subscript is zero-based. The "default"
 * collation row (collprovider 'd') stands for the database's own datcollate/provider.
 */
export function collationIndexesSql(major: number): string {
  const provider = major >= 15 ? "datlocprovider" : "'c'::\"char\"";
  return `
WITH d AS (
  SELECT datcollate, ${provider} AS provider FROM pg_database WHERE datname = current_database()
)
SELECT g.*, count(*) OVER ()::int AS total_n, (sum(g.bytes) OVER ())::bigint AS total_bytes
FROM (
  SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS index_name,
         quote_ident(tn.nspname) || '.' || quote_ident(t.relname) AS table_name,
         am.amname AS am,
         pg_relation_size(c.oid)::bigint AS bytes,
         string_agg(DISTINCT x.label, ', ' ORDER BY x.label) AS collations
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_namespace tn ON tn.oid = t.relnamespace
  JOIN pg_am am ON am.oid = c.relam
  CROSS JOIN LATERAL generate_series(0, i.indnkeyatts - 1) AS k
  JOIN pg_collation co ON co.oid = i.indcollation[k]
  JOIN pg_opclass oc ON oc.oid = i.indclass[k]
  CROSS JOIN d
  CROSS JOIN LATERAL (
    SELECT CASE WHEN co.collprovider = 'd' THEN d.provider ELSE co.collprovider END AS provider,
           CASE WHEN co.collprovider = 'd' THEN d.datcollate ELSE co.collcollate END AS lc,
           CASE WHEN co.collprovider = 'd'
                THEN 'database default (' || CASE WHEN d.provider = 'i' THEN 'icu' ELSE 'libc ' || d.datcollate END || ')'
                ELSE co.collname || ' (' || CASE WHEN co.collprovider = 'i' THEN 'icu' ELSE 'libc' END || ')'
           END AS label
  ) x
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
    AND (x.provider = 'i' OR (x.provider = 'c' AND x.lc NOT IN ('C', 'POSIX')))
    AND oc.opcname NOT LIKE '%!_pattern!_ops' ESCAPE '!'
  GROUP BY c.oid, n.nspname, c.relname, tn.nspname, t.relname, am.amname
) g
ORDER BY g.bytes DESC, g.index_name
LIMIT ${PLAN_LINES}`;
}

/** Every GUC the four checks read, in one round trip. */
export const SETTINGS_SQL = `
SELECT name, setting FROM pg_settings
WHERE name IN ('max_locks_per_transaction', 'max_connections', 'max_prepared_transactions',
               'max_worker_processes', 'max_wal_senders',
               'autovacuum_freeze_max_age', 'autovacuum_multixact_freeze_max_age')`;

/**
 * User relations of the CURRENT database that pg_dump/pg_restore touch during the schema
 * restore. A toast table and its index are counted per user table/matview that has one.
 */
export const RELATION_COUNT_SQL = `
SELECT current_database() AS datname,
       (count(*) FILTER (WHERE c.relkind IN ('r', 'p')))::int AS tables,
       (count(*) FILTER (WHERE c.relkind IN ('i', 'I')))::int AS indexes,
       (count(*) FILTER (WHERE c.relkind IN ('S', 'v', 'm', 'f')))::int AS other,
       (2 * count(*) FILTER (WHERE c.relkind IN ('r', 'm') AND c.reltoastrelid <> 0))::int AS toast
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'i', 'I', 'S', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`;

/** Other databases pg_upgrade restores (template0 refuses connections, template1 is a template). */
export const OTHER_DATABASES_SQL = `
SELECT datname FROM pg_database
WHERE datallowconn AND NOT datistemplate AND datname <> current_database()
ORDER BY 1`;

/** Per-database freeze horizon (cluster-wide catalog, so every database is visible from here). */
export const FREEZE_DBS_SQL = `
SELECT datname, age(datfrozenxid)::int AS xid_age, mxid_age(datminmxid)::int AS mxid_age
FROM pg_database
WHERE datallowconn
ORDER BY 2 DESC`;

/** The oldest relations of the CURRENT database by relfrozenxid (partitioned tables carry none). */
export const FREEZE_TABLES_SQL = `
SELECT CASE WHEN p.oid IS NOT NULL
            THEN quote_ident(pn.nspname) || '.' || quote_ident(p.relname) || ' (toast)'
            ELSE quote_ident(n.nspname) || '.' || quote_ident(c.relname) END AS name,
       age(c.relfrozenxid)::int AS xid_age, mxid_age(c.relminmxid)::int AS mxid_age
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_class p ON c.relkind = 't' AND p.reltoastrelid = c.oid
LEFT JOIN pg_namespace pn ON pn.oid = p.relnamespace
WHERE c.relkind IN ('r', 'm', 't') AND c.relfrozenxid::text <> '0'
ORDER BY age(c.relfrozenxid) DESC,
         coalesce(pn.nspname, n.nspname) IN ('pg_catalog', 'information_schema'), 1
LIMIT 5`;

/**
 * Physical replication clients: walsenders that are neither a base backup nor the active
 * walsender of a logical slot (a subscriber). pg_get_replication_slots() is the function
 * behind the pg_replication_slots view.
 */
export const PHYSICAL_REPLICAS_SQL = `
SELECT r.pid, r.application_name, r.client_addr::text AS client_addr, r.state, r.sync_state
FROM pg_stat_replication r
WHERE r.state IS DISTINCT FROM 'backup'
  AND r.pid NOT IN (
    SELECT active_pid FROM pg_get_replication_slots()
    WHERE slot_type = 'logical' AND active_pid IS NOT NULL
  )
ORDER BY r.application_name, r.pid`;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

type Settings = Partial<Record<string, number>>;

/**
 * Pure: lock slots by the documented formula, max_locks_per_transaction x
 * (max_connections + max_prepared_transactions). A lower bound: lock.c sizes the table
 * with MaxBackends (which also counts autovacuum workers, background workers and WAL
 * senders), so the real table is somewhat larger.
 */
export function lockTableCapacity(s: Settings): number | null {
  const { max_locks_per_transaction: l, max_connections: c, max_prepared_transactions: p } = s;
  if (l === undefined || c === undefined || p === undefined) return null;
  return l * (c + p);
}

/** Pure: swap the database name in a connection string, keeping credentials and options. */
export function databaseUrl(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

/** Pure: 1536 -> "1.5 KiB". */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

interface DbCollation {
  datname: string;
  datcollate: string;
  datctype: string;
  provider: string;
  locale: string | null;
  recorded_version: string | null;
  actual_version: string | null;
  version_mismatch: boolean;
}

interface IndexRow {
  index_name: string;
  table_name: string;
  am: string;
  bytes: string | number;
  collations: string;
  total_n: number;
  total_bytes: string | number;
}

interface StaleCollation {
  provider: string;
  recorded: string | null;
  actual: string | null;
  n: number;
  sample: string[];
}

interface RelationCount {
  datname?: string;
  tables: number;
  indexes: number;
  other: number;
  toast: number;
}

const total = (r: RelationCount) => r.tables + r.indexes + r.other + r.toast;

export async function capacityChecks(db: Db, s: CheckSink, opts: CapacityOpts): Promise<void> {
  const major = Number.isFinite(opts.fromMajor) ? opts.fromMajor : 0;
  const rows = await db
    .unsafe<{ name: string; setting: string }[]>(SETTINGS_SQL)
    .catch(() => [] as { name: string; setting: string }[]);
  const gucs: Settings = {};
  for (const r of rows) gucs[r.name] = Number(r.setting);

  const sections: Array<[string, () => Promise<void>]> = [
    ["collations", () => collationChecks(db, s, major)],
    ["lock-table headroom", () => lockHeadroomChecks(db, s, opts, gucs)],
    ["freeze debt", () => freezeDebtChecks(db, s, gucs)],
    ["hot-standby parameters", () => standbyChecks(db, s, gucs)],
  ];
  for (const [name, run] of sections) {
    try {
      await run();
    } catch (e) {
      s.warn(
        `capacity check '${name}' skipped: ${e instanceof Error ? e.message : String(e)} - audit it by hand`,
      );
    }
  }
}

async function collationChecks(db: Db, s: CheckSink, major: number): Promise<void> {
  log.step("upgrade doctor: collations and REINDEX plan");
  const [d] = await db.unsafe<DbCollation[]>(dbCollationSql(major));
  if (d) {
    const lc =
      d.provider === "i"
        ? `ICU locale ${d.locale ?? "?"}`
        : `libc LC_COLLATE ${d.datcollate}, LC_CTYPE ${d.datctype}`;
    log.detail(
      `database default collation: ${lc}; recorded version ${d.recorded_version ?? "(none)"}, ` +
        `actual now ${d.actual_version ?? "(none)"}`,
    );
    if (d.version_mismatch) {
      s.warn(
        `database collation version mismatch on the SOURCE: recorded '${d.recorded_version}', the ` +
          `library reports '${d.actual_version}' now - text indexes built under the recorded version may ` +
          `already be out of order. REINDEX them (plan below), then ALTER DATABASE ${qi(d.datname)} ` +
          `REFRESH COLLATION VERSION`,
      );
    }
  }

  const idx = await db.unsafe<IndexRow[]>(collationIndexesSql(major));
  const first = idx[0];
  if (!first) {
    if (!d?.version_mismatch) {
      s.ok(
        "no index key uses a libc/ICU collation other than C/POSIX - no collation REINDEX to plan",
      );
    }
  } else {
    s.warn(
      `${first.total_n} index(es) (${fmtBytes(Number(first.total_bytes))}) use a libc/ICU collation other ` +
        `than C/POSIX. pg_upgrade (including --link) carries index files over as-is, so if the target's ` +
        `libc/ICU orders text differently they can return wrong results until rebuilt. REINDEX plan ` +
        `for the target (biggest first), to run when its collation version differs from the source's:`,
    );
    log.detail(
      major === 0 || major >= 15
        ? "check on the target: SELECT datcollversion, pg_database_collation_actual_version(oid) FROM " +
            "pg_database WHERE datname = current_database() - pg_upgrade carries the recorded version over, " +
            "so a difference means the library changed; after the REINDEX run ALTER DATABASE ... REFRESH COLLATION VERSION"
        : "PG < 15 records no collation version: compare the libc/ICU versions of the source and target " +
            "hosts by hand",
    );
    for (const i of idx) {
      log.detail(
        `REINDEX INDEX CONCURRENTLY ${i.index_name};  -- ${fmtBytes(Number(i.bytes))}, ${i.am}, ` +
          `${i.collations}, on ${i.table_name}`,
      );
    }
    if (first.total_n > idx.length) {
      log.detail(`... and ${first.total_n - idx.length} more (${first.total_n} in total)`);
    }
  }

  if (major === 0 || major >= 10) {
    try {
      const stale = await db.unsafe<StaleCollation[]>(COLLATION_VERSION_MISMATCH_SQL);
      for (const c of stale) {
        s.warn(
          `${c.n} pg_collation object(s) (provider ${c.provider}) record version ${c.recorded ?? "(none)"} ` +
            `but the library reports ${c.actual ?? "(none)"}: ${c.sample.join(", ")}${c.n > c.sample.length ? ", ..." : ""} ` +
            `- REINDEX the indexes that depend on them (the plan above lists those on non-C collations), ` +
            `then ALTER COLLATION ... REFRESH VERSION`,
        );
      }
    } catch (e) {
      log.detail(
        `pg_collation versions not checked: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

async function lockHeadroomChecks(
  db: Db,
  s: CheckSink,
  opts: CapacityOpts,
  g: Settings,
): Promise<void> {
  log.step("upgrade doctor: lock-table headroom");
  const cap = lockTableCapacity(g);
  const [here] = await db.unsafe<RelationCount[]>(RELATION_COUNT_SQL);
  if (cap === null || !here) {
    log.detail("lock-table settings or relation counts not readable - check skipped");
    return;
  }
  const counts: RelationCount[] = [{ ...here, datname: here.datname ?? "current database" }];
  const skipped: string[] = [];
  const others = await db.unsafe<{ datname: string }[]>(OTHER_DATABASES_SQL);
  for (const o of others) {
    let conn: Db | undefined;
    try {
      conn = (opts.openDb ?? ((n) => connectSourceOnly(databaseUrl(opts.sourceUrl, n))))(o.datname);
      const [c] = await conn.unsafe<RelationCount[]>(RELATION_COUNT_SQL);
      if (c) counts.push({ ...c, datname: o.datname });
    } catch (e) {
      skipped.push(`${o.datname} (${e instanceof Error ? e.message : String(e)})`);
    } finally {
      try {
        await conn?.end({ timeout: 5 });
      } catch {
        // best effort: the audit is read-only and the process exits right after
      }
    }
  }
  log.detail(`relations per database: ${counts.map((c) => `${c.datname} ${total(c)}`).join(", ")}`);
  const worst = counts.reduce((a, b) => (total(b) > total(a) ? b : a));
  const n = total(worst);
  const pct = Math.round((n / cap) * 100);
  const formula =
    `${cap} lock slots = max_locks_per_transaction ${g.max_locks_per_transaction} x (max_connections ` +
    `${g.max_connections} + max_prepared_transactions ${g.max_prepared_transactions})`;
  const uncounted =
    skipped.length > 0 ? ` [other databases not counted: ${skipped.join("; ")}]` : "";
  const rels =
    `${worst.datname} holds ${n} relations (${worst.tables} tables, ${worst.indexes} indexes, ` +
    `${worst.toast} toast, ${worst.other} sequences/views/matviews/foreign tables)`;
  if (n * 2 >= cap) {
    s.warn(
      `lock table headroom: ${rels} against ${formula} (${pct}%). pg_upgrade restores each database's ` +
        `schema with pg_dump/pg_restore, and provider scripts that change ownership across all objects ` +
        `run in one transaction; both can lock most relations at once and fail with SQLSTATE 53200 ` +
        `"out of shared memory" (hint: increase max_locks_per_transaction). Raise ` +
        `max_locks_per_transaction (restart required) on the source and target before upgrading; with ` +
        `pg_upgrade --jobs the databases restore in parallel, so their locks add up${uncounted}`,
    );
  } else {
    s.ok(`lock table headroom: ${rels}, ${pct}% of ${formula}${uncounted}`);
  }
  log.detail(
    "the documented formula is a lower bound: the server also sizes the lock table for autovacuum " +
      "workers, background workers and WAL senders (PG17 lock.c NLOCKENTS / MaxBackends)",
  );
}

interface FreezeDb {
  datname: string;
  xid_age: number;
  mxid_age: number;
}

async function freezeDebtChecks(db: Db, s: CheckSink, g: Settings): Promise<void> {
  log.step("upgrade doctor: freeze debt");
  const xidMax = g.autovacuum_freeze_max_age;
  const mxMax = g.autovacuum_multixact_freeze_max_age;
  const dbs = await db.unsafe<FreezeDb[]>(FREEZE_DBS_SQL);
  if (xidMax === undefined || mxMax === undefined || dbs.length === 0) {
    log.detail("freeze horizon or autovacuum limits not readable - check skipped");
    return;
  }
  const over: string[] = [];
  for (const d of dbs) {
    if (d.xid_age > xidMax) {
      over.push(
        `${d.datname} age(datfrozenxid)=${d.xid_age} (autovacuum_freeze_max_age ${xidMax})`,
      );
    }
    if (d.mxid_age > mxMax) {
      over.push(
        `${d.datname} mxid_age(datminmxid)=${d.mxid_age} (autovacuum_multixact_freeze_max_age ${mxMax})`,
      );
    }
  }
  if (over.length === 0) {
    const x = Math.max(...dbs.map((d) => d.xid_age));
    const m = Math.max(...dbs.map((d) => d.mxid_age));
    s.ok(
      `freeze debt: oldest age(datfrozenxid) ${x} (${Math.round((x / xidMax) * 100)}% of ` +
        `autovacuum_freeze_max_age ${xidMax}), oldest mxid_age(datminmxid) ${m} ` +
        `(${Math.round((m / mxMax) * 100)}% of autovacuum_multixact_freeze_max_age ${mxMax}) ` +
        `across ${dbs.length} database(s)`,
    );
    return;
  }
  const tables =
    await db.unsafe<{ name: string; xid_age: number; mxid_age: number }[]>(FREEZE_TABLES_SQL);
  s.warn(
    `freeze debt above the autovacuum limits: ${over.join("; ")}. pg_upgrade reuses the old data files, ` +
      `so unfrozen tuples and the old relfrozenxid/relminmxid come along and the debt becomes the new ` +
      `cluster's first big vacuum workload. Oldest tables in the connected database: ` +
      `${tables.map((t) => `${t.name} [xid ${t.xid_age}, mxid ${t.mxid_age}]`).join(", ") || "(none)"}. ` +
      `Run VACUUM (FREEZE) on them before the window, or expect long anti-wraparound vacuums afterwards`,
  );
}

const STANDBY_GUCS = [
  "max_connections",
  "max_worker_processes",
  "max_wal_senders",
  "max_prepared_transactions",
  "max_locks_per_transaction",
] as const;

async function standbyChecks(db: Db, s: CheckSink, g: Settings): Promise<void> {
  log.step("upgrade doctor: hot-standby parameters");
  const reps =
    await db.unsafe<
      {
        pid: number;
        application_name: string | null;
        client_addr: string | null;
        state: string | null;
        sync_state: string | null;
      }[]
    >(PHYSICAL_REPLICAS_SQL);
  if (reps.length === 0) {
    s.ok("no physical replica is streaming from the source (pg_stat_replication)");
    return;
  }
  const list = reps
    .map(
      (r) =>
        `${r.application_name || "?"} (${r.client_addr ?? "?"}, ${r.state ?? "?"}, ${r.sync_state ?? "?"})`,
    )
    .join(", ");
  const values = STANDBY_GUCS.map((k) => `${k}=${g[k] ?? "?"}`).join(", ");
  s.warn(
    `${reps.length} physical replica(s) stream from the source: ${list}. pg_upgrade on the primary does ` +
      `not upgrade them: recreate each standby after the upgrade (the pg_upgrade docs describe an rsync ` +
      `shortcut for link mode only). A standby must run these settings equal to or greater than the ` +
      `primary's, otherwise recovery pauses: ${values}. When you raise any of them (for example ` +
      `max_locks_per_transaction for the lock-table check above) change the standbys FIRST, then the primary`,
  );
}
