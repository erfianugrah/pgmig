import { describe, expect, test } from "bun:test";
import type { Db } from "../src/db.ts";
import { upgradeDoctor } from "../src/upgrade/doctor.ts";
import {
  classifyGeneratedRows,
  classifyOperatorRows,
  EXTENSION_OPERATOR_SQL,
  GENERATED_NOT_IMMUTABLE_SQL,
  libraryBase,
  type OperatorRow,
  type PinnedLibRow,
  parsePreloadLibraries,
  pinnedLibraryFindings,
  providerSupportNotes,
  schemaShapeChecks,
  UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL,
  unloggedSequenceNote,
  VERSION_PINNED_LIBS_SQL,
  versionAtLeast,
} from "../src/upgrade/doctor-schema.ts";
import { mockDb } from "./support/card24-mockdb.ts";

// work-pgmig#29 (M2): schema-shape blockers. Fixtures mirror rows measured on a
// PG 15.20 -> 17.12 pair (see the evidence comments in doctor-schema.ts).

function recorder() {
  const out = { ok: [] as string[], warn: [] as string[], fail: [] as string[] };
  return {
    out,
    sink: {
      ok: (m: string) => out.ok.push(m),
      warn: (m: string) => out.warn.push(m),
      fail: (m: string) => out.fail.push(m),
    },
  };
}

const PINNED = /probin IS NOT NULL/;
const PRELOAD = /shared_preload_libraries/;
const OPERATORS = /DISTINCTEXPR/;
const GENERATED = /attgenerated = 's'/;
const PROVIDER = /FROM pg_extension WHERE extname IN/;
const UNLOGGED = /relpersistence = 'u'/;

const ltreeRow: OperatorRow = {
  kind: "trigger WHEN clause",
  schema: "public",
  rel: "nodes",
  obj: "t_path",
  operators: "public.=(ltree)",
  rebinds: false,
};
const citextRow: OperatorRow = {
  kind: "check constraint",
  schema: "public",
  rel: "users",
  obj: "chk_email",
  operators: "public.=(citext)",
  rebinds: true,
};

describe("version-pinned libraries", () => {
  test("libraryBase strips the directory, .so and a major.minor version", () => {
    expect(libraryBase("$libdir/plpgsql_check-2.7")).toBe("plpgsql_check");
    expect(libraryBase("$libdir/timescaledb-2.14.2.so")).toBe("timescaledb");
    expect(libraryBase("/usr/lib/postgresql/15/lib/vector")).toBe("vector");
  });

  test("parsePreloadLibraries handles quotes, dirs and versions", () => {
    const set = parsePreloadLibraries(
      '"$libdir/plpgsql_check", pg_stat_statements,timescaledb-2.14',
    );
    expect([...set].sort()).toEqual(["pg_stat_statements", "plpgsql_check", "timescaledb"]);
    expect(parsePreloadLibraries(null).size).toBe(0);
    expect(parsePreloadLibraries("").size).toBe(0);
  });

  const row: PinnedLibRow = {
    probin: "$libdir/plpgsql_check-2.7",
    extname: "plpgsql_check",
    extversion: "2.7",
    default_version: "2.11",
    functions: 23,
  };

  test("pinned AND preloaded: names the redefine-parameter failure and the pending update", () => {
    const [f] = pinnedLibraryFindings([row], new Set(["plpgsql_check"]));
    expect(f?.message).toContain("plpgsql_check");
    expect(f?.message).toContain("installed 2.7, available default 2.11");
    expect(f?.message).toContain("attempt to redefine parameter");
    expect(f?.message).toContain("ALTER EXTENSION UPDATE");
    expect(f?.message).toContain("drop the extension before the upgrade");
  });

  test("pinned, not preloaded: names the target-must-ship-the-file risk instead", () => {
    const [f] = pinnedLibraryFindings([row], new Set());
    expect(f?.message).toContain("check_loadable_libraries");
    expect(f?.message).not.toContain("redefine");
  });

  test("end to end: reads shared_preload_libraries and warns (never fails)", async () => {
    const r = recorder();
    await schemaShapeChecks(
      mockDb([
        { match: PINNED, rows: [row] },
        { match: PRELOAD, rows: [{ setting: "pg_stat_statements,plpgsql_check" }] },
      ]),
      { to: 17, fromMajor: 15, isSupabase: false },
      r.sink,
    );
    expect(r.out.fail).toEqual([]);
    expect(r.out.warn.join("\n")).toContain("attempt to redefine parameter");
  });

  test("SQL mirrors pg_upgrade's library filter and skips major-only suffixes", () => {
    expect(VERSION_PINNED_LIBS_SQL).toContain("p.oid >= 16384");
    expect(VERSION_PINNED_LIBS_SQL).toContain("lanname = 'c'");
    // major.minor required: `$libdir/postgis-3` keeps its file name across minors
    const re = /-[0-9]+\.[0-9]+(\.[0-9]+)*(\.so)?$/;
    expect(re.test("$libdir/plpgsql_check-2.7")).toBe(true);
    expect(re.test("$libdir/postgis-3")).toBe(false);
    expect(VERSION_PINNED_LIBS_SQL).toContain(String.raw`'-[0-9]+\.[0-9]+(\.[0-9]+)*(\.so)?$'`);
  });
});

describe("extension-type operators that need search_path", () => {
  test("classify: ltree-like -> fail, citext-like -> rebind, managed schema -> informational", () => {
    const managedRow = { ...ltreeRow, schema: "auth" };
    const r = classifyOperatorRows([ltreeRow, citextRow, managedRow], ["auth"]);
    expect(r.fail).toEqual([ltreeRow]);
    expect(r.rebind).toEqual([citextRow]);
    expect(r.managed).toEqual([managedRow]);
  });

  test("SQL looks at the operator-less node types and every restored object kind", () => {
    for (const node of ["DISTINCTEXPR", "NULLIFEXPR", "CASETESTEXPR"]) {
      expect(EXTENSION_OPERATOR_SQL).toContain(node);
    }
    for (const kind of [
      "trigger WHEN clause",
      "column default",
      "generated column",
      "check constraint",
      "domain check constraint",
      "index expression",
      "index predicate",
      "RLS policy",
      "view",
    ]) {
      expect(EXTENSION_OPERATOR_SQL).toContain(`'${kind}'`);
    }
    expect(EXTENSION_OPERATOR_SQL).toContain("onsp.nspname <> 'pg_catalog'");
  });

  test("the node-tree regexes match the PG 15/17 node text", () => {
    // verbatim shape of tgqual::text for WHEN (old.path IS DISTINCT FROM new.path)
    const tree =
      "{DISTINCTEXPR :opno 16571 :opfuncid 16568 :opresulttype 16 :opretset false :opcollid 0 :inputcollid 0 :args ({VAR :varno 1} {VAR :varno 2}) :location 61}";
    expect(/\{(?:DISTINCTEXPR|NULLIFEXPR) :opno ([0-9]+) /.exec(tree)?.[1]).toBe("16571");
    const caseTree =
      "{OPEXPR :opno 16571 :opfuncid 16568 :opresulttype 16 :opretset false :opcollid 0 :inputcollid 0 :args ({CASETESTEXPR :typeId 16390 :typeMod -1 :collation 0} {CONST :consttype 16390})}";
    expect(/\{OPEXPR :opno ([0-9]+) [^{}]*:args \(\{CASETESTEXPR /.exec(caseTree)?.[1]).toBe(
      "16571",
    );
    const plain =
      "{OPEXPR :opno 16571 :opfuncid 16568 :opresulttype 16 :opretset false :opcollid 0 :inputcollid 0 :args ({VAR :varno 1} {CONST :consttype 16390})}";
    expect(/\{OPEXPR :opno ([0-9]+) [^{}]*:args \(\{CASETESTEXPR /.exec(plain)).toBeNull();
  });

  test("a fail row is a hard blocker; a rebind row is a warning", async () => {
    const a = recorder();
    await schemaShapeChecks(
      mockDb([{ match: OPERATORS, rows: [ltreeRow] }]),
      { to: 17, fromMajor: 15, isSupabase: false },
      a.sink,
    );
    expect(a.out.fail).toHaveLength(1);
    expect(a.out.fail[0]).toContain("trigger WHEN clause public.nodes.t_path [public.=(ltree)]");
    expect(a.out.fail[0]).toContain("operator does not exist: public.ltree = public.ltree");
    expect(a.out.fail[0]).toContain("OPERATOR(public.=)");

    const b = recorder();
    await schemaShapeChecks(
      mockDb([{ match: OPERATORS, rows: [citextRow] }]),
      { to: 17, fromMajor: 15, isSupabase: false },
      b.sink,
    );
    expect(b.out.fail).toHaveLength(0);
    expect(b.out.warn.join("\n")).toContain("silently");
    expect(b.out.warn.join("\n")).toContain("case-sensitive");
  });

  test("Supabase-managed schema rows only warn", async () => {
    const r = recorder();
    await schemaShapeChecks(
      mockDb([{ match: OPERATORS, rows: [{ ...ltreeRow, schema: "auth" }] }]),
      { to: 17, fromMajor: 15, isSupabase: true },
      r.sink,
    );
    expect(r.out.fail).toHaveLength(0);
    expect(r.out.warn.join("\n")).toContain("platform-MANAGED");
  });
});

describe("generated columns", () => {
  const plpgsql = {
    schema: "public",
    table: "docs",
    column: "slug",
    func: "norm(text)",
    volatility: "s",
    lang: "plpgsql",
  };
  const sqlFn = { ...plpgsql, column: "slug2", lang: "sql", volatility: "v" };

  test("non-SQL function fails, SQL function is only a maybe (it may be inlined)", () => {
    expect(classifyGeneratedRows([plpgsql, sqlFn])).toEqual({ fail: [plpgsql], maybe: [sqlFn] });
  });

  test("SQL joins pg_attrdef dependencies through both functions and operators", () => {
    expect(GENERATED_NOT_IMMUTABLE_SQL).toContain("attgenerated = 's'");
    expect(GENERATED_NOT_IMMUTABLE_SQL).toContain("'pg_operator'::regclass");
    expect(GENERATED_NOT_IMMUTABLE_SQL).toContain("p.provolatile <> 'i'");
  });

  test("reports the restore error text and the object", async () => {
    const r = recorder();
    await schemaShapeChecks(
      mockDb([{ match: GENERATED, rows: [plpgsql, sqlFn] }]),
      { to: 17, fromMajor: 15, isSupabase: false },
      r.sink,
    );
    expect(r.out.fail[0]).toContain("generation expression is not immutable");
    expect(r.out.fail[0]).toContain("public.docs.slug -> norm(text) (STABLE, plpgsql)");
    expect(r.out.warn.join("\n")).toContain("public.docs.slug2");
  });
});

describe("provider-support notes (pgroonga)", () => {
  test("versionAtLeast compares numerically per component", () => {
    expect(versionAtLeast("3.2.4", "3.2.4")).toBe(true);
    expect(versionAtLeast("3.10.0", "3.2.4")).toBe(true);
    expect(versionAtLeast("3.1.9", "3.2.4")).toBe(false);
  });

  test("pgroonga on a PG17 target: a 'check provider support' warning, no verdict", () => {
    const [m] = providerSupportNotes([{ extname: "pgroonga", extversion: "3.2.5" }], 17);
    expect(m).toContain("check provider support for pgroonga on PG17");
    expect(m).toContain("3.2.4");
    expect(m).not.toContain("update it first");
  });

  test("an installed version older than the PG17 support release says to update first", () => {
    const [m] = providerSupportNotes([{ extname: "pgroonga", extversion: "3.0.1" }], 17);
    expect(m).toContain("update it first");
  });

  test("other targets and other extensions give nothing", () => {
    expect(providerSupportNotes([{ extname: "pgroonga", extversion: "3.0.1" }], 16)).toEqual([]);
    expect(providerSupportNotes([{ extname: "pgcrypto", extversion: "1.3" }], 17)).toEqual([]);
  });

  test("end to end: queried only when the target has an entry", async () => {
    const r = recorder();
    await schemaShapeChecks(
      mockDb([{ match: PROVIDER, rows: [{ extname: "pgroonga", extversion: "3.2.5" }] }]),
      { to: 17, fromMajor: 15, isSupabase: false },
      r.sink,
    );
    expect(r.out.warn.join("\n")).toContain("pgroonga");
  });
});

describe("unlogged tables with logged owned sequences", () => {
  const rows = [{ schema: "public", table: "scratch", sequence: "scratch_seq" }];

  test("SQL pins BOTH classid and refclassid to pg_class (oids are unique per catalog only)", () => {
    expect(UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL).toContain("d.classid = 'pg_class'::regclass");
    expect(UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL).toContain("d.refclassid = 'pg_class'::regclass");
    expect(UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL).toContain("t.relpersistence = 'u'");
    expect(UNLOGGED_OWNED_LOGGED_SEQUENCE_SQL).toContain("s.relpersistence = 'p'");
  });

  test("a pre-15 source: expected, carried over; fix is a post-upgrade SET UNLOGGED", () => {
    const m = unloggedSequenceNote(rows, 14);
    expect(m).toContain("Before PG15 every sequence is logged");
    expect(m).toContain("SET UNLOGGED");
    expect(m).toContain("Not a restore error");
  });

  test("a PG15+ source: says the sequence was made by hand or switched", () => {
    const m = unloggedSequenceNote(rows, 16);
    expect(m).toContain("made by hand");
    expect(m).not.toContain("Before PG15");
  });

  test("end to end: a row is a warning, never a hard failure", async () => {
    const r = recorder();
    await schemaShapeChecks(
      mockDb([{ match: UNLOGGED, rows }]),
      { to: 17, fromMajor: 15, isSupabase: false },
      r.sink,
    );
    expect(r.out.fail).toHaveLength(0);
    expect(r.out.warn.join("\n")).toContain("public.scratch_seq");
  });
});

describe("schemaShapeChecks", () => {
  test("clean database: five ok lines, no warnings", async () => {
    const r = recorder();
    await schemaShapeChecks(mockDb([]), { to: 15, fromMajor: 14, isSupabase: false }, r.sink);
    // no provider-support entry for PG15, so four of the five checks print an ok line
    expect(r.out.warn).toEqual([]);
    expect(r.out.fail).toEqual([]);
    expect(r.out.ok).toHaveLength(4);
  });

  test("a check that cannot run warns once and the remaining checks still run", async () => {
    const db = mockDb([{ match: UNLOGGED, rows: [{ schema: "s", table: "t", sequence: "q" }] }]);
    const base = db.unsafe.bind(db) as (sql: string, p?: unknown[]) => Promise<unknown>;
    (db as unknown as { unsafe: typeof base }).unsafe = (sql, p) =>
      GENERATED.test(sql)
        ? Promise.reject(new Error("column a.attgenerated does not exist"))
        : base(sql, p);
    const r = recorder();
    await schemaShapeChecks(db as Db, { to: 17, fromMajor: 11, isSupabase: false }, r.sink);
    const warn = r.out.warn.join("\n");
    expect(warn).toContain("could not run the generated-column immutability check");
    expect(warn).toContain("attgenerated");
    expect(warn).toContain("s.q"); // unlogged check still ran after the failure
  });

  test("registered in upgradeDoctor: an extension-operator blocker makes the audit NOT READY", async () => {
    const report = await upgradeDoctor(
      mockDb([
        { match: /SHOW server_version/, rows: [{ server_version: "15.8" }] },
        { match: /pg_database_size/, rows: [{ bytes: "1000", user_objects: 3 }] },
        { match: OPERATORS, rows: [ltreeRow] },
      ]),
      { to: 17, sourceUrl: "postgresql://postgres:pw@localhost:5432/postgres" },
    );
    expect(report.fail).toBe(1);
  });
});
