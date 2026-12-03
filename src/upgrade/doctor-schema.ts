import type { Db } from "../db.ts";
import { log } from "../log.ts";
import { SUPABASE_MANAGED_SCHEMAS } from "../steps/bootstrap.ts";
import { CHECK_PROVIDER_SUPPORT_BY_MAJOR } from "./kb.ts";

/**
 * Schema-shape blockers for `upgrade doctor`: objects whose definition survives
 * on the source but fails (or silently changes meaning) when pg_upgrade's
 * schema step restores it on the target major. Each check was reproduced on a
 * throwaway PG15 -> PG17 pair (pg_dump --schema-only into a fresh database);
 * the evidence is next to each SQL constant.
 *
 * Read-only SELECTs. Every check is isolated: a catalog the platform role
 * cannot read, or a column an old server lacks, warns once and the rest run.
 */

export interface CheckSink {
  ok: (m: string) => void;
  warn: (m: string) => void;
  fail: (m: string) => void;
}

export interface SchemaShapeOpts {
  /** Target major (e.g. 17). */
  to: number;
  /** Source major; NaN when it could not be parsed. */
  fromMajor: number;
  isSupabase: boolean;
}

/** First N names, then "and M more" - keeps one finding on one readable line. */
function listCapped(items: string[], cap = 8): string {
  return items.length <= cap
    ? items.join(", ")
    : `${items.slice(0, cap).join(", ")} and ${items.length - cap} more`;
}

// ---------------------------------------------------------------------------
// 1. Version-pinned loadable libraries
// ---------------------------------------------------------------------------

/**
 * Distinct C-function library paths that end in a major.minor version
 * (`$libdir/plpgsql_check-2.7`, `$libdir/timescaledb-2.14.2`). Same filter as
 * pg_upgrade's check_loadable_libraries() (language c, probin not null,
 * oid >= FirstNormalObjectId = 16384; src/bin/pg_upgrade/function.c). A
 * major-only suffix (`$libdir/postgis-3`) keeps its file name across minor
 * releases, so it is not pinned in this sense.
 */
export const VERSION_PINNED_LIBS_SQL = String.raw`
SELECT p.probin,
       e.extname,
       e.extversion,
       a.default_version,
       count(*)::int AS functions
FROM pg_proc p
LEFT JOIN pg_depend d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid
  AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
LEFT JOIN pg_extension e ON e.oid = d.refobjid
LEFT JOIN pg_available_extensions a ON a.name = e.extname
WHERE p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'c')
  AND p.probin IS NOT NULL AND p.oid >= 16384
  AND p.probin ~ '-[0-9]+\.[0-9]+(\.[0-9]+)*(\.so)?$'
GROUP BY 1, 2, 3, 4
ORDER BY 1`;

export const PRELOAD_LIBRARIES_SQL =
  "SELECT current_setting('shared_preload_libraries', true) AS setting";

export interface PinnedLibRow {
  probin: string;
  extname: string | null;
  extversion: string | null;
  default_version: string | null;
  functions: number;
}

/** `$libdir/plpgsql_check-2.7.so` -> `plpgsql_check`. */
export function libraryBase(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.so$/, "").replace(/-\d+(\.\d+)+$/, "");
}

/** shared_preload_libraries value -> library base names (quotes, dirs, .so, versions stripped). */
export function parsePreloadLibraries(setting: string | null | undefined): Set<string> {
  return new Set(
    (setting ?? "")
      .split(",")
      .map((s) => s.trim().replace(/^"|"$/g, ""))
      .filter(Boolean)
      .map(libraryBase),
  );
}

export interface PinnedLibFinding {
  message: string;
}

export function pinnedLibraryFindings(
  rows: PinnedLibRow[],
  preload: Set<string>,
): PinnedLibFinding[] {
  return rows.map((r) => {
    const base = libraryBase(r.probin);
    const ext = r.extname ?? "(not extension-owned)";
    const pending =
      r.extname && r.default_version && r.extversion && r.default_version !== r.extversion
        ? `installed ${r.extversion}, available default ${r.default_version}`
        : r.extversion
          ? `installed ${r.extversion}`
          : "no extension record";
    const head = `library '${r.probin}' (${ext}, ${pending}, ${r.functions} function(s)) is pinned to a library file version`;
    const fix =
      "Fix: ALTER EXTENSION UPDATE first (when the update scripts re-create the C functions, " +
      "their library path follows the extension's current module_pathname), or drop the " +
      "extension before the upgrade and CREATE it again after (check its dependents first)";
    return {
      message: preload.has(base)
        ? `${head} AND '${base}' is also in shared_preload_libraries: LOADing the pinned file beside ` +
          `the preloaded one fails with 'attempt to redefine parameter' (reproduced on PG 15.20 with ` +
          `plpgsql_check preloaded and a second copy of its file). pg_upgrade LOADs every pinned path ` +
          `in the NEW cluster (check_loadable_libraries), so the same error stops it if the target ` +
          `preloads a different file version. ${fix}`
        : `${head}: pg_upgrade LOADs every distinct library path in the NEW cluster ` +
          `(check_loadable_libraries), so the target must ship exactly this file or the ` +
          `upgrade stops with 'could not load library'. ${fix}`,
    };
  });
}

async function versionPinnedLibraries(db: Db, s: CheckSink): Promise<void> {
  const rows = await db.unsafe<PinnedLibRow[]>(VERSION_PINNED_LIBS_SQL);
  if (rows.length === 0) {
    s.ok("no C function is bound to a version-pinned library file");
    return;
  }
  const [pre] = await db.unsafe<{ setting: string | null }[]>(PRELOAD_LIBRARIES_SQL);
  for (const f of pinnedLibraryFindings(rows, parsePreloadLibraries(pre?.setting))) {
    s.warn(f.message);
  }
}

// ---------------------------------------------------------------------------
// 2. Extension-type comparisons that pg_dump emits without an operator name
// ---------------------------------------------------------------------------

/**
 * pg_dump saves search_path = '' in the archive (pg_dump.c dumpSearchPath;
 * ALWAYS_SECURE_SEARCH_PATH_SQL in src/include/common/connect.h) and ruleutils
 * deparses expressions in that session, so a normal operator comes out
 * schema-qualified (`path OPERATOR(public.<>) 'x'::public.ltree`, restores
 * fine). Three node types are deparsed WITHOUT an operator name - DistinctExpr
 * (`a IS DISTINCT FROM b`), NullIfExpr (`NULLIF(a, b)`) and a simple CASE
 * (`CASE x WHEN v`; ruleutils.c get_rule_expr) - so the restore re-resolves `=`
 * through the empty search_path and finds only pg_catalog.
 *
 * Measured on PG 15.20 -> 17.12 (pg_dump --schema-only, restore into a fresh
 * database), per object kind. Restore error for ltree and hstore:
 *   ERROR:  operator does not exist: public.ltree = public.ltree
 * for a trigger WHEN (old.path IS DISTINCT FROM new.path), CHECK, column
 * default, generated column, index expression, index predicate, RLS policy and
 * view. citext restores WITHOUT error: its implicit cast to text lets the
 * parser pick pg_catalog text = text, so the restored trigger reads
 * `(old.ci)::text IS DISTINCT FROM (new.ci)::text` and an update 'A' -> 'a'
 * fires it (it did not on the source): a silent case-sensitivity change.
 * Qualified operators, IN, = ANY, BETWEEN, `<>` and plain `=` restored clean.
 *
 * The node tree (pg_node_tree text) names the operator oid of each such node,
 * so the match is exact. Node text format checked on 15 and 17 only.
 */
export const EXTENSION_OPERATOR_SQL = String.raw`
WITH exprs AS (
  SELECT 'trigger WHEN clause' AS kind, n.nspname AS schema, c.relname AS rel, t.tgname AS obj, t.tgqual::text AS tree
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal AND t.tgqual IS NOT NULL
  UNION ALL
  SELECT CASE WHEN a.attgenerated <> '' THEN 'generated column' ELSE 'column default' END,
         n.nspname, c.relname, a.attname, ad.adbin::text
  FROM pg_attrdef ad JOIN pg_class c ON c.oid = ad.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
  UNION ALL
  SELECT 'check constraint', n.nspname, c.relname, k.conname, k.conbin::text
  FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE k.conbin IS NOT NULL
  UNION ALL
  SELECT 'domain check constraint', n.nspname, t.typname, k.conname, k.conbin::text
  FROM pg_constraint k JOIN pg_type t ON t.oid = k.contypid JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE k.conbin IS NOT NULL
  UNION ALL
  SELECT 'index expression', n.nspname, c.relname, ic.relname, i.indexprs::text
  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE i.indexprs IS NOT NULL
  UNION ALL
  SELECT 'index predicate', n.nspname, c.relname, ic.relname, i.indpred::text
  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE i.indpred IS NOT NULL
  UNION ALL
  SELECT 'RLS policy', n.nspname, c.relname, p.polname,
         coalesce(p.polqual::text, '') || coalesce(p.polwithcheck::text, '')
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  UNION ALL
  SELECT CASE c.relkind WHEN 'm' THEN 'materialized view' ELSE 'view' END,
         n.nspname, c.relname, c.relname, r.ev_action::text
  FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('v', 'm') AND r.rulename = '_RETURN'
),
ops AS (
  SELECT e.kind, e.schema, e.rel, e.obj, m[1]::oid AS opno
  FROM exprs e, regexp_matches(e.tree, '\{(?:DISTINCTEXPR|NULLIFEXPR) :opno ([0-9]+) ', 'g') AS m
  UNION ALL
  SELECT e.kind, e.schema, e.rel, e.obj, m[1]::oid
  FROM exprs e, regexp_matches(e.tree, '\{OPEXPR :opno ([0-9]+) [^{}]*:args \(\{CASETESTEXPR ', 'g') AS m
)
SELECT ops.kind, ops.schema, ops.rel, ops.obj,
       string_agg(DISTINCT onsp.nspname || '.' || o.oprname || '(' || o.oprleft::regtype || ')', ', ') AS operators,
       bool_and(EXISTS (
         SELECT 1 FROM pg_cast ca JOIN pg_type tt ON tt.oid = ca.casttarget
         WHERE ca.castsource = o.oprleft AND ca.castcontext = 'i'
           AND tt.typnamespace = 'pg_catalog'::regnamespace)) AS rebinds
FROM ops
JOIN pg_operator o ON o.oid = ops.opno
JOIN pg_namespace onsp ON onsp.oid = o.oprnamespace
WHERE onsp.nspname <> 'pg_catalog'
  AND ops.schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
GROUP BY 1, 2, 3, 4
ORDER BY 1, 2, 3, 4`;

export interface OperatorRow {
  kind: string;
  schema: string;
  rel: string;
  obj: string;
  operators: string;
  /** Every operator has an implicit cast to a pg_catalog type: restore succeeds, meaning changes. */
  rebinds: boolean;
}

const describeOp = (r: OperatorRow): string =>
  `${r.kind} ${r.schema}.${r.rel}${r.obj === r.rel ? "" : `.${r.obj}`} [${r.operators}]`;

export function classifyOperatorRows(
  rows: OperatorRow[],
  managedSchemas: readonly string[] = [],
): { fail: OperatorRow[]; rebind: OperatorRow[]; managed: OperatorRow[] } {
  const managed = rows.filter((r) => managedSchemas.includes(r.schema));
  const user = rows.filter((r) => !managedSchemas.includes(r.schema));
  return {
    fail: user.filter((r) => !r.rebinds),
    rebind: user.filter((r) => r.rebinds),
    managed,
  };
}

async function extensionOperatorShapes(db: Db, s: CheckSink, isSupabase: boolean): Promise<void> {
  const rows = await db.unsafe<OperatorRow[]>(EXTENSION_OPERATOR_SQL);
  const { fail, rebind, managed } = classifyOperatorRows(
    rows,
    isSupabase ? SUPABASE_MANAGED_SCHEMAS : [],
  );
  if (fail.length + rebind.length + managed.length === 0) {
    s.ok("no expression compares extension-type values without an explicit operator");
  }
  const fixHint =
    "Rewrite before the upgrade (drop and recreate the object): cast both sides to text " +
    "(`(a)::text IS DISTINCT FROM (b)::text`, keeps the NULL handling) or qualify the operator " +
    "(`CASE WHEN a OPERATOR(public.=) b ...`; `OPERATOR(public.<>)` is not NULL-safe, so add IS NULL terms)";
  const rebindHint =
    "To keep the extension type's own semantics qualify the operator (`OPERATOR(public.=)`) " +
    "before the upgrade; a text cast would make it case-sensitive too";
  if (fail.length > 0) {
    s.fail(
      `${fail.length} expression(s) compare extension-type values with an operator that pg_dump ` +
        `emits WITHOUT its name (IS [NOT] DISTINCT FROM, NULLIF, simple CASE x WHEN). The restore ` +
        `runs with search_path = '' and fails with "operator does not exist: public.ltree = ` +
        `public.ltree": ${listCapped(fail.map(describeOp))}. ${fixHint}`,
    );
  }
  if (rebind.length > 0) {
    s.warn(
      `${rebind.length} expression(s) compare values of a type with an implicit cast to a built-in ` +
        `type, through an operator pg_dump emits WITHOUT its name. The restore succeeds but the ` +
        `comparison silently re-binds to the built-in type (measured on citext: IS DISTINCT FROM becomes ` +
        `::text IS DISTINCT FROM ::text, so it turns case-sensitive): ${listCapped(rebind.map(describeOp))}. ${rebindHint}`,
    );
  }
  if (managed.length > 0) {
    s.warn(
      `${managed.length} such expression(s) in platform-MANAGED schemas ` +
        `(${[...new Set(managed.map((m) => m.schema))].join(", ")}) - the managed upgrade flow ` +
        `recreates its own schemas, so informational; confirm in the staging dry-run`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Generated columns whose expression is not immutable
// ---------------------------------------------------------------------------

/**
 * A STORED generated column must be immutable when it is created (heap.c
 * cookDefault: contain_mutable_functions_after_planning, identical in
 * REL_12..REL_17), but ALTER FUNCTION ... STABLE/VOLATILE on a function it
 * calls is not re-checked, so the source keeps working and the restore fails:
 *   ERROR:  generation expression is not immutable
 * Measured on 15.20 -> 15.20 and 15.20 -> 17.12: a plpgsql function altered to
 * STABLE and a SQL function whose body is not immutable both fail; a SQL
 * function altered to STABLE whose body inlines to an immutable expression
 * restores clean ("after planning" inlines it). Operators count through their
 * implementing function.
 *
 * Where the function dependency hangs differs by version (measured 2026-12-03 on
 * 13.23, 14.25, 15.20, 16.16 and 17.12 with a plpgsql function altered to STABLE under a
 * stored generated column): on PG15+ it is a pg_depend row from the column's pg_attrdef
 * (classid pg_attrdef, deptype 'n'); on PG13/14 it is a row from the COLUMN itself
 * (classid pg_class, objid the table, objsubid the attnum, deptype 'a') and the pg_attrdef
 * has none. Matching only the pg_attrdef shape returned no rows on a PG13/14 source and
 * the doctor reported a clean "no stored generated column calls a non-immutable
 * function" (work-pgmig#35), so both shapes are matched. DISTINCT keeps a column that
 * carries both once.
 */
export const GENERATED_NOT_IMMUTABLE_SQL = `
SELECT DISTINCT n.nspname AS schema, c.relname AS "table", a.attname AS "column",
       p.oid::regprocedure::text AS func, p.provolatile AS volatility, l.lanname AS lang
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
JOIN pg_depend d ON (d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid)
  OR (d.classid = 'pg_class'::regclass AND d.objid = a.attrelid AND d.objsubid = a.attnum)
JOIN pg_proc p ON p.oid = CASE d.refclassid
    WHEN 'pg_proc'::regclass THEN d.refobjid
    WHEN 'pg_operator'::regclass THEN (SELECT oprcode::oid FROM pg_operator WHERE oid = d.refobjid)
  END
JOIN pg_language l ON l.oid = p.prolang
WHERE a.attgenerated = 's' AND NOT a.attisdropped
  AND d.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
  AND p.provolatile <> 'i'
ORDER BY 1, 2, 3, 4`;

export interface GeneratedRow {
  schema: string;
  table: string;
  column: string;
  func: string;
  volatility: string;
  lang: string;
}

/** SQL-language functions may be inlined to an immutable body, so only those are "maybe". */
export function classifyGeneratedRows(rows: GeneratedRow[]): {
  fail: GeneratedRow[];
  maybe: GeneratedRow[];
} {
  return {
    fail: rows.filter((r) => r.lang !== "sql"),
    maybe: rows.filter((r) => r.lang === "sql"),
  };
}

const volWord = (v: string) => (v === "v" ? "VOLATILE" : "STABLE");
const describeGen = (r: GeneratedRow) =>
  `${r.schema}.${r.table}.${r.column} -> ${r.func} (${volWord(r.volatility)}, ${r.lang})`;

async function generatedColumns(db: Db, s: CheckSink): Promise<void> {
  const rows = await db.unsafe<GeneratedRow[]>(GENERATED_NOT_IMMUTABLE_SQL);
  const { fail, maybe } = classifyGeneratedRows(rows);
  if (rows.length === 0) s.ok("no stored generated column calls a non-immutable function");
  if (fail.length > 0) {
    s.fail(
      `${fail.length} stored generated column(s) call a function that is no longer IMMUTABLE ` +
        `(altered after the column was created); the restore refuses them with "generation ` +
        `expression is not immutable": ${listCapped(fail.map(describeGen))}. Fix: ALTER FUNCTION ... ` +
        `IMMUTABLE if it truly is, otherwise drop the generated column and populate it another way`,
    );
  }
  if (maybe.length > 0) {
    s.warn(
      `${maybe.length} stored generated column(s) call a non-immutable SQL function: ` +
        `${listCapped(maybe.map(describeGen))}. The restore accepts it only if the planner inlines ` +
        `the function to an immutable expression (measured: inlined = restores, ` +
        `not inlinable = "generation expression is not immutable"); confirm with a schema-only restore`,
    );
  }
}

// ---------------------------------------------------------------------------
// 4. Extensions whose target-version support depends on the provider
// ---------------------------------------------------------------------------

export function versionAtLeast(version: string, min: string): boolean {
  const a = version.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const b = min.split(".").map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

export function providerSupportNotes(
  installed: { extname: string; extversion: string }[],
  to: number,
): string[] {
  const table = CHECK_PROVIDER_SUPPORT_BY_MAJOR[to] ?? {};
  return installed
    .filter((e) => e.extname in table)
    .map((e) => {
      const entry = table[e.extname] as { minVersion: string; note: string };
      const old = versionAtLeast(e.extversion, entry.minVersion)
        ? ""
        : ` The installed ${e.extversion} is older than ${entry.minVersion}: update it first.`;
      return `extension '${e.extname}' (${e.extversion}) is installed - check provider support for ${e.extname} on PG${to}: ${entry.note}.${old}`;
    });
}

async function providerSupport(db: Db, to: number, s: CheckSink): Promise<void> {
  const names = Object.keys(CHECK_PROVIDER_SUPPORT_BY_MAJOR[to] ?? {});
  if (names.length === 0) return;
  const quoted = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(", ");
  const rows = await db.unsafe<{ extname: string; extversion: string }[]>(
    `SELECT extname, extversion FROM pg_extension WHERE extname IN (${quoted})`,
  );
  for (const m of providerSupportNotes(rows, to)) s.warn(m);
}

// ---------------------------------------------------------------------------
// 5. Unlogged tables with logged owned sequences
// ---------------------------------------------------------------------------

/**
 * Both classid and refclassid are pinned to pg_class: pg_depend keys on
 * (catalog, oid), and oids are only unique per catalog, so matching on the oid
 * alone pairs unrelated objects. 'a' = serial / OWNED BY, 'i' = identity.
 *
 * Measured on 15.20 and 17.12 (identical): serial and identity sequences of an
 * UNLOGGED table are created UNLOGGED (relpersistence 'u'); only a hand-made
 * `CREATE SEQUENCE ... OWNED BY` keeps 'p'. pg_dump/restore 15 -> 17 preserved
 * every persistence and raised no error, so this is a mismatch, not a blocker.
 * UNLOGGED sequences arrived in PG15 (release notes, "Allow creation of
 * unlogged sequences"); before that every sequence was logged.
 */
export const UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL = `
SELECT n.nspname AS schema, t.relname AS "table", s.relname AS sequence
FROM pg_depend d
JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
  AND d.deptype IN ('a', 'i')
  AND t.relpersistence = 'u' AND s.relpersistence = 'p'
ORDER BY 1, 2, 3`;

export function unloggedSequenceNote(
  rows: { schema: string; table: string; sequence: string }[],
  fromMajor: number,
): string {
  const origin =
    Number.isFinite(fromMajor) && fromMajor < 15
      ? "Before PG15 every sequence is logged (UNLOGGED SEQUENCE arrived in 15), so this is expected on a PG" +
        `${fromMajor} source and is carried over as is`
      : "On PG15+ serial/identity sequences of an unlogged table are created unlogged, so this one was " +
        "made by hand (CREATE SEQUENCE ... OWNED BY) or switched with ALTER SEQUENCE ... SET LOGGED";
  return (
    `${rows.length} logged sequence(s) owned by an UNLOGGED table: ` +
    `${listCapped(rows.map((r) => `${r.schema}.${r.sequence} (table ${r.table})`))}. ${origin}. ` +
    `Not a restore error (a PG15 -> PG17 schema restore kept every persistence); the table is ` +
    `emptied by crash recovery and absent on standbys while its sequence is WAL-logged and ` +
    `replicated. After the upgrade (target PG15+) align them with ALTER SEQUENCE <name> SET UNLOGGED ` +
    `if the ids may restart with the table`
  );
}

async function unloggedSequences(db: Db, fromMajor: number, s: CheckSink): Promise<void> {
  const rows = await db.unsafe<{ schema: string; table: string; sequence: string }[]>(
    UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL,
  );
  if (rows.length === 0) s.ok("no logged sequence is owned by an unlogged table");
  else s.warn(unloggedSequenceNote(rows, fromMajor));
}

// ---------------------------------------------------------------------------

/** Run one check; a failure to run it warns and never stops the audit. */
async function guarded(name: string, s: CheckSink, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    s.warn(
      `could not run the ${name} check (${e instanceof Error ? e.message : String(e)}) - ` +
        "audit that by hand",
    );
  }
}

export async function schemaShapeChecks(
  db: Db,
  opts: SchemaShapeOpts,
  s: CheckSink,
): Promise<void> {
  log.step("upgrade doctor: schema shape (restore blockers)");
  await guarded("version-pinned library", s, () => versionPinnedLibraries(db, s));
  await guarded("extension-operator expression", s, () =>
    extensionOperatorShapes(db, s, opts.isSupabase),
  );
  await guarded("generated-column immutability", s, () => generatedColumns(db, s));
  await guarded("extension provider-support", s, () => providerSupport(db, opts.to, s));
  await guarded("unlogged-table sequence", s, () => unloggedSequences(db, opts.fromMajor, s));
}
