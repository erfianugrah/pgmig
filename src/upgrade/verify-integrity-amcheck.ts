import { type Db, qi } from "../db.ts";
import { log } from "../log.ts";
import {
  type CheckResult,
  capped,
  errMsg,
  type IntegrityOpts,
  type IntegrityStatus,
  MANAGED,
  plural,
  result,
  sqlState,
  USER_SCHEMA_SQL,
} from "./verify-integrity-core.ts";

// ---------------------------------------------------------------------------
// 1. amcheck
// ---------------------------------------------------------------------------

const DEFAULT_AMCHECK_BUDGET_MS = 15 * 60_000;
const PROGRESS_EVERY_MS = 15_000;

interface Rel {
  oid: string;
  schema: string;
  name: string;
  tbl?: string;
  bytes: string;
}

/**
 * btree indexes amcheck can check: valid + ready (the amcheck docs filter the
 * same way: the function may throw on an invalid index, which check 3 reports),
 * not temporary (another session's), relkind 'i' (a partitioned index 'I' has
 * no storage). Smallest first, so a time budget covers the most indexes.
 */
const BTREE_TARGETS_SQL = `
SELECT c.oid::int8::text AS oid, n.nspname AS schema, c.relname AS name, t.relname AS tbl,
       pg_relation_size(c.oid)::text AS bytes
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_am am ON am.oid = c.relam
WHERE am.amname = 'btree' AND c.relkind = 'i' AND c.relpersistence <> 't'
  AND i.indisvalid AND i.indisready AND ${USER_SCHEMA_SQL}
ORDER BY pg_relation_size(c.oid), c.oid`;

/** Heap-AM tables and materialized views (verify_heapam rejects other AMs). */
const HEAP_TARGETS_SQL = `
SELECT c.oid::int8::text AS oid, n.nspname AS schema, c.relname AS name,
       pg_relation_size(c.oid)::text AS bytes
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'm') AND c.relpersistence <> 't'
  AND c.relam = (SELECT oid FROM pg_am WHERE amname = 'heap') AND ${USER_SCHEMA_SQL}
ORDER BY pg_relation_size(c.oid), c.oid`;

const AMCHECK_INSTALL_HINT = [
  "install it as a superuser in this database, then re-run:  CREATE EXTENSION amcheck;",
  "or re-run with --install-amcheck (creates it for this run and drops it again; needs a superuser)",
  "amcheck is bundled with PostgreSQL contrib but is not a trusted extension, so a plain CREATE privilege is not enough",
];

interface PhaseOutcome {
  checked: number;
  skipped: number;
  inconclusive: number;
  failed: string[];
  /** Set when the role cannot run the amcheck function at all. */
  denied?: string;
}

async function amcheckPhase(
  label: string,
  targets: Rel[],
  run: (rel: Rel) => Promise<string[]>,
  o: { budgetMs: number; clock: () => number },
): Promise<PhaseOutcome> {
  const out: PhaseOutcome = { checked: 0, skipped: 0, inconclusive: 0, failed: [] };
  const start = o.clock();
  const deadline = o.budgetMs > 0 ? start + o.budgetMs : Number.POSITIVE_INFINITY;
  let lastProgress = start;
  for (const [i, rel] of targets.entries()) {
    const now = o.clock();
    if (now > deadline) {
      out.skipped = targets.length - i;
      break;
    }
    if (now - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = now;
      log.detail(
        `${label}: ${i}/${targets.length} done, ${Math.round((now - start) / 1000)}s elapsed`,
      );
    }
    try {
      const problems = await run(rel);
      out.checked++;
      if (problems.length > 0) out.failed.push(...problems);
    } catch (e) {
      const code = sqlState(e);
      if (code === "42501" || code === "42883") {
        out.denied = `${errMsg(e)} (SQLSTATE ${code})`;
        break;
      }
      if (code === "57014") {
        out.inconclusive++;
        continue;
      }
      if (!code || code.startsWith("08") || code.startsWith("57P")) throw e;
      // bt_index_check raises on corruption; the message names the invariant.
      out.checked++;
      out.failed.push(`${rel.schema}.${rel.name}: ${errMsg(e)} [SQLSTATE ${code}]`);
    }
  }
  return out;
}

/**
 * Signatures: amcheck docs (postgresql.org/docs/current/amcheck.html), Functions:
 *   bt_index_check(index regclass, heapallindexed boolean [, checkunique boolean])
 *   verify_heapam(relation regclass, on_error_stop boolean, check_toast boolean,
 *                 skip text, startblock bigint, endblock bigint,
 *                 OUT blkno, OUT offnum, OUT attnum, OUT msg) -- PG14+
 * Named-argument calls work on every version that has the function.
 */
export async function checkAmcheck(
  db: Db,
  o: Pick<IntegrityOpts, "heap" | "installAmcheck" | "includeManaged" | "clock"> & {
    budgetMs?: number;
  } = {},
): Promise<CheckResult> {
  const id = "amcheck";
  const probe = () =>
    db.unsafe<{ schema: string; version: string }[]>(
      `SELECT n.nspname AS schema, e.extversion AS version
       FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
       WHERE e.extname = 'amcheck'`,
    );
  let ext = (await probe())[0];
  let created = false;
  if (!ext) {
    if (!o.installAmcheck) {
      return result(
        id,
        "NOT RUN",
        "the amcheck extension is not installed in this database",
        AMCHECK_INSTALL_HINT,
      );
    }
    try {
      await db.unsafe("CREATE EXTENSION amcheck");
      created = true;
    } catch (e) {
      return result(
        id,
        "NOT RUN",
        `--install-amcheck: CREATE EXTENSION amcheck failed: ${errMsg(e)}`,
        [
          "CREATE EXTENSION amcheck needs a superuser (it is not a trusted extension); connect as one or install it by hand",
        ],
      );
    }
    ext = (await probe())[0];
    if (!ext)
      return result(id, "FAIL", "CREATE EXTENSION amcheck ran but the extension is not listed");
  }
  const schema = qi(ext.schema);
  const clock = o.clock ?? Date.now;
  const budgetMs = o.budgetMs ?? DEFAULT_AMCHECK_BUDGET_MS;
  const budgetNote =
    budgetMs <= 0
      ? "unbounded"
      : budgetMs >= 60_000
        ? `${Math.round(budgetMs / 60_000)} min`
        : `${Math.round(budgetMs / 1000)} s`;

  const body = async (): Promise<CheckResult> => {
    const inScope = <T extends Rel>(rows: T[]) =>
      o.includeManaged ? rows : rows.filter((r) => !MANAGED.has(r.schema));
    const parts: string[] = [];
    const details: string[] = [];
    let status: IntegrityStatus = "OK";
    const raise = (s: IntegrityStatus) => {
      const rank = { OK: 0, WARN: 1, "NOT RUN": 2, FAIL: 3 } as const;
      if (rank[s] > rank[status]) status = s;
    };

    const indexes = inScope(await db.unsafe<Rel[]>(BTREE_TARGETS_SQL));
    const scope = o.includeManaged ? "" : " in user schemas";
    log.detail(
      `amcheck: ${plural(indexes.length, "btree index", "btree indexes")}${scope}, smallest first, budget ${budgetNote}` +
        (o.heap ? "" : " (verify_heapam off, --heap to add it)"),
    );
    const idxOut = await amcheckPhase(
      "bt_index_check",
      indexes,
      async (rel) => {
        await db.unsafe(
          `SELECT ${schema}.bt_index_check(index => $1::oid::regclass, heapallindexed => true)`,
          [rel.oid],
        );
        return [];
      },
      { budgetMs, clock },
    );
    if (idxOut.denied) {
      return result(id, "NOT RUN", `bt_index_check could not run: ${idxOut.denied}`, [
        "run as a superuser, or GRANT EXECUTE on the amcheck functions to the verifying role",
      ]);
    }
    if (idxOut.failed.length > 0) {
      raise("FAIL");
      parts.push(
        `${idxOut.failed.length} of ${indexes.length} btree indexes FAILED bt_index_check (heapallindexed)`,
      );
      details.push(...idxOut.failed);
    } else {
      parts.push(
        `${plural(idxOut.checked, "btree index", "btree indexes")} verified (bt_index_check, heapallindexed)`,
      );
    }
    if (idxOut.skipped > 0 || idxOut.inconclusive > 0) {
      raise("WARN");
      details.push(
        `INCOMPLETE: ${idxOut.skipped} skipped (time budget ${budgetNote} used up; largest indexes last), ` +
          `${idxOut.inconclusive} cancelled by statement_timeout; raise --amcheck-budget or run them by hand`,
      );
    }

    if (o.heap) {
      const tables = inScope(await db.unsafe<Rel[]>(HEAP_TARGETS_SQL));
      log.detail(
        `amcheck: verify_heapam (check_toast) on ${plural(tables.length, "table")}, budget ${budgetNote}`,
      );
      const heapOut = await amcheckPhase(
        "verify_heapam",
        tables,
        async (rel) => {
          const rows = await db.unsafe<
            { blkno: string; offnum: number | null; attnum: number | null; msg: string }[]
          >(
            `SELECT blkno::text AS blkno, offnum, attnum, msg
             FROM ${schema}.verify_heapam(relation => $1::oid::regclass, check_toast => true)`,
            [rel.oid],
          );
          if (rows.length === 0) return [];
          const shown = rows
            .slice(0, 5)
            .map(
              (r) =>
                `    block ${r.blkno} offset ${r.offnum ?? "-"} attribute ${r.attnum ?? "-"}: ${r.msg}`,
            );
          return [
            `${rel.schema}.${rel.name}: ${rows.length} corruption(s) reported by verify_heapam`,
            ...shown,
            ...(rows.length > 5 ? [`    ... and ${rows.length - 5} more`] : []),
          ];
        },
        { budgetMs, clock },
      );
      if (heapOut.denied) {
        raise("WARN");
        details.push(
          `verify_heapam could not run (verify_heapam needs PG14+ and a superuser or EXECUTE): ${heapOut.denied}`,
        );
      } else if (heapOut.failed.length > 0) {
        raise("FAIL");
        parts.push(
          `verify_heapam: ${heapOut.failed.filter((l) => !l.startsWith("    ")).length} of ${tables.length} tables report corruption`,
        );
        details.push(...heapOut.failed);
      } else {
        parts.push(`${plural(heapOut.checked, "table")} verified (verify_heapam, TOAST checked)`);
      }
      if (heapOut.skipped > 0 || heapOut.inconclusive > 0) {
        raise("WARN");
        details.push(
          `INCOMPLETE: verify_heapam ${heapOut.skipped} skipped (time budget ${budgetNote} used up), ` +
            `${heapOut.inconclusive} cancelled by statement_timeout`,
        );
      }
    } else {
      details.push(
        "verify_heapam not run (pass --heap): it reads every heap page and checks TOAST pointers; " +
          "amcheck cannot cross-check every hint bit against pg_xact, which is what the server-log check is for",
      );
    }
    return result(id, status, parts.join("; "), capped(details));
  };

  // An extension this run created is dropped again, whatever the outcome.
  const dropCreated = async (): Promise<string | null> => {
    if (!created) return null;
    try {
      await db.unsafe("DROP EXTENSION amcheck");
      return "amcheck was created for this run and dropped again";
    } catch (e) {
      return `could not drop the amcheck extension created for this run (${errMsg(e)}): DROP EXTENSION amcheck;`;
    }
  };
  let outcome: CheckResult;
  try {
    outcome = await body();
  } catch (e) {
    await dropCreated();
    throw e;
  }
  const note = await dropCreated();
  if (!note) return outcome;
  const stuck = note.startsWith("could not");
  return {
    ...outcome,
    status: stuck && outcome.status === "OK" ? "WARN" : outcome.status,
    details: [...outcome.details, note],
  };
}
