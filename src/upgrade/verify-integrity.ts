import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Db, qi } from "../db.ts";
import { log } from "../log.ts";
import { checkAmcheck } from "./verify-integrity-amcheck.ts";
import {
  type CheckResult,
  capped,
  errMsg,
  type IntegrityOpts,
  type IntegrityReport,
  type IntegrityStatus,
  lit,
  plural,
  result,
  sqlState,
  USER_SCHEMA_SQL,
} from "./verify-integrity-core.ts";
import { checkServerLog } from "./verify-integrity-log.ts";

export { checkAmcheck } from "./verify-integrity-amcheck.ts";
export type {
  CheckResult,
  IntegrityOpts,
  IntegrityReport,
  IntegrityStatus,
} from "./verify-integrity-core.ts";
export {
  checkServerLog,
  LOG_SIGNATURES,
  type LogScan,
  scanServerLog,
} from "./verify-integrity-log.ts";

/**
 * `upgrade verify --integrity` - post-upgrade integrity gate, run read-only on
 * the upgraded cluster. The chunked-checksum reconcile in verify.ts proves the
 * rows that a SELECT returns are identical; it cannot see damage that only
 * shows up in other code paths. pg_upgrade has reported success on a target
 * with missing TOAST chunks, a zero-page index and a sequence behind its
 * table, and on another with tuples hinted committed that pg_xact calls
 * aborted (XX001 errors in VACUUM for weeks) while a plain amcheck run was
 * clean. Six checks, each OK / WARN / FAIL / NOT RUN:
 *
 *   amcheck          bt_index_check(heapallindexed) on every btree index of
 *                    user schemas; verify_heapam (+TOAST) on user tables with
 *                    --heap. Never CREATEs the extension unless asked to.
 *   sequences        every column-owned sequence is at or ahead of max(column)
 *   invalid-indexes  pg_index.indisvalid / indisready = false
 *   collation        recorded collation versions vs the installed ones
 *   server-log       SQLSTATE XX000/XX001/XX002 and the four messages below
 *   freeze           age(datfrozenxid) per database, recorded so a re-run 24 h
 *                    later can show it moving
 *
 * Only FAIL makes verify exit nonzero. NOT RUN means the check could not run
 * with these credentials (or the server does not offer the data) and says what
 * the operator must run instead. A check that throws is a FAIL: a gate that
 * could not evaluate must not read as a pass.
 */

// ---------------------------------------------------------------------------
// 2. sequences
// ---------------------------------------------------------------------------

/**
 * Sequences a column owns: serial / `ALTER SEQUENCE ... OWNED BY` use a
 * pg_depend entry of deptype 'a' (DEPENDENCY_AUTO), identity columns one of
 * deptype 'i' (DEPENDENCY_INTERNAL); both point from the sequence to
 * (table, column). pg_sequences.last_value is documented as NULL when the
 * sequence was never read, or when the role lacks USAGE/SELECT on it.
 */
const OWNED_SEQUENCES_SQL = `
SELECT sq.schemaname AS seq_schema, sq.sequencename AS seq_name,
       tn.nspname AS tbl_schema, t.relname AS tbl_name, a.attname AS col,
       sq.last_value::text AS last_value, sq.start_value::text AS start_value,
       sq.increment_by::text AS increment_by,
       (has_sequence_privilege(s.oid, 'USAGE') OR has_sequence_privilege(s.oid, 'SELECT')) AS readable
FROM pg_depend d
JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
JOIN pg_namespace n ON n.oid = s.relnamespace
JOIN pg_sequences sq ON sq.schemaname = n.nspname AND sq.sequencename = s.relname
JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
JOIN pg_namespace tn ON tn.oid = t.relnamespace
JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid AND NOT a.attisdropped
WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
  AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i')
  AND a.atttypid IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype)
  AND ${USER_SCHEMA_SQL}
ORDER BY 1, 2`;

export interface SequenceState {
  lastValue: string | null;
  maxValue: string | null;
  increment: string;
  start: string;
  readable: boolean;
}

/**
 * Pure. "behind" = the next nextval() can return a value already in the
 * column (duplicate-key errors after cutover). Compared as bigint: sequences
 * go to 2^63 and a JS number loses exactness past 2^53.
 */
export function sequenceBehind(s: SequenceState): "ok" | "behind" | "unreadable" | "skipped" {
  if (BigInt(s.increment) < 0n) return "skipped";
  if (s.maxValue === null) return "ok";
  const max = BigInt(s.maxValue);
  if (s.lastValue === null) {
    if (!s.readable) return "unreadable";
    // never called: the next value is the start value
    return max >= BigInt(s.start) ? "behind" : "ok";
  }
  return BigInt(s.lastValue) >= max ? "ok" : "behind";
}

interface SeqRow {
  seq_schema: string;
  seq_name: string;
  tbl_schema: string;
  tbl_name: string;
  col: string;
  last_value: string | null;
  start_value: string;
  increment_by: string;
  readable: boolean;
}

export async function checkSequences(db: Db): Promise<CheckResult> {
  const rows = await db.unsafe<SeqRow[]>(OWNED_SEQUENCES_SQL);
  const behind: string[] = [];
  const unreadable: string[] = [];
  let skipped = 0;
  for (const r of rows) {
    const seq = `${r.seq_schema}.${r.seq_name}`;
    const col = `${r.tbl_schema}.${r.tbl_name}.${r.col}`;
    let maxValue: string | null;
    try {
      const [m] = await db.unsafe<{ m: string | null }[]>(
        `SELECT max(${qi(r.col)})::text AS m FROM ${qi(r.tbl_schema)}.${qi(r.tbl_name)}`,
      );
      maxValue = m?.m ?? null;
    } catch (e) {
      if (sqlState(e) !== "42501") throw e;
      unreadable.push(`${seq}: cannot read ${r.tbl_schema}.${r.tbl_name} (${errMsg(e)})`);
      continue;
    }
    const verdict = sequenceBehind({
      lastValue: r.last_value,
      maxValue,
      increment: r.increment_by,
      start: r.start_value,
      readable: r.readable,
    });
    if (verdict === "skipped") skipped++;
    else if (verdict === "unreadable") {
      unreadable.push(
        `${seq}: last_value is hidden from this role (needs USAGE or SELECT on the sequence)`,
      );
    } else if (verdict === "behind") {
      const fix = `SELECT setval(${lit(`${qi(r.seq_schema)}.${qi(r.seq_name)}`)}, (SELECT max(${qi(r.col)}) FROM ${qi(r.tbl_schema)}.${qi(r.tbl_name)}));`;
      behind.push(
        `${seq} (last_value ${r.last_value ?? "never called"}) is behind ${col} (max ${maxValue}): ` +
          `nextval() will hand out values already in the table.  Fix: ${fix}`,
      );
    }
  }
  const n = plural(rows.length, "owned sequence");
  if (behind.length > 0) {
    return result(
      "sequences",
      "FAIL",
      `${behind.length} of ${n} behind their column (duplicate-key failures after cutover)`,
      capped([...behind, ...unreadable]),
    );
  }
  const notes = [
    ...unreadable,
    ...(skipped > 0 ? [`${plural(skipped, "descending sequence")} not compared`] : []),
  ];
  if (unreadable.length > 0) {
    return result(
      "sequences",
      "WARN",
      `${n}; ${unreadable.length} could not be compared`,
      capped(notes),
    );
  }
  return result("sequences", "OK", `${n}, each at or ahead of max(column)`, notes);
}

// ---------------------------------------------------------------------------
// 3. invalid indexes
// ---------------------------------------------------------------------------

const INVALID_INDEXES_SQL = `
SELECT n.nspname AS schema, c.relname AS index_name, t.relname AS table_name,
       i.indisvalid, i.indisready
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (NOT i.indisvalid OR NOT i.indisready) AND ${USER_SCHEMA_SQL}
ORDER BY 1, 2`;

export async function checkInvalidIndexes(db: Db): Promise<CheckResult> {
  const rows =
    await db.unsafe<
      {
        schema: string;
        index_name: string;
        table_name: string;
        indisvalid: boolean;
        indisready: boolean;
      }[]
    >(INVALID_INDEXES_SQL);
  if (rows.length === 0) {
    return result(
      "invalid-indexes",
      "OK",
      "no index with indisvalid = false or indisready = false",
    );
  }
  return result(
    "invalid-indexes",
    "FAIL",
    `${plural(rows.length, "invalid index", "invalid indexes")}`,
    capped([
      ...rows.map(
        (r) =>
          `${r.schema}.${r.index_name} on ${r.table_name}: indisvalid=${r.indisvalid} indisready=${r.indisready}`,
      ),
      "an invalid index is not used by the planner and an invalid UNIQUE index does not enforce uniqueness; " +
        "REINDEX INDEX CONCURRENTLY <name> or DROP it and re-create it. " +
        "If the pre-upgrade copy has the same index invalid, it predates the upgrade.",
    ]),
  );
}

// ---------------------------------------------------------------------------
// 4. collation versions
// ---------------------------------------------------------------------------

/**
 * Docs (functions-admin, "Collation Management Functions"; sql-altercollation):
 * pg_collation_actual_version(oid) / pg_database_collation_actual_version(oid)
 * return the version installed in the OS; if it differs from
 * pg_collation.collversion / pg_database.datcollversion "objects depending on
 * the collation might need to be rebuilt". The ALTER COLLATION page names
 * pg_upgrade to binaries linked with a newer ICU as one cause.
 * pg_database.datcollversion exists from PG15.
 */
export async function checkCollation(db: Db): Promise<CheckResult> {
  const [ver] = await db.unsafe<{ v: number | string }[]>(
    "SELECT current_setting('server_version_num')::int AS v",
  );
  const v = Number(ver?.v ?? 0);
  const problems: string[] = [];
  const notes: string[] = [];
  if (v >= 150000) {
    const dbs = await db.unsafe<{ datname: string; recorded: string; actual: string }[]>(
      `SELECT datname, datcollversion AS recorded, pg_database_collation_actual_version(oid) AS actual
       FROM pg_database
       WHERE datallowconn AND datcollversion IS NOT NULL
         AND datcollversion <> pg_database_collation_actual_version(oid)
       ORDER BY 1`,
    );
    for (const d of dbs) {
      problems.push(
        `database ${d.datname}: recorded collation version ${d.recorded}, installed ${d.actual}  ` +
          `(after REINDEX of indexes on its collatable columns: ALTER DATABASE ${qi(d.datname)} REFRESH COLLATION VERSION)`,
      );
    }
  } else {
    notes.push(
      v > 0
        ? "PG 15 added pg_database.datcollversion; this server is older, so only per-collation versions were compared"
        : "server version unknown, only per-collation versions were compared",
    );
  }
  const colls = await db.unsafe<
    { schema: string; name: string; recorded: string; actual: string }[]
  >(
    `SELECT n.nspname AS schema, c.collname AS name, c.collversion AS recorded,
            pg_collation_actual_version(c.oid) AS actual
     FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
     WHERE c.collversion IS NOT NULL AND c.collversion <> pg_collation_actual_version(c.oid)
     ORDER BY 1, 2`,
  );
  for (const c of colls) {
    problems.push(
      `collation ${c.schema}.${c.name}: recorded ${c.recorded}, installed ${c.actual}  ` +
        `(after REINDEX: ALTER COLLATION ${qi(c.schema)}.${qi(c.name)} REFRESH VERSION)`,
    );
  }
  if (problems.length === 0) {
    return result("collation", "OK", "recorded collation versions match the installed ones", notes);
  }
  return result(
    "collation",
    "WARN",
    `${plural(problems.length, "collation version mismatch", "collation version mismatches")}`,
    [
      ...problems,
      "indexes on text columns that use a collation whose ordering changed can return wrong results or break unique " +
        "constraints until REINDEXed; the amcheck check above finds the ones already inconsistent",
      ...notes,
    ],
  );
}

// ---------------------------------------------------------------------------
// 6. freeze progress
// ---------------------------------------------------------------------------

/** A re-run must be at least this long after the reference snapshot to be judged. */
export const FREEZE_JUDGE_AFTER_MS = 24 * 3600_000;
const FREEZE_FILE = "freeze-progress.json";
const FREEZE_KEEP = 50;
const XID_SPACE = 2n ** 32n;

export interface FreezeDb {
  datname: string;
  frozenXid: string;
  xidAge: string;
}
export interface FreezeSnapshot {
  at: string;
  /** pg_control_system().system_identifier, when readable: tells clusters apart. */
  fingerprint: string | null;
  databases: FreezeDb[];
}
export interface FreezeVerdict {
  datname: string;
  state: "advanced" | "stuck" | "not-due" | "new";
  advancedBy?: number;
}

/**
 * Pure. datfrozenxid moves forward when VACUUM freezes the database's oldest
 * table; it is a 32-bit xid, so the step is taken modulo 2^32. Not moving is
 * only a problem once age(datfrozenxid) is past autovacuum_freeze_max_age:
 * before that autovacuum has no reason to freeze, after it anti-wraparound
 * vacuums are forced and should have advanced it within a day.
 */
export function judgeFreeze(i: {
  reference: FreezeSnapshot;
  current: FreezeSnapshot;
  freezeMaxAge: number;
}): FreezeVerdict[] {
  return i.current.databases.map((cur) => {
    const ref = i.reference.databases.find((d) => d.datname === cur.datname);
    if (!ref) return { datname: cur.datname, state: "new" };
    const step =
      (((BigInt(cur.frozenXid) - BigInt(ref.frozenXid)) % XID_SPACE) + XID_SPACE) % XID_SPACE;
    if (step >= XID_SPACE / 2n) return { datname: cur.datname, state: "new" };
    if (step > 0n) return { datname: cur.datname, state: "advanced", advancedBy: Number(step) };
    return {
      datname: cur.datname,
      state: Number(cur.xidAge) > i.freezeMaxAge ? "stuck" : "not-due",
    };
  });
}

function readFreezeStore(path: string): FreezeSnapshot[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { snapshots?: FreezeSnapshot[] };
    return Array.isArray(parsed.snapshots) ? parsed.snapshots : [];
  } catch {
    return [];
  }
}

export async function checkFreezeProgress(
  db: Db,
  o: { outDir?: string; now?: () => Date } = {},
): Promise<CheckResult> {
  const now = (o.now ?? (() => new Date()))();
  const outDir = o.outDir ?? "ledger";
  const [s] = await db.unsafe<{ setting: string }[]>(
    "SELECT setting FROM pg_settings WHERE name = 'autovacuum_freeze_max_age'",
  );
  const freezeMaxAge = Number(s?.setting ?? 200_000_000);
  let fingerprint: string | null = null;
  try {
    const [c] = await db.unsafe<{ system_identifier: string }[]>(
      "SELECT system_identifier::text AS system_identifier FROM pg_control_system()",
    );
    fingerprint = c?.system_identifier ?? null;
  } catch {
    // pg_control_system() is restricted by default; without it clusters are told apart by the file only
  }
  const rows = await db.unsafe<{ datname: string; frozen_xid: string; xid_age: string }[]>(
    `SELECT datname, datfrozenxid::text AS frozen_xid, age(datfrozenxid)::text AS xid_age
     FROM pg_database WHERE datallowconn ORDER BY datname`,
  );
  const current: FreezeSnapshot = {
    at: now.toISOString(),
    fingerprint,
    databases: rows.map((r) => ({
      datname: r.datname,
      frozenXid: r.frozen_xid,
      xidAge: r.xid_age,
    })),
  };

  const path = join(outDir, FREEZE_FILE);
  const earlier = readFreezeStore(path).filter((p) => p.fingerprint === fingerprint);
  const reference = earlier
    .filter((p) => now.getTime() - Date.parse(p.at) >= FREEZE_JUDGE_AFTER_MS)
    .at(-1);

  const details: string[] = current.databases.map(
    (d) =>
      `${d.datname}: age(datfrozenxid) ${Number(d.xidAge).toLocaleString("en-US")}, datfrozenxid ${d.frozenXid}`,
  );
  let status: IntegrityStatus = "OK";
  let summary: string;
  if (reference) {
    const hoursAgo = ((now.getTime() - Date.parse(reference.at)) / 3600_000).toFixed(1);
    const verdicts = judgeFreeze({ reference, current, freezeMaxAge });
    const stuck = verdicts.filter((v) => v.state === "stuck");
    for (const v of verdicts) {
      details.push(
        v.state === "advanced"
          ? `${v.datname}: datfrozenxid advanced by ${v.advancedBy?.toLocaleString("en-US")} since ${reference.at} (${hoursAgo} h ago)`
          : v.state === "stuck"
            ? `${v.datname}: datfrozenxid has not advanced since ${reference.at} (${hoursAgo} h ago) although its age is past autovacuum_freeze_max_age (${freezeMaxAge.toLocaleString("en-US")}): anti-wraparound vacuum is not completing; look for old xmin holders (long transactions, prepared transactions, replication slots, hot_standby_feedback) and vacuum errors in the server log`
            : v.state === "not-due"
              ? `${v.datname}: datfrozenxid unchanged since ${reference.at}; age is below autovacuum_freeze_max_age, so no freeze is due yet`
              : `${v.datname}: no earlier reading to compare`,
      );
    }
    if (stuck.length > 0) {
      status = "FAIL";
      summary = `datfrozenxid not advancing in ${stuck.map((v) => v.datname).join(", ")} (compared with the snapshot from ${hoursAgo} h ago)`;
    } else {
      summary = `freeze progress compared with the snapshot from ${hoursAgo} h ago`;
    }
  } else {
    const oldest = earlier[0];
    summary = oldest
      ? `snapshot recorded; the earliest comparable one is ${((now.getTime() - Date.parse(oldest.at)) / 3600_000).toFixed(1)} h old, re-run after 24 h to judge progress`
      : "baseline snapshot recorded; re-run after 24 h to confirm datfrozenxid is moving";
  }
  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ version: 1, snapshots: [...earlier, current].slice(-FREEZE_KEEP) }, null, 2)}\n`,
    );
    details.push(`recorded in ${path}`);
  } catch (e) {
    if (status === "OK") status = "WARN";
    details.push(`could not record the snapshot in ${path}: ${errMsg(e)}`);
  }
  return result("freeze", status, summary, details);
}

// ---------------------------------------------------------------------------
// gate
// ---------------------------------------------------------------------------

/** Pure: counts per status; only FAIL fails the gate. */
export function summarizeIntegrity(results: CheckResult[]): {
  counts: Record<IntegrityStatus, number>;
  failed: boolean;
} {
  const counts: Record<IntegrityStatus, number> = { OK: 0, WARN: 0, "NOT RUN": 0, FAIL: 0 };
  for (const r of results) counts[r.status]++;
  return { counts, failed: counts.FAIL > 0 };
}

async function guarded(id: string, fn: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await fn();
  } catch (e) {
    return result(id, "FAIL", `check could not be evaluated: ${errMsg(e)}`, [
      "a gate that cannot run must not read as a pass; fix the cause and re-run",
    ]);
  }
}

/** Run the six checks in order against the upgraded cluster; prints nothing itself. */
export async function runIntegrityChecks(db: Db, o: IntegrityOpts = {}): Promise<IntegrityReport> {
  const now = o.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const steps: [string, () => Promise<CheckResult>][] = [
    [
      "amcheck",
      () =>
        checkAmcheck(db, {
          heap: o.heap,
          installAmcheck: o.installAmcheck,
          includeManaged: o.includeManaged,
          budgetMs: o.amcheckBudgetMs,
          clock: o.clock,
        }),
    ],
    ["sequences", () => checkSequences(db)],
    ["invalid-indexes", () => checkInvalidIndexes(db)],
    ["collation", () => checkCollation(db)],
    ["server-log", () => checkServerLog(db, { since: o.since })],
    ["freeze", () => checkFreezeProgress(db, { outDir: o.outDir, now })],
  ];
  const results: CheckResult[] = [];
  for (const [id, fn] of steps) {
    const r = await guarded(id, fn);
    results.push(r);
    o.onResult?.(r);
  }
  return { startedAt, results, ...summarizeIntegrity(results) };
}

const STATUS_WIDTH = 9;
const PRINT_DETAIL_LINES = 25;

function printResult(r: CheckResult): void {
  const line = `${r.status.padEnd(STATUS_WIDTH)}${r.id}: ${r.summary}`;
  (r.status === "OK" ? log.ok : r.status === "FAIL" ? log.err : log.warn)(line);
  for (const d of r.details.slice(0, PRINT_DETAIL_LINES)) log.detail(d);
  if (r.details.length > PRINT_DETAIL_LINES) {
    log.detail(`... ${r.details.length - PRINT_DETAIL_LINES} more lines in the integrity report`);
  }
}

/**
 * What `upgrade verify --integrity` calls: runs the checks, prints one
 * OK/WARN/FAIL/NOT RUN line per check as it finishes, writes the full report
 * to <outDir>/integrity-<epoch>.json and returns it. The caller fails verify
 * when `failed`.
 */
export async function runIntegrityGate(db: Db, o: IntegrityOpts = {}): Promise<IntegrityReport> {
  const report = await runIntegrityChecks(db, { ...o, onResult: printResult });
  const c = report.counts;
  log.detail(`integrity: ${c.OK} OK, ${c.WARN} WARN, ${c["NOT RUN"]} NOT RUN, ${c.FAIL} FAIL`);
  const notRun = report.results.filter((r) => r.status === "NOT RUN").map((r) => r.id);
  if (notRun.length > 0) {
    log.warn(
      `integrity gate is incomplete: ${notRun.join(", ")} did not run (instructions above); a pass does not cover them`,
    );
  }
  const outDir = o.outDir ?? "ledger";
  const path = join(outDir, `integrity-${Date.parse(report.startedAt)}.json`);
  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
    log.detail(
      `integrity report: ${path} (inside a docker run --rm container it is gone on exit unless --out-dir is a mounted volume)`,
    );
  } catch (e) {
    log.warn(`could not write the integrity report to ${path}: ${errMsg(e)}`);
  }
  return report;
}
