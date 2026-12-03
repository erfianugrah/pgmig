import { SUPABASE_MANAGED_SCHEMAS } from "../steps/bootstrap.ts";

/** Shared types and helpers of the `upgrade verify --integrity` gate (see verify-integrity.ts). */

export type IntegrityStatus = "OK" | "WARN" | "FAIL" | "NOT RUN";

export interface CheckResult {
  id: string;
  status: IntegrityStatus;
  summary: string;
  details: string[];
}

export interface IntegrityOpts {
  /** amcheck: also run verify_heapam (with TOAST checks) on user tables. */
  heap?: boolean;
  /** amcheck: CREATE EXTENSION amcheck when it is missing, DROP it again after. */
  installAmcheck?: boolean;
  /** amcheck: also cover Supabase-managed schemas (auth/storage/...). */
  includeManaged?: boolean;
  /** Server log: only count lines at or after "YYYY-MM-DD HH:MM:SS" (server log timezone). */
  since?: string;
  /** amcheck: time budget per phase in ms, 0 = unbounded (default 15 min). */
  amcheckBudgetMs?: number;
  /** Where freeze-progress.json and the integrity report go (verify's --out-dir). */
  outDir?: string;
  now?: () => Date;
  /** Monotonic ms clock for the amcheck budget (tests inject one). */
  clock?: () => number;
  /** Called as each check finishes (the CLI prints from here). */
  onResult?: (r: CheckResult) => void;
}

export interface IntegrityReport {
  startedAt: string;
  results: CheckResult[];
  counts: Record<IntegrityStatus, number>;
  failed: boolean;
}

export const result = (
  id: string,
  status: IntegrityStatus,
  summary: string,
  details: string[] = [],
): CheckResult => ({ id, status, summary, details });

export const sqlState = (e: unknown): string =>
  e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : "";
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Schemas that are never the user's: pg_* is reserved by Postgres. */
export const USER_SCHEMA_SQL = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";
export const MANAGED = new Set(SUPABASE_MANAGED_SCHEMAS);
const MAX_DETAIL = 100;

export function capped(lines: string[]): string[] {
  return lines.length <= MAX_DETAIL
    ? lines
    : [...lines.slice(0, MAX_DETAIL), `... and ${lines.length - MAX_DETAIL} more not listed`];
}
