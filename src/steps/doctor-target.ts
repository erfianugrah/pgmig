import type { Secrets } from "../config.ts";
import { classifyConn, type Db, type PgProvider } from "../db.ts";
import { log } from "../log.ts";
import { isSupabaseSource, restoreSchemaCmd, SUPABASE_MANAGED_SCHEMAS } from "./bootstrap.ts";

/**
 * Source-vs-target doctor checks that need both databases:
 *
 *  1. lock-table capacity of the target against the number of relations the schema load creates
 *  2. default-locale and collation parity (and collation library versions)
 *  3. C library (glibc vs musl): a musl database names a locale but sorts by codepoint
 *  4. CPU architecture (char signedness)
 *
 * Each check is advisory-or-fail on its own evidence and never throws: a query the connected
 * role may not run becomes one warn line (doctor is tolerant by design).
 */

export type Sink = { ok(m: string): void; warn(m: string): void; fail(m: string): void };

const fmt = (n: number) => n.toLocaleString("en-US");

const count = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

/** `a, b, c +2 more` for message lists. */
function listNames(names: string[], max = 5): string {
  const shown = names.slice(0, max).join(", ");
  return names.length > max ? `${shown} +${names.length - max} more` : shown;
}

// ── shared scope: which relations does `bootstrap` create? ────────────────────────────────────

/**
 * Regex (as a string, valid in both JS and Postgres ARE) matching the schemas `bootstrap` excludes
 * from the schema dump of a Supabase source: the managed list, with pg_dump's `*` wildcard as `.*`.
 */
export function nonAppSchemaRegex(): string {
  return `^(?:${SUPABASE_MANAGED_SCHEMAS.map((s) => s.replace(/\*/g, ".*")).join("|")})$`;
}

const sqlLit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * WHERE fragment for the pg_class row `c` (joined to pg_namespace `n`): the relations pg_dump
 * writes into the schema file and the restore creates. Skips system schemas, the managed schemas
 * of a Supabase source and extension members (CREATE EXTENSION creates those outside the dump).
 * simplify: a sequence owned by an extension table is still counted (slight over-count). If a
 * target ever sits within that margin of its lock capacity, exclude sequences whose owning table
 * is an extension member.
 */
export function dumpedRelationFilter(c: string, n: string, supabaseSource: boolean): string {
  return `
    AND ${n}.nspname <> 'information_schema' AND ${n}.nspname NOT LIKE 'pg\\_%'
    ${supabaseSource ? `AND ${n}.nspname !~ ${sqlLit(nonAppSchemaRegex())}` : ""}
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_class'::regclass AND d.objid = ${c}.oid AND d.deptype = 'e')
    AND NOT EXISTS (SELECT 1 FROM pg_index x
                    JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = x.indrelid
                                    AND d.deptype = 'e'
                    WHERE x.indexrelid = ${c}.oid)`;
}

// ── 1. lock-table capacity ────────────────────────────────────────────────────────────────────

/** bootstrap restores the schema with psql --single-transaction: derived, not assumed. */
export const SCHEMA_LOAD_IS_ATOMIC = restoreSchemaCmd("postgres://x", "schema.sql").includes(
  "--single-transaction",
);

/** Share of the lock table at which the check warns / fails (fail only for an atomic load). */
const LOCK_WARN_FRACTION = 0.5;
const LOCK_FAIL_FRACTION = 1;

export interface LockGucs {
  versionNum: number;
  maxLocks: number;
  maxConnections: number;
  /** autovacuum_worker_slots (PG18+), else autovacuum_max_workers. */
  autovacuumSlots: number;
  maxWorkerProcesses: number;
  maxWalSenders: number;
  maxPrepared: number;
}

/** Background processes counted in MaxBackends besides the ones the GUCs name. */
export const specialWorkers = (versionNum: number) => (versionNum >= 170000 ? 2 : 1);

/**
 * MaxBackends as postinit.c computes it (REL_15 .. REL_18): max_connections + autovacuum workers +
 * background worker processes + WAL senders + the special workers (the autovacuum launcher; PG17+
 * adds the slotsync worker). It is larger than max_connections alone.
 */
export function maxBackends(g: LockGucs): number {
  return (
    g.maxConnections +
    g.autovacuumSlots +
    g.maxWorkerProcesses +
    g.maxWalSenders +
    specialWorkers(g.versionNum)
  );
}

/**
 * Nominal size of the shared lock table: lock.c `NLOCKENTS()` =
 * max_locks_per_transaction * (MaxBackends + max_prepared_transactions). The server can grow the
 * lock hash into spare shared memory, so the real limit sits somewhat above this (measured +20% on
 * PG 17.12 with max_connections=20); it is not guaranteed, so doctor treats the nominal figure as
 * the limit.
 */
export function lockTableSlots(g: LockGucs): number {
  return g.maxLocks * (maxBackends(g) + g.maxPrepared);
}

export function gradeLockLoad(
  needed: number,
  slots: number,
  atomic: boolean,
): { level: "ok" | "warn" | "fail"; pct: number } {
  const ratio = slots > 0 ? needed / slots : needed > 0 ? Number.POSITIVE_INFINITY : 0;
  const pct = Math.round(ratio * 100);
  if (ratio >= LOCK_FAIL_FRACTION) return { level: atomic ? "fail" : "warn", pct };
  if (ratio >= LOCK_WARN_FRACTION) return { level: "warn", pct };
  return { level: "ok", pct };
}

/** Smallest max_locks_per_transaction (in steps of 64) that puts `needed` under the warn line. */
export function suggestedMaxLocks(needed: number, g: LockGucs): number {
  const perLock = maxBackends(g) + g.maxPrepared;
  const want = Math.ceil(needed / LOCK_WARN_FRACTION / perLock);
  return Math.max(Math.ceil(want / 64) * 64, g.maxLocks);
}

/** The capacity formula with this server's figures filled in, for the check messages. */
export function describeLockCapacity(g: LockGucs): string {
  return (
    `max_locks_per_transaction ${g.maxLocks} x (${maxBackends(g)} backend slots + ` +
    `${g.maxPrepared} prepared transactions; backend slots = max_connections ${g.maxConnections}` +
    ` + autovacuum ${g.autovacuumSlots} + max_worker_processes ${g.maxWorkerProcesses}` +
    ` + max_wal_senders ${g.maxWalSenders} + ${specialWorkers(g.versionNum)} special)`
  );
}

export interface RelationRow {
  relkind: string;
  n: number;
  toasted: number;
}

export interface RelationSummary {
  tables: number;
  indexes: number;
  sequences: number;
  views: number;
  /** TOAST tables plus their indexes: one pair per relation that has a TOAST table. */
  toast: number;
  total: number;
}

/** Fold the per-relkind rows into the figures the message quotes. Every relation keeps a lock. */
export function summarizeRelations(rows: RelationRow[]): RelationSummary {
  const s = { tables: 0, indexes: 0, sequences: 0, views: 0, toast: 0, total: 0 };
  for (const r of rows) {
    const n = Number(r.n);
    if (r.relkind === "r" || r.relkind === "p" || r.relkind === "f") s.tables += n;
    else if (r.relkind === "i" || r.relkind === "I") s.indexes += n;
    else if (r.relkind === "S") s.sequences += n;
    else if (r.relkind === "v" || r.relkind === "m") s.views += n;
    s.toast += 2 * Number(r.toasted);
  }
  s.total = s.tables + s.indexes + s.sequences + s.views + s.toast;
  return s;
}

const GUCS_SQL = `SELECT current_setting('server_version_num')::int AS version_num,
       current_setting('max_locks_per_transaction')::int AS max_locks,
       current_setting('max_connections')::int AS max_connections,
       coalesce(current_setting('autovacuum_worker_slots', true),
                current_setting('autovacuum_max_workers'))::int AS autovacuum_slots,
       current_setting('max_worker_processes')::int AS max_worker_processes,
       current_setting('max_wal_senders')::int AS max_wal_senders,
       current_setting('max_prepared_transactions')::int AS max_prepared`;

const relationsSql = (supabaseSource: boolean) => `
  SELECT c.relkind::text AS relkind, count(*)::int AS n,
         count(*) FILTER (WHERE c.reltoastrelid <> 0)::int AS toasted
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p','i','I','S','v','m','f')
  ${dumpedRelationFilter("c", "n", supabaseSource)}
  GROUP BY 1`;

export async function readLockGucs(db: Db): Promise<LockGucs> {
  const [r] = (await db.unsafe(GUCS_SQL)) as Record<string, unknown>[];
  if (!r) throw new Error("no row for lock-table settings");
  return {
    versionNum: Number(r.version_num),
    maxLocks: Number(r.max_locks),
    maxConnections: Number(r.max_connections),
    autovacuumSlots: Number(r.autovacuum_slots),
    maxWorkerProcesses: Number(r.max_worker_processes),
    maxWalSenders: Number(r.max_wal_senders),
    maxPrepared: Number(r.max_prepared),
  };
}

export interface LockCheckOpts {
  supabaseSource: boolean;
  targetProvider?: PgProvider;
  targetRef?: string;
}

/**
 * Will the target's lock table survive the schema load? `bootstrap` restores the schema in ONE
 * transaction (psql --single-transaction); CREATE TABLE/INDEX/SEQUENCE/VIEW/... each take an
 * ACCESS EXCLUSIVE lock on the new relation (TOAST table and its index included) that is held until
 * the commit, so the lock table must hold one entry per relation at once. Past capacity the load
 * aborts with SQLSTATE 53200 "out of shared memory" and the hint to raise max_locks_per_transaction.
 * Row types and constraints take further entries (measured: ~6 per table with a PK and a TOAST
 * table, 4 of them relations), which is why the check starts warning at half of capacity.
 */
export async function checkLockCapacity(
  source: Db,
  target: Db,
  opts: LockCheckOpts,
  s: Sink,
): Promise<void> {
  const [g, srcRows, tgtRows] = await Promise.all([
    readLockGucs(target),
    source.unsafe(relationsSql(opts.supabaseSource)) as Promise<RelationRow[]>,
    target.unsafe(relationsSql(opts.supabaseSource)) as Promise<RelationRow[]>,
  ]);
  const src = summarizeRelations(srcRows);
  const tgt = summarizeRelations(tgtRows);
  const slots = lockTableSlots(g);

  if (src.total === 0) {
    s.ok("target lock table: no application relations on the source, nothing to load");
    return;
  }
  if (tgt.total >= src.total) {
    s.ok(
      `target lock table: schema already on the target (${fmt(tgt.total)} relations there, ` +
        `${fmt(src.total)} on the source) - no schema load left to size`,
    );
    return;
  }
  const needed = src.total - tgt.total;
  const { level, pct } = gradeLockLoad(needed, slots, SCHEMA_LOAD_IS_ATOMIC);
  const capacity = describeLockCapacity(g);
  if (level === "ok") {
    s.ok(
      `target lock table fits the schema load: ~${fmt(needed)} relation locks of ${fmt(slots)} ` +
        `(${pct}%; ${capacity})`,
    );
    return;
  }
  const want = suggestedMaxLocks(needed, g);
  const remedy =
    opts.targetProvider === "supabase" && opts.targetRef
      ? `supabase postgres-config update --remote=${opts.targetRef} --experimental ` +
        `--config max_locks_per_transaction=${want} (Restart: Yes)`
      : `set max_locks_per_transaction >= ${want} on the target (server start only; on managed ` +
        "Postgres use the provider's parameter settings) and restart";
  const load =
    `schema load needs ~${fmt(needed)} lock entries (${count(src.tables, "table")}, ` +
    `${count(src.indexes, "index", "indexes")}, ${count(src.sequences, "sequence")}, ` +
    `${count(src.views, "view")}, ${fmt(src.toast)} TOAST relations) against ${fmt(slots)} ` +
    `available (${pct}%; ${capacity})`;
  s[level](
    level === "fail"
      ? `target lock table too small: ${load}. bootstrap restores the schema in one transaction ` +
          "(psql --single-transaction) and every created relation keeps its lock until the " +
          'commit, so the load aborts with SQLSTATE 53200 "out of shared memory". ' +
          `Fix: ${remedy}.`
      : `target lock table is ${pct}% used by the schema load: ${load}. Row types and constraints ` +
          `take further entries, and other sessions hold some. Fix before bootstrap: ${remedy}.`,
  );
}

// ── 2. locale and collation parity ────────────────────────────────────────────────────────────

const PROVIDERS: Record<string, string> = { c: "libc", i: "icu", b: "builtin", d: "default" };

/** Compare locale names by meaning: case, `UTF-8` vs `utf8`, and `POSIX` vs `C` are spellings. */
function normLocale(s: string | null): string | null {
  if (s === null) return null;
  const l = s.toLowerCase().replace(/utf-8/g, "utf8");
  return l === "posix" ? "c" : l;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export interface DbLocale {
  provider: string;
  collate: string | null;
  ctype: string | null;
  /** ICU / builtin locale name (datlocale; daticulocale on PG15/16); null for libc. */
  locale: string | null;
  encoding: string;
  recordedVersion: string | null;
  actualVersion: string | null;
}

/**
 * Read a `{ d: to_jsonb(pg_database row), encoding, actual_version }` row. The row arrives as
 * jsonb so the same query works on every version (datlocprovider/datcollversion are PG15+, the ICU
 * locale column is daticulocale on 15/16 and datlocale from 17).
 */
export function parseDbLocale(row: Record<string, unknown>): DbLocale {
  const d = (row.d ?? {}) as Record<string, unknown>;
  return {
    provider: PROVIDERS[str(d.datlocprovider) ?? "c"] ?? "libc",
    collate: str(d.datcollate),
    ctype: str(d.datctype),
    locale: str(d.datlocale) ?? str(d.daticulocale),
    encoding: str(row.encoding) ?? "?",
    recordedVersion: str(d.datcollversion),
    actualVersion: str(row.actual_version),
  };
}

/** Differences between two default locales, worded for the message ("" list = parity). */
export function diffDbLocale(src: DbLocale, tgt: DbLocale): string[] {
  const out: string[] = [];
  if (src.provider !== tgt.provider)
    out.push(`datlocprovider ${src.provider} (source) vs ${tgt.provider} (target)`);
  if (normLocale(src.collate) !== normLocale(tgt.collate))
    out.push(`datcollate ${src.collate} (source) vs ${tgt.collate} (target)`);
  if (normLocale(src.ctype) !== normLocale(tgt.ctype))
    out.push(`datctype ${src.ctype} (source) vs ${tgt.ctype} (target)`);
  if (
    (src.provider !== "libc" || tgt.provider !== "libc") &&
    normLocale(src.locale) !== normLocale(tgt.locale)
  )
    out.push(`locale ${src.locale ?? "n/a"} (source) vs ${tgt.locale ?? "n/a"} (target)`);
  if (
    out.length === 0 &&
    src.actualVersion &&
    tgt.actualVersion &&
    src.actualVersion !== tgt.actualVersion
  )
    out.push(
      `${src.provider} library version ${src.actualVersion} (source) vs ${tgt.actualVersion} (target)`,
    );
  return out;
}

/** The recorded collation version no longer matches the installed library (docs: REFRESH VERSION). */
export function staleDbLocale(l: DbLocale): string | null {
  return l.recordedVersion && l.actualVersion && l.recordedVersion !== l.actualVersion
    ? `recorded collation version ${l.recordedVersion}, installed library ${l.actualVersion}`
    : null;
}

export interface CollationRow {
  schema: string;
  name: string;
  provider: string;
  collate: string | null;
  ctype: string | null;
  locale: string | null;
  recordedVersion: string | null;
  actualVersion: string | null;
  /** Indexes on the source that use it (0 for target rows). */
  indexes: number;
}

/** Read `{ schema, name, c: to_jsonb(pg_collation row), actual_version, indexes }`. */
export function parseCollation(row: Record<string, unknown>): CollationRow {
  const c = (row.c ?? {}) as Record<string, unknown>;
  return {
    schema: String(row.schema),
    name: String(row.name),
    provider: PROVIDERS[str(c.collprovider) ?? "c"] ?? "libc",
    collate: str(c.collcollate),
    ctype: str(c.collctype),
    locale: str(c.colllocale) ?? str(c.colliculocale),
    recordedVersion: str(c.collversion),
    actualVersion: str(row.actual_version),
    indexes: Number(row.indexes ?? 0),
  };
}

export interface CollationFindings {
  /** System collations (pg_catalog) the target lacks: the schema load cannot create them. */
  missing: CollationRow[];
  definitionDiffers: { source: CollationRow; target: CollationRow }[];
  versionDiffers: { source: CollationRow; target: CollationRow }[];
  sourceStale: CollationRow[];
  targetStale: CollationRow[];
}

const staleCollation = (c: CollationRow) =>
  c.recordedVersion !== null && c.actualVersion !== null && c.recordedVersion !== c.actualVersion;

const sameDefinition = (a: CollationRow, b: CollationRow) =>
  a.provider === b.provider &&
  normLocale(a.collate) === normLocale(b.collate) &&
  normLocale(a.ctype) === normLocale(b.ctype) &&
  normLocale(a.locale) === normLocale(b.locale);

/**
 * Compare the collations the source's indexes use with what the target has under the same
 * schema-qualified name. A collation outside pg_catalog is created by the schema dump itself
 * (CREATE COLLATION), so only a missing pg_catalog one blocks the load.
 */
export function diffCollations(src: CollationRow[], tgt: CollationRow[]): CollationFindings {
  const byKey = new Map(tgt.map((c) => [`${c.schema}.${c.name}`, c]));
  const f: CollationFindings = {
    missing: [],
    definitionDiffers: [],
    versionDiffers: [],
    sourceStale: src.filter(staleCollation),
    targetStale: tgt.filter(staleCollation),
  };
  for (const s of src) {
    const t = byKey.get(`${s.schema}.${s.name}`);
    if (!t) {
      if (s.schema === "pg_catalog") f.missing.push(s);
    } else if (!sameDefinition(s, t)) {
      f.definitionDiffers.push({ source: s, target: t });
    } else if (s.actualVersion && t.actualVersion && s.actualVersion !== t.actualVersion) {
      f.versionDiffers.push({ source: s, target: t });
    }
  }
  return f;
}

const VERSION_NUM_SQL = "SELECT current_setting('server_version_num')::int AS version_num";

const dbLocaleSql = (versionNum: number) => `
  SELECT to_jsonb(d) AS d, getdatabaseencoding() AS encoding,
         ${versionNum >= 150000 ? "pg_database_collation_actual_version(d.oid)" : "NULL::text"} AS actual_version
  FROM pg_database d WHERE d.datname = current_database()`;

async function readDbLocale(db: Db): Promise<DbLocale> {
  const [v] = (await db.unsafe(VERSION_NUM_SQL)) as Record<string, unknown>[];
  const [row] = (await db.unsafe(dbLocaleSql(Number(v?.version_num ?? 0)))) as Record<
    string,
    unknown
  >[];
  if (!row) throw new Error("no pg_database row for the current database");
  return parseDbLocale(row);
}

/** Non-default collations (not C/POSIX) behind the indexed columns pg_dump will recreate. */
const usedCollationsSql = (supabaseSource: boolean) => `
  WITH used AS (
    SELECT u.collid, count(DISTINCT i.indexrelid)::int AS indexes
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL unnest(i.indcollation::oid[]) AS u(collid)
    WHERE true
    ${dumpedRelationFilter("c", "n", supabaseSource)}
    GROUP BY u.collid
  )
  SELECT cn.nspname AS schema, co.collname AS name, to_jsonb(co) AS c,
         pg_collation_actual_version(co.oid) AS actual_version, used.indexes
  FROM used
  JOIN pg_collation co ON co.oid = used.collid
  JOIN pg_namespace cn ON cn.oid = co.collnamespace
  WHERE co.collprovider <> 'd'
    AND NOT (cn.nspname = 'pg_catalog' AND co.collname IN ('C', 'POSIX', 'ucs_basic'))
  ORDER BY 1, 2`;

const TARGET_COLLATIONS_SQL = `
  SELECT cn.nspname AS schema, co.collname AS name, to_jsonb(co) AS c,
         pg_collation_actual_version(co.oid) AS actual_version
  FROM pg_collation co
  JOIN pg_namespace cn ON cn.oid = co.collnamespace
  JOIN jsonb_to_recordset($1::text::jsonb) AS w(nsp text, name text)
    ON w.nsp = cn.nspname AND w.name = co.collname
  WHERE co.collencoding IN (-1, pg_char_to_encoding(getdatabaseencoding()))`;

const q = (c: CollationRow) => `"${c.name}"`;

/**
 * Default-locale parity plus the collations behind indexed source columns.
 *
 * Why it matters (PostgreSQL docs, locale.html and collation.html): LC_COLLATE is the string sort
 * order and LC_CTYPE the character classification (letters, upper/lower case); both are fixed when
 * the database is created. A logical copy sends values and builds every index on the target, so a
 * library difference corrupts nothing - but text sorts, ranges and case mapping can differ after
 * cutover. A collation the target lacks fails the schema load outright.
 */
export async function checkLocaleParity(
  source: Db,
  target: Db,
  opts: { supabaseSource: boolean },
  s: Sink,
): Promise<void> {
  const [sl, tl] = await Promise.all([readDbLocale(source), readDbLocale(target)]);

  const diffs = diffDbLocale(sl, tl);
  if (diffs.length === 0) {
    const names = sl.provider === "libc" ? `${sl.collate}/${sl.ctype}` : (sl.locale ?? "-");
    s.ok(`source and target default locale match (${sl.provider} ${names}, ${sl.encoding})`);
  } else {
    s.warn(
      `source and target default locale differ: ${diffs.join("; ")}. LC_COLLATE is the string ` +
        "sort order and LC_CTYPE the character classification (upper/lower case, letter classes); " +
        "neither can change after CREATE DATABASE. A logical copy builds every index on the " +
        "target, so nothing is corrupted, but ORDER BY, range scans and case mapping on text can " +
        "return different results after cutover. Use a target created with the source's locale, " +
        "or confirm the application does not depend on it.",
    );
  }
  for (const [side, l] of [
    ["source", sl],
    ["target", tl],
  ] as const) {
    const stale = staleDbLocale(l);
    if (stale)
      s.warn(
        `${side} default collation is stale: ${stale}. Indexes built under the old version may be ` +
          "inconsistent: REINDEX, then ALTER DATABASE ... REFRESH COLLATION VERSION " +
          "(PostgreSQL docs, ALTER COLLATION).",
      );
  }

  const used = (
    (await source.unsafe(usedCollationsSql(opts.supabaseSource))) as Record<string, unknown>[]
  ).map(parseCollation);
  if (used.length === 0) {
    s.ok("no non-default collations behind indexed source columns");
    return;
  }
  const lookup = JSON.stringify(used.map((c) => ({ nsp: c.schema, name: c.name })));
  const found = (
    (await target.unsafe(TARGET_COLLATIONS_SQL, [lookup] as never[])) as Record<string, unknown>[]
  ).map(parseCollation);
  const f = diffCollations(used, found);

  const [firstMissing] = f.missing;
  if (firstMissing) {
    const names = f.missing.map((c) => `${q(c)} (${count(c.indexes, "index", "indexes")})`);
    s.fail(
      `target lacks collation(s) used by indexed source columns: ${listNames(names)}. The ` +
        "schema load (one transaction) aborts with SQLSTATE 42704 " +
        `'collation "${firstMissing.schema}.${firstMissing.name}" for encoding "${tl.encoding}" ` +
        "does not exist'. Install that OS locale (libc) or an ICU build that ships it on the " +
        "target, or move those columns to a collation both sides have.",
    );
  }
  if (f.definitionDiffers.length > 0)
    s.warn(
      "collation defined differently on the target under the same name: " +
        listNames(
          f.definitionDiffers.map(
            ({ source: a, target: b }) =>
              `${q(a)} (${a.provider} ${a.locale ?? a.collate} vs ${b.provider} ${b.locale ?? b.collate})`,
          ),
        ) +
        ". Text sorts under it will differ between source and target.",
    );
  if (f.versionDiffers.length > 0)
    s.warn(
      "collation library version differs between source and target: " +
        listNames(
          f.versionDiffers.map(
            ({ source: a, target: b }) => `${q(a)} (${a.actualVersion} vs ${b.actualVersion})`,
          ),
        ) +
        ". The target builds its indexes under its own library, so none is stale, but text can " +
        "sort differently after cutover.",
    );
  for (const [side, rows] of [
    ["source", f.sourceStale],
    ["target", f.targetStale],
  ] as const)
    if (rows.length > 0)
      s.warn(
        `${side} collation version is stale: ` +
          listNames(
            rows.map(
              (c) => `${q(c)} (recorded ${c.recordedVersion}, installed ${c.actualVersion})`,
            ),
          ) +
          ". Indexes built under the old version may be inconsistent: REINDEX, then " +
          "ALTER COLLATION ... REFRESH VERSION (PostgreSQL docs, ALTER COLLATION).",
      );
  if (
    f.missing.length +
      f.definitionDiffers.length +
      f.versionDiffers.length +
      f.sourceStale.length +
      f.targetStale.length ===
    0
  )
    s.ok(
      `${used.length} collation(s) behind indexed source columns exist on the target with the ` +
        `same definition and library version (${listNames(used.map(q))})`,
    );
}

// ── 3. C library: glibc vs musl ───────────────────────────────────────────────────────────────

export type Libc = "glibc" | "musl";

/**
 * C library out of the platform triple in `select version()`: `...-linux-gnu` is glibc,
 * `...-linux-musl` is musl (the Alpine images: `aarch64-unknown-linux-musl, compiled by gcc
 * (Alpine 15.2.0)`, read on postgres:17-alpine 2026-12-04). Null where the triple names neither
 * (macOS, Windows, BSD) or the string has no triple.
 */
export function parseLibc(version: string): Libc | null {
  const triple = version.match(/ on [A-Za-z0-9_]+-([^\s,]+)/)?.[1] ?? "";
  if (/(^|-)musl/.test(triple)) return "musl";
  if (/(^|-)gnu/.test(triple)) return "glibc";
  return null;
}

export interface LibcSide {
  libc: Libc | null;
  /** Default collation provider of the database (libc, icu, builtin). */
  provider: string;
  /** datcollate; null when the provider records none. */
  collate: string | null;
  /** `'a' < 'B'` under the default collation: true for a locale order, false for codepoint order. */
  localeAware: boolean | null;
}

/** C, POSIX and C.UTF-8 order by codepoint under glibc and musl alike. */
function isCodepointLocale(collate: string | null): boolean {
  const l = normLocale(collate);
  return l === null || l === "c" || l.startsWith("c.");
}

const libcLocaleInUse = (x: LibcSide) => x.provider === "libc" && !isCodepointLocale(x.collate);

function describeSide(label: string, x: LibcSide): string | null {
  if (!libcLocaleInUse(x)) return null;
  // musl's strcoll compares bytes whatever the locale says; a measured codepoint order says the same.
  if (x.localeAware === false || (x.localeAware === null && x.libc === "musl"))
    return `${label} database names libc locale ${x.collate} but orders text by codepoint`;
  if (x.localeAware === true) return `${label} database orders text by locale ${x.collate}`;
  return `${label} database uses libc locale ${x.collate}`;
}

/**
 * Compare the C libraries behind two databases whose default collation is a libc locale.
 *
 * Why the default-locale line cannot see this: a musl database (postgres:*-alpine) reports
 * datcollate en_US.utf8 like a glibc one, but musl's `strcoll` is `strcmp`
 * (https://git.musl-libc.org/cgit/musl/plain/src/locale/strcoll.c, read 2026-12-04), so it orders
 * text by codepoint. Measured on postgres:17-alpine against postgres:17-bookworm: `'a' < 'B'` is
 * false against true, `lower('É')` is the same, and pg_collation holds only C and POSIX as libc
 * rows against C, C.utf8, en_US and en_US.utf8. The sort probe is therefore the evidence; the
 * library name from `version()` is the explanation and the fallback.
 *
 * Returns null when there is nothing to say: same library (or unknown) and the same order.
 */
export function libcFinding(
  src: LibcSide,
  tgt: LibcSide,
): { level: "ok" | "warn"; message: string } | null {
  const flavorsDiffer = src.libc !== null && tgt.libc !== null && src.libc !== tgt.libc;
  const orderDiffers =
    libcLocaleInUse(src) &&
    libcLocaleInUse(tgt) &&
    src.localeAware !== null &&
    tgt.localeAware !== null &&
    src.localeAware !== tgt.localeAware;
  if (!flavorsDiffer && !orderDiffers) return null;
  if (!libcLocaleInUse(src) && !libcLocaleInUse(tgt))
    return {
      level: "ok",
      message:
        `source runs ${src.libc} and target runs ${tgt.libc}, but no libc locale in use ` +
        "(default collations are C or ICU), so text order does not depend on the C library",
    };

  const sides = [describeSide("source", src), describeSide("target", tgt)].filter(Boolean);
  const probe =
    src.localeAware !== null && tgt.localeAware !== null
      ? `Sort probe 'a' < 'B' under the default collation: ${src.localeAware} on the source, ` +
        `${tgt.localeAware} on the target.`
      : "The sort order was not measured (the probe query failed).";
  const head = flavorsDiffer
    ? `source C library is ${src.libc}, target is ${tgt.libc}: ${sides.join("; ")}.`
    : `default collation orders text differently under the same locale name: ${sides.join("; ")}.`;
  const fix = flavorsDiffer
    ? "Create the target on the same C library as the source, or make the order explicit: an ICU " +
      'collation (locale-aware on any library; the Alpine images ship ICU), COLLATE "C" where ' +
      "codepoint order is what the application relies on, or a glibc-based image " +
      "(postgres:*-bookworm) for a locale order."
    : "The target's C library may not provide the locale (musl-based images, such as the Alpine " +
      'ones, have none): use an ICU collation, COLLATE "C" where codepoint order is meant, or an ' +
      "image with the locale installed.";
  return {
    level: "warn",
    message:
      `${head} ${probe} A logical copy builds every index on the target, so nothing is ` +
      "corrupted, but ORDER BY, < and > comparisons and range scans on text return a different " +
      `order after cutover. ${fix}`,
  };
}

const SORT_PROBE_SQL = "SELECT ('a'::text < 'B'::text) AS locale_aware";

async function readLibcSide(db: Db): Promise<LibcSide> {
  const [vRows, locale] = await Promise.all([
    db.unsafe("SELECT version() AS v") as Promise<{ v: string }[]>,
    readDbLocale(db),
  ]);
  let localeAware: boolean | null = null;
  try {
    const [r] = (await db.unsafe(SORT_PROBE_SQL)) as { locale_aware?: unknown }[];
    const v = r?.locale_aware;
    localeAware = v === true || v === "t" ? true : v === false || v === "f" ? false : null;
  } catch {
    // the library name still decides; the message says the order was not measured
  }
  return {
    libc: parseLibc(String(vRows[0]?.v ?? "")),
    provider: locale.provider,
    collate: locale.collate,
    localeAware,
  };
}

export async function checkLibcParity(source: Db, target: Db, s: Sink): Promise<void> {
  const [sl, tl] = await Promise.all([readLibcSide(source), readLibcSide(target)]);
  const f = libcFinding(sl, tl);
  if (f) s[f.level](f.message);
}

// ── 4. architecture ───────────────────────────────────────────────────────────────────────────

function normalizeArch(a: string): string {
  const l = a.toLowerCase();
  if (l === "arm64" || l === "aarch64") return "aarch64";
  if (l === "amd64" || l === "x86_64" || l === "x64") return "x86_64";
  if (/^i[3-6]86$/.test(l)) return "x86";
  if (l.startsWith("arm")) return "arm";
  return l;
}

/** CPU architecture out of `select version()` ("... on aarch64-unknown-linux-gnu, compiled by"). */
export function parseArch(version: string): string | null {
  const m = version.match(/ on ([A-Za-z0-9_]+)-[^\s,]+/);
  return m?.[1] ? normalizeArch(m[1]) : null;
}

/** Default `char` signedness per the PostgreSQL docs (pg_upgrade --set-char-signedness): x86 signed, ARM unsigned. */
export function charSignedness(arch: string): "signed" | "unsigned" | null {
  if (arch === "x86_64" || arch === "x86") return "signed";
  if (arch === "aarch64" || arch === "arm") return "unsigned";
  return null;
}

/**
 * Compare the CPUs behind two `version()` strings. The commit that added default_char_signedness
 * to pg_control (PostgreSQL 18, 44fe30fdab) says "signed char" is the default on x86 and "unsigned
 * char" on aarch, that this "led to inconsistent results when comparing char data across different
 * platforms", and names GIN and GiST indexes as the on-disk data sorted by char; pg_trgm
 * (contrib/pg_trgm/trgm_op.c, REL_18) picks signed or unsigned trigram comparison from it. That is
 * data in index FILES, so it bites physical copies; logical replication carries values and the
 * schema load builds the indexes on the target (the docs list replication "between PostgreSQL
 * instances on different platforms" as a logical-replication use case).
 */
export function archFinding(
  srcVersion: string,
  tgtVersion: string,
): { level: "ok" | "warn"; message: string } | null {
  const a = parseArch(srcVersion);
  const b = parseArch(tgtVersion);
  if (!a || !b) return null;
  const sa = charSignedness(a);
  const sb = charSignedness(b);
  if (a === b || (sa !== null && sa === sb))
    return {
      level: "ok",
      message: `source and target run on the same CPU architecture family (${a === b ? a : `${a}, ${b}`})`,
    };
  const sig =
    sa && sb
      ? `source ${sa}, target ${sb} (x86 CPUs default to signed char, ARM CPUs to unsigned char)`
      : "the default signedness of C char depends on the CPU and the PostgreSQL docs give no value for one of these";
  return {
    level: "warn",
    message:
      `source runs on ${a}, target on ${b}: ${sig}. Index code that orders data by char, such as ` +
      "pg_trgm GIN/GiST indexes, writes that order into the index files, so those files can be " +
      "wrong when read on the other CPU. That matters for physical copies (pg_basebackup, " +
      "physical replication, copied data directories, pg_upgrade --link on moved files), not for " +
      "pgmig: logical replication carries row values and the schema load builds every index on " +
      "the target, so there is nothing to change for this migration.",
  };
}

export async function checkArchitecture(source: Db, target: Db, s: Sink): Promise<void> {
  const [sv, tv] = await Promise.all([
    source.unsafe("SELECT version() AS v") as Promise<{ v: string }[]>,
    target.unsafe("SELECT version() AS v") as Promise<{ v: string }[]>,
  ]);
  const f = archFinding(String(sv[0]?.v ?? ""), String(tv[0]?.v ?? ""));
  if (f) s[f.level](f.message);
}

// ── entry point ───────────────────────────────────────────────────────────────────────────────

/** Run the four source-vs-target checks; one failed query is one warn, never an exception. */
export async function checkTargetParity(
  source: Db,
  target: Db,
  secrets: Pick<Secrets, "SOURCE_DB_URL" | "TARGET_DB_URL">,
  s: Sink,
  opts: { allSchemas?: boolean } = {},
): Promise<void> {
  log.step("doctor: source vs target (lock table, locale, C library, architecture)");
  // `bootstrap --all-schemas` dumps the managed schemas too, so the Supabase schema exclusion the
  // checks below apply is off then (work-pgmig#41).
  const supabaseSource = isSupabaseSource(secrets.SOURCE_DB_URL) && !opts.allSchemas;
  const tgt = classifyConn(secrets.TARGET_DB_URL);
  const guard = async (label: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      s.warn(`could not check ${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  await guard("target lock-table capacity", () =>
    checkLockCapacity(
      source,
      target,
      { supabaseSource, targetProvider: tgt.provider, targetRef: tgt.ref },
      s,
    ),
  );
  await guard("locale and collation parity", () =>
    checkLocaleParity(source, target, { supabaseSource }, s),
  );
  await guard("C library (glibc vs musl)", () => checkLibcParity(source, target, s));
  await guard("CPU architecture", () => checkArchitecture(source, target, s));
}
