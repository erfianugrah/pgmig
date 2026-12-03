import type { Db } from "../db.ts";
import { type CheckResult, capped, plural, result, sqlState } from "./verify-integrity-core.ts";

// ---------------------------------------------------------------------------
// 5. server log
// ---------------------------------------------------------------------------

/**
 * What a damaged upgrade writes to the server log. Every text below was read
 * in the REL_17_STABLE sources (github.com/postgres/postgres); the
 * missing-chunk text is also in REL_14 and REL_16:
 *   could not access status of transaction %u   slru.c SlruReportIOError (a clog/SLRU read failed;
 *                                               most branches use errcode_for_file_access, one has
 *                                               no errcode and so logs as XX000)
 *   uncommitted xmin %u needs to be frozen      heapam.c heap_pre_freeze_checks, XX001; the check
 *                                               "deliberately avoids relying on tuple hint bits",
 *                                               so a tuple hinted committed that pg_xact says
 *                                               aborted fails VACUUM here, not in amcheck
 *   missing chunk number %d for toast value ... heaptoast.c heap_fetch_toast_slice, XX001
 *   unexpected chunk number %d (expected %d) ...  same function; what a chunk missing from the
 *                                               MIDDLE of a value reads as (seen on a lab run)
 *   invalid page in block %u of relation %s     bufmgr.c, XX001
 *   index "%s" contains unexpected zero page /  nbtpage.c _bt_checkpage, ERRCODE_INDEX_CORRUPTED
 *   contains corrupted page at block %u         (XX002)
 * SQLSTATE classes: XX000 internal_error, XX001 data_corrupted, XX002
 * index_corrupted (errcodes appendix). A SQLSTATE only shows in the log with
 * %e in log_line_prefix, or in csvlog / jsonlog; the texts work without it.
 */
export const LOG_SIGNATURES = [
  {
    id: "xact-status",
    re: /could not access status of transaction/,
    text: "could not access status of transaction",
  },
  { id: "uncommitted-xmin", re: /uncommitted xmin/, text: "uncommitted xmin" },
  { id: "missing-chunk", re: /missing chunk number/, text: "missing chunk number" },
  { id: "unexpected-chunk", re: /unexpected chunk number/, text: "unexpected chunk number" },
  { id: "invalid-page", re: /invalid page in block/, text: "invalid page in block" },
  {
    id: "index-zero-page",
    re: /contains unexpected zero page/,
    text: "contains unexpected zero page",
  },
  {
    id: "index-corrupted-page",
    re: /contains corrupted page at block/,
    text: "contains corrupted page at block",
  },
] as const;

const LOG_GREP = `XX00[012]|${LOG_SIGNATURES.map((s) => s.text).join("|")}`;
const SQLSTATE_RE = /\b(XX000|XX001|XX002)\b/g;
const ENTRY_TAIL_RE = /\b(STATEMENT|DETAIL|HINT|CONTEXT|QUERY|LOCATION):/;
const TS_RE = /\b(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/;

export interface LogScan {
  lines: number;
  signatures: Record<string, number>;
  sqlstates: { XX000: number; XX001: number; XX002: number };
  examples: string[];
}

const emptyScan = (): LogScan => ({
  lines: 0,
  signatures: Object.fromEntries(LOG_SIGNATURES.map((s) => [s.id, 0])),
  sqlstates: { XX000: 0, XX001: 0, XX002: 0 },
  examples: [],
});

/** Pure: count signatures in log text, optionally only from `since` on. */
export function scanServerLog(text: string, o: { since?: string } = {}): LogScan {
  let since: string | null = null;
  if (o.since) {
    const m = TS_RE.exec(o.since);
    if (!m) throw new Error(`--log-since "${o.since}" must look like YYYY-MM-DD HH:MM:SS`);
    since = `${m[1]} ${m[2]}`;
  }
  const scan = emptyScan();
  let keep = true;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const ts = TS_RE.exec(line.slice(0, 80));
    // a line with no timestamp continues the previous entry
    if (ts && since) keep = `${ts[1]} ${ts[2]}` >= since;
    if (!keep) continue;
    scan.lines++;
    // With %e in log_line_prefix every line of one entry carries the SQLSTATE
    // (ERROR, DETAIL, HINT, STATEMENT ...): count the message line only, and
    // never show a STATEMENT line (it holds query text).
    if (ENTRY_TAIL_RE.test(line)) continue;
    let hit = false;
    for (const s of LOG_SIGNATURES) {
      if (s.re.test(line)) {
        scan.signatures[s.id] = (scan.signatures[s.id] ?? 0) + 1;
        hit = true;
      }
    }
    for (const m of line.matchAll(SQLSTATE_RE)) {
      scan.sqlstates[m[1] as keyof LogScan["sqlstates"]]++;
      hit = true;
    }
    if (hit && scan.examples.length < 20) scan.examples.push(line.slice(0, 240));
  }
  return scan;
}

function mergeScans(a: LogScan, b: LogScan): LogScan {
  const sig = { ...a.signatures };
  for (const [k, n] of Object.entries(b.signatures)) sig[k] = (sig[k] ?? 0) + n;
  return {
    lines: a.lines + b.lines,
    signatures: sig,
    sqlstates: {
      XX000: a.sqlstates.XX000 + b.sqlstates.XX000,
      XX001: a.sqlstates.XX001 + b.sqlstates.XX001,
      XX002: a.sqlstates.XX002 + b.sqlstates.XX002,
    },
    examples: [...a.examples, ...b.examples].slice(0, 20),
  };
}

const LOG_MAX_FILES = 10;
const LOG_WINDOW_BYTES = 32 * 1024 * 1024;
const LOG_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const logNotRun = (reason: string, why: string[]): CheckResult =>
  result("server-log", "NOT RUN", reason, [
    ...why,
    "run this on the host (or log search) that holds the UPGRADED cluster's server log:",
    `  grep -E '${LOG_GREP}' <logfile>`,
    "any hit means heap, TOAST or index damage reached the new cluster; do not cut over until explained",
  ]);

export async function checkServerLog(db: Db, o: { since?: string } = {}): Promise<CheckResult> {
  let files: { name: string; size: string; modification: string }[];
  try {
    files = await db.unsafe(
      "SELECT name, size::text AS size, modification FROM pg_ls_logdir() ORDER BY modification DESC, name DESC",
    );
  } catch (e) {
    const code = sqlState(e);
    if (code === "42501") {
      return logNotRun("this role may not list the server log directory", [
        "pg_ls_logdir() needs a superuser or pg_monitor, and pg_read_binary_file() a superuser or an explicit GRANT EXECUTE (docs: functions-admin)",
      ]);
    }
    if (code === "58P01") {
      return logNotRun("the server has no log directory to read over SQL", [
        "logging_collector is off, or the logs go to stderr/stdout/syslog or a platform log service",
      ]);
    }
    throw e;
  }
  const readable = files.filter((f) => !f.name.endsWith(".gz") && Number(f.size) > 0);
  if (readable.length === 0) {
    return logNotRun("no readable log file in the log directory", [
      `${plural(files.length, "file")} listed; compressed rotations (.gz) cannot be read over SQL, empty files are skipped`,
    ]);
  }
  const [{ dir } = { dir: "log" }] = await db.unsafe<{ dir: string }[]>(
    "SELECT current_setting('log_directory') AS dir",
  );
  const base = String(dir).replace(/\/+$/, "");
  let scan = emptyScan();
  let scanned = 0;
  let bytes = 0;
  let tailOnly = 0;
  const vanished: string[] = [];
  for (const f of readable.slice(0, LOG_MAX_FILES)) {
    if (bytes >= LOG_MAX_TOTAL_BYTES) break;
    const size = Number(f.size);
    const length = Math.min(size, LOG_WINDOW_BYTES);
    try {
      const [row] = await db.unsafe<{ b: Uint8Array | null }[]>(
        "SELECT pg_read_binary_file($1::text, $2::bigint, $3::bigint) AS b",
        [`${base}/${f.name}`, String(size - length), String(length)],
      );
      scan = mergeScans(
        scan,
        scanServerLog(Buffer.from(row?.b ?? new Uint8Array()).toString("utf8"), o),
      );
      scanned++;
      bytes += length;
      if (length < size) tailOnly++;
    } catch (e) {
      const code = sqlState(e);
      if (code === "42501") {
        return logNotRun("this role may list the log directory but not read the files", [
          "pg_read_binary_file() needs a superuser or: GRANT EXECUTE ON FUNCTION pg_read_binary_file(text, bigint, bigint) TO <role> (the pg_read_server_files role alone was not enough on 17.12)",
        ]);
      }
      if (code === "58P01") vanished.push(f.name);
      else throw e;
    }
  }
  if (scanned === 0) {
    return logNotRun("the listed log files could not be read", [
      `rotated away while reading: ${vanished.join(", ")}`,
    ]);
  }
  const { signatures, sqlstates } = scan;
  const sigLines = LOG_SIGNATURES.filter((s) => (signatures[s.id] ?? 0) > 0).map(
    (s) => `${signatures[s.id]} line(s) with "${s.text}"`,
  );
  const stateLine = (["XX000", "XX001", "XX002"] as const)
    .filter((c) => sqlstates[c] > 0)
    .map((c) => `${c} x${sqlstates[c]}`)
    .join(", ");
  const coverage =
    `${plural(scanned, "log file")}, ${(bytes / 1048576).toFixed(1)} MiB scanned` +
    (tailOnly > 0 ? ` (tail only for ${tailOnly})` : "") +
    (o.since ? `, from ${o.since}` : "");
  const notes = [
    ...(vanished.length > 0 ? [`rotated away while reading: ${vanished.join(", ")}`] : []),
    ...(readable.length > LOG_MAX_FILES
      ? [`only the newest ${LOG_MAX_FILES} files were read`]
      : []),
  ];
  const corrupt = sigLines.length > 0 || sqlstates.XX001 > 0 || sqlstates.XX002 > 0;
  if (corrupt || sqlstates.XX000 > 0) {
    return result(
      "server-log",
      corrupt ? "FAIL" : "WARN",
      `${corrupt ? "corruption signatures" : "internal errors (XX000) only"} in ${coverage}`,
      capped([
        ...sigLines,
        ...(stateLine ? [`SQLSTATE: ${stateLine}`] : []),
        ...scan.examples.slice(0, 5).map((l) => `  ${l}`),
        ...notes,
      ]),
    );
  }
  return result("server-log", "OK", `no corruption signature in ${coverage}`, notes);
}
