import { type Config, DEFAULT_MAX_RETAINED_WAL_MB } from "../config.ts";
import type { Db } from "../db.ts";
import { log } from "../log.ts";

/**
 * Does the WAL watchdog fire before Postgres drops the slot? (work-pgmig#36, #38, #39)
 *
 * `max_slot_wal_keep_size` caps how much WAL a replication slot may pin. Past the cap, at the next
 * checkpoint, Postgres removes WAL the subscriber has not read and marks the slot
 * `wal_status = 'lost'`; a lost slot cannot resume and the migration restarts from a new copy.
 * The watchdog (`watchdog.maxRetainedWalMb`) aborts `watch` early enough to save the source disk
 * - but only if its limit sits BELOW the cap. Default is -1 (unlimited) in Postgres; Supabase's
 * platform sets 512 MB (docs: https://supabase.com/docs/guides/platform/database-size), under
 * pgmig's 2048 MB fallback limit, so a limit the user did not set is derived from the live cap
 * (`resolveWatchdogLimit`) and an explicit one is only warned about. `doctor` and `watch` read
 * the live value rather than assume.
 *
 * PG18 added `idle_replication_slot_timeout`, a second way to lose the slot: an inactive slot is
 * invalidated at a checkpoint once idle that long, whatever it retains. Read here, warned about in
 * `doctor`, printed once by `watch`.
 *
 * Everything here is read-only. The pure parts are exported for tests.
 */

const MIB = 1_048_576;

/** The source's slot-retention cap. `absent` = the parameter does not exist (PG < 13). */
export type SlotCap = { kind: "unlimited" } | { kind: "limited"; mb: number } | { kind: "absent" };

/** Pure: one `pg_settings` row (setting, unit) of `max_slot_wal_keep_size` to a cap. The GUC is
 *  in MB with -1 meaning unlimited; any other unit or a non-number throws rather than guess. */
export function parseSlotCap(row: { setting: string; unit: string | null } | undefined): SlotCap {
  if (!row) return { kind: "absent" };
  if (row.unit !== "MB") throw new Error(`unexpected pg_settings unit ${JSON.stringify(row.unit)}`);
  const n = Number(row.setting);
  if (!Number.isInteger(n)) throw new Error(`unexpected pg_settings setting ${row.setting}`);
  return n < 0 ? { kind: "unlimited" } : { kind: "limited", mb: n };
}

export interface WalSample {
  /** Bytes of WAL written since the start of the WAL (pg_wal_lsn_diff against 0/0). */
  bytes: number;
  /** Server clock, seconds. */
  atSec: number;
}

/** Pure: WAL bytes per second between two samples; null when no time passed or the LSN went back. */
export function walRateBytesPerSec(a: WalSample, b: WalSample): number | null {
  const dt = b.atSec - a.atSec;
  const db = b.bytes - a.bytes;
  return dt > 0 && db >= 0 ? db / dt : null;
}

export interface WalRate {
  bps: number;
  /** Where the rate came from, for the message ("3s sample", "average over 4d 2h ..."). */
  basis: string;
}

/** Pure: duration as `<1s`, `45s`, `2m 40s`, `3h 12m`, `1d 2h`, or `>30d`. */
export function formatDuration(sec: number): string {
  if (sec < 1) return "<1s";
  if (sec > 30 * 86_400) return ">30d";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

function formatRate(bps: number): string {
  return bps >= MIB ? `${(bps / MIB).toFixed(1)} MB/s` : `${Math.round(bps / 1024)} kB/s`;
}

/**
 * Pure: one rate from a short LSN sample and the average since pg_stat_wal was last reset. The
 * higher wins: a sample can land in a quiet moment and the average dilutes bursts, and the
 * estimate is a worst case for a stalled subscriber.
 */
export function pickWalRate(
  sample: { bps: number; seconds: number } | null,
  average: { bps: number; seconds: number } | null,
): WalRate | null {
  const s = sample && { bps: sample.bps, basis: `${Math.round(sample.seconds)}s sample` };
  const a = average && {
    bps: average.bps,
    basis: `average over ${formatDuration(average.seconds)} since the stats reset`,
  };
  if (s && a) return a.bps > s.bps ? a : s;
  return s ?? a;
}

/** Pure: seconds for a stalled subscriber's slot to grow from `retainedBytes` to `limitMb` at
 *  `rateBps`; 0 when already there, null when there is no rate to extrapolate. */
export function secondsUntil(
  limitMb: number,
  retainedBytes: number,
  rateBps: number | null,
): number | null {
  if (rateBps === null || rateBps <= 0) return null;
  const remaining = limitMb * MIB - retainedBytes;
  return remaining <= 0 ? 0 : remaining / rateBps;
}

/** The share of the cap a derived or suggested watchdog limit takes. */
const WATCHDOG_CAP_FRACTION = 0.75;

/** Pure: a watchdog limit that leaves a quarter of the cap as headroom for the poll interval
 *  and for Postgres enforcing the cap at checkpoint time (a judgment call, not a measurement). */
export function suggestWatchdogMb(capMb: number): number {
  return Math.max(1, Math.floor(capMb * WATCHDOG_CAP_FRACTION));
}

/** Where the watchdog limit came from: the user's `watchdog.maxRetainedWalMb` (`config`), a
 *  share of the source's live cap (`derived`), or the fallback constant (`default`). */
export type WatchdogSource = "config" | "derived" | "default";

export interface WatchdogLimit {
  mb: number;
  source: WatchdogSource;
}

/**
 * Pure: the watchdog limit in force (work-pgmig#38). An explicit `watchdog.maxRetainedWalMb`
 * always wins (the verdict warns when it sits at or above the cap). Unset, a finite cap gives 75%
 * of it (`suggestWatchdogMb`, the value doctor suggests), so the watchdog fires before Postgres
 * drops the slot on Supabase's 512 MB image. An unlimited cap (-1), a source without the
 * parameter (PG < 13) or an unreadable one (`null`) gives the 2048 MB fallback.
 */
export function resolveWatchdogLimit(
  configuredMb: number | undefined,
  cap: SlotCap | null,
): WatchdogLimit {
  if (configuredMb !== undefined) return { mb: configuredMb, source: "config" };
  if (cap?.kind === "limited") return { mb: suggestWatchdogMb(cap.mb), source: "derived" };
  return { mb: DEFAULT_MAX_RETAINED_WAL_MB, source: "default" };
}

/** Pure: how the limit came about, for the log lines. */
export function watchdogOrigin(source: WatchdogSource): string {
  switch (source) {
    case "config":
      return "set in watchdog.maxRetainedWalMb";
    case "derived":
      return `${WATCHDOG_CAP_FRACTION * 100}% of the cap, watchdog.maxRetainedWalMb not set`;
    case "default":
      return "default, watchdog.maxRetainedWalMb not set";
  }
}

/** Pure: `384MB, 75% of the cap, watchdog.maxRetainedWalMb not set`. */
export function describeWatchdogLimit(limit: WatchdogLimit): string {
  return `${limit.mb}MB, ${watchdogOrigin(limit.source)}`;
}

export interface RetentionInputs {
  cap: SlotCap;
  watchdogMb: number;
  /** Where `watchdogMb` came from; read as an explicit setting when omitted. */
  watchdogSource?: WatchdogSource;
  /** WAL our slot already retains (0 before `replicate`). */
  retainedBytes: number;
  rate: WalRate | null;
}

export interface RetentionVerdict {
  level: "ok" | "warn";
  message: string;
  /** Second line: the stalled-subscriber estimate, when a rate is known. */
  detail?: string;
}

/** Pure: the cap against the watchdog limit, with the time-to-loss estimate. */
export function retentionVerdict(i: RetentionInputs): RetentionVerdict {
  const { cap, watchdogMb: w } = i;
  const limit: WatchdogLimit = { mb: w, source: i.watchdogSource ?? "config" };
  const toWatchdog = secondsUntil(w, i.retainedBytes, i.rate?.bps ?? null);
  const toCap =
    cap.kind === "limited" ? secondsUntil(cap.mb, i.retainedBytes, i.rate?.bps ?? null) : null;
  const eta = (sec: number | null, what: string) =>
    sec === null ? null : `${what} in ~${formatDuration(sec)}`;
  const etas = [eta(toCap, "loses the slot"), eta(toWatchdog, "reaches the watchdog limit")].filter(
    Boolean,
  );
  const estimate = !i.rate
    ? null
    : etas.length > 0
      ? `At ~${formatRate(i.rate.bps)} of WAL (${i.rate.basis}) a stalled subscriber ${etas.join(" and ")}`
      : `WAL generation reads ~${formatRate(i.rate.bps)} (${i.rate.basis}): no time-to-loss estimate`;

  if (cap.kind === "limited" && w >= cap.mb) {
    // Only a derived limit on a 0 or 1 MB cap can land here without the user setting a value.
    const subject =
      limit.source === "config" ? `watchdog.maxRetainedWalMb=${w}` : `the watchdog limit (${w}MB)`;
    return {
      level: "warn",
      message:
        `${subject} is at or above the source's max_slot_wal_keep_size=${cap.mb}MB: ` +
        "Postgres invalidates the slot (wal_status=lost) before the watchdog can abort, and a lost " +
        "slot cannot resume - the migration would restart from a new copy. " +
        (estimate && toCap !== null ? `${estimate}. ` : "") +
        `Fix: set watchdog.maxRetainedWalMb below ${cap.mb} (e.g. ${suggestWatchdogMb(cap.mb)}), or raise ` +
        "max_slot_wal_keep_size where the platform allows it (Supabase: `supabase postgres-config " +
        "update --remote=<ref> --experimental --config max_slot_wal_keep_size=<n>GB`, CLI only, no " +
        "restart; the extra WAL needs source disk headroom).",
    };
  }
  if (cap.kind === "limited") {
    return {
      level: "ok",
      message:
        `source max_slot_wal_keep_size=${cap.mb}MB, above the watchdog limit ` +
        `(${describeWatchdogLimit(limit)}): the watchdog fires first`,
      detail: estimate ?? undefined,
    };
  }
  const head =
    cap.kind === "unlimited"
      ? "source max_slot_wal_keep_size=-1 (unlimited)"
      : "source has no max_slot_wal_keep_size (PG < 13)";
  return {
    level: "ok",
    message:
      `${head}: retention cannot invalidate the slot, so the watchdog ` +
      `(${describeWatchdogLimit(limit)}) is the only guard for the source disk`,
    detail: estimate ?? undefined,
  };
}

/**
 * PG18's `idle_replication_slot_timeout` (work-pgmig#39). `absent` = the parameter does not exist
 * (PG < 18); `disabled` = 0, the default.
 */
export type IdleSlotTimeout =
  | { kind: "absent" }
  | { kind: "disabled" }
  | { kind: "timeout"; seconds: number };

/** Pure: one `pg_settings` row (setting, unit) of `idle_replication_slot_timeout` to a timeout.
 *  The GUC is in seconds (a value set as `5min` reads back as 300); any other unit, a
 *  non-number or a negative throws rather than guess. */
export function parseIdleSlotTimeout(
  row: { setting: string; unit: string | null } | undefined,
): IdleSlotTimeout {
  if (!row) return { kind: "absent" };
  if (row.unit !== "s") throw new Error(`unexpected pg_settings unit ${JSON.stringify(row.unit)}`);
  const n = Number(row.setting);
  if (!Number.isInteger(n) || n < 0)
    throw new Error(`unexpected pg_settings setting ${row.setting}`);
  return n === 0 ? { kind: "disabled" } : { kind: "timeout", seconds: n };
}

const PG18_REPLICATION_CONFIG_DOCS =
  "https://www.postgresql.org/docs/18/runtime-config-replication.html";

/** Pure: the verdict on the idle timeout, or null when the server has no such parameter. The
 *  wording follows the PG18 docs (read 2026-12-04): slots "inactive (not used by a replication
 *  connection) for longer than this duration" are invalidated, "during checkpoint", and the
 *  mechanism does not apply to slots that do not reserve WAL or to synced standby slots. */
export function idleTimeoutVerdict(
  t: IdleSlotTimeout,
): { level: "ok" | "warn"; message: string } | null {
  if (t.kind === "absent") return null;
  if (t.kind === "disabled") {
    return {
      level: "ok",
      message:
        "source idle_replication_slot_timeout=0 (PG18+, disabled): an inactive slot is not " +
        "invalidated for being idle",
    };
  }
  return {
    level: "warn",
    message:
      `source idle_replication_slot_timeout=${t.seconds}s (${formatDuration(t.seconds)}): Postgres ` +
      "18+ invalidates a replication slot that has stayed inactive (not used by a replication " +
      "connection) for longer than this, at the next checkpoint, independently of " +
      "max_slot_wal_keep_size and however little WAL it retains. An invalidated slot cannot " +
      "resume: a stopped or disabled subscription, or a pause between `replicate` and `watch`, " +
      "longer than this loses the slot and the migration restarts from a new copy. Fix: keep " +
      "the subscription running, or set idle_replication_slot_timeout = 0 (the default, " +
      `disabled) on the source where the platform allows it (${PG18_REPLICATION_CONFIG_DOCS}).`,
  };
}

// --- readers (read-only) ---

/** The source's current `max_slot_wal_keep_size`. */
export async function readSlotCap(db: Db): Promise<SlotCap> {
  const [row] = await db.unsafe(
    "SELECT setting, unit FROM pg_settings WHERE name = 'max_slot_wal_keep_size'",
  );
  return parseSlotCap(row as { setting: string; unit: string | null } | undefined);
}

/**
 * The source's `idle_replication_slot_timeout`. Read from `pg_settings`, which lists only the
 * parameters this server has, so PG13-17 return no row (`absent`) where `SHOW` or
 * `current_setting()` would raise "unrecognized configuration parameter".
 */
export async function readIdleSlotTimeout(db: Db): Promise<IdleSlotTimeout> {
  const [row] = await db.unsafe(
    "SELECT setting, unit FROM pg_settings WHERE name = 'idle_replication_slot_timeout'",
  );
  return parseIdleSlotTimeout(row as { setting: string; unit: string | null } | undefined);
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const LSN_SQL =
  "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::float8 AS bytes, " +
  "extract(epoch FROM clock_timestamp())::float8 AS t";

/**
 * WAL generation rate on the source: two `pg_current_wal_lsn()` samples `sampleMs` apart, plus the
 * average since `pg_stat_wal` was reset where that view exists (PG14+). Null when neither can be
 * read (a standby has no current WAL position). Never throws.
 */
export async function measureWalRate(
  db: Db,
  opts: { sampleMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<WalRate | null> {
  const sampleMs = opts.sampleMs ?? 3000;
  const sleep = opts.sleep ?? sleepMs;
  let sample: { bps: number; seconds: number } | null = null;
  try {
    const read = async (): Promise<WalSample> => {
      const [r] = await db.unsafe(LSN_SQL);
      return { bytes: Number(r?.bytes), atSec: Number(r?.t) };
    };
    const a = await read();
    await sleep(sampleMs);
    const b = await read();
    const bps = walRateBytesPerSec(a, b);
    if (bps !== null) sample = { bps, seconds: b.atSec - a.atSec };
  } catch {
    /* no readable WAL position (a standby): the average below may still exist */
  }
  let average: { bps: number; seconds: number } | null = null;
  try {
    const [r] = await db.unsafe(
      "SELECT wal_bytes::float8 AS bytes, extract(epoch FROM clock_timestamp() - stats_reset)::float8 AS secs FROM pg_stat_wal",
    );
    const bytes = Number(r?.bytes);
    const seconds = Number(r?.secs);
    if (Number.isFinite(bytes) && Number.isFinite(seconds) && seconds > 0)
      average = { bps: bytes / seconds, seconds };
  } catch {
    /* pg_stat_wal needs PG14+ */
  }
  return pickWalRate(sample, average);
}

/** WAL our slot retains now (0 when the slot does not exist yet). */
async function retainedBytes(db: Db, slot: string): Promise<number> {
  const [r] = await db.unsafe(
    "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::float8 AS retained_bytes " +
      "FROM pg_replication_slots WHERE slot_name = $1",
    [slot],
  );
  return Number(r?.retained_bytes ?? 0) || 0;
}

export interface RetentionSink {
  ok(msg: string): void;
  warn(msg: string): void;
}

type ProbeOpts = { sampleMs?: number; sleep?: (ms: number) => Promise<void> };

/**
 * Doctor check: the source's `max_slot_wal_keep_size` against the watchdog limit in force
 * (`watchdog.maxRetainedWalMb`, or 75% of the cap when unset), with the time a stalled subscriber
 * needs to hit each. Warns when the watchdog cannot fire first. An unreadable cap is one warning,
 * never a throw.
 */
async function checkSlotCap(
  source: Db,
  cfg: Config,
  sink: RetentionSink,
  opts: ProbeOpts,
): Promise<void> {
  const configured = cfg.watchdog.maxRetainedWalMb;
  let cap: SlotCap;
  try {
    cap = await readSlotCap(source);
  } catch (e) {
    const fallback = resolveWatchdogLimit(configured, null);
    sink.warn(
      `could not read the source's max_slot_wal_keep_size (${e instanceof Error ? e.message : String(e)}); ` +
        `if it is below the watchdog limit (${describeWatchdogLimit(fallback)}), Postgres drops ` +
        "the slot before the watchdog can abort",
    );
    return;
  }
  const limit = resolveWatchdogLimit(configured, cap);
  const retained = await retainedBytes(source, cfg.replication.slot).catch(() => 0);
  const rate = await measureWalRate(source, opts);
  const v = retentionVerdict({
    cap,
    watchdogMb: limit.mb,
    watchdogSource: limit.source,
    retainedBytes: retained,
    rate,
  });
  sink[v.level](v.message);
  if (v.detail) log.detail(v.detail);
}

/** Doctor check: PG18's `idle_replication_slot_timeout`. Silent on PG < 18; a failed read is a
 *  detail line (the cap check beside it already warns about an unreadable `pg_settings`). */
async function checkIdleSlotTimeout(source: Db, sink: RetentionSink): Promise<void> {
  try {
    const v = idleTimeoutVerdict(await readIdleSlotTimeout(source));
    if (v) sink[v.level](v.message);
  } catch (e) {
    log.detail(
      `could not read the source's idle_replication_slot_timeout: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Doctor: everything that can invalidate the replication slot before the watchdog acts. */
export async function checkSlotRetention(
  source: Db,
  cfg: Config,
  sink: RetentionSink,
  opts: ProbeOpts = {},
): Promise<void> {
  await checkSlotCap(source, cfg, sink, opts);
  await checkIdleSlotTimeout(source, sink);
}

/**
 * `watch` start-up: resolve the watchdog limit against the source's live cap, print where it
 * came from (and warn when it sits at or above the cap), print a nonzero PG18
 * `idle_replication_slot_timeout` once, and return the limit `watch` enforces. An unreadable cap
 * leaves the 2048 MB fallback and says why; this never throws.
 */
export async function announceSlotCap(
  db: Db,
  configuredMb: number | undefined,
  out: Pick<typeof log, "info" | "warn" | "detail"> = log,
): Promise<WatchdogLimit> {
  let cap: SlotCap | null = null;
  let readError: string | null = null;
  try {
    cap = await readSlotCap(db);
  } catch (e) {
    readError = e instanceof Error ? e.message : String(e);
  }
  const limit = resolveWatchdogLimit(configuredMb, cap);
  if (cap) {
    const v = retentionVerdict({
      cap,
      watchdogMb: limit.mb,
      watchdogSource: limit.source,
      retainedBytes: 0,
      rate: null,
    });
    out[v.level === "warn" ? "warn" : "info"](v.message);
  } else {
    out.info(
      `watchdog limit ${describeWatchdogLimit(limit)} (could not read the source's ` +
        `max_slot_wal_keep_size: ${readError})`,
    );
  }
  try {
    const t = await readIdleSlotTimeout(db);
    if (t.kind === "timeout") out.info(idleTimeoutVerdict(t)?.message ?? "");
  } catch (e) {
    out.detail(
      `could not read the source's idle_replication_slot_timeout: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return limit;
}
