// Child-process script for test/verify-integrity-wiring.test.ts (work-pgmig#30).
// NOT auto-discovered (no .test. in the name) and started with `bun run`, so
// engine.test.ts's process-wide mock.module of reconcile.ts cannot replace the
// real reconcile; the parent asserts on the log text this script produces.
//
// Table public.users is identical on both sides (reconcile passes), so the
// verdict is decided by the integrity gate alone. Scenario from argv[2]:
//   clean    every check passes or is NOT RUN (no log access, no amcheck)
//   seqbehind  an owned sequence is behind its column -> verify fails
//   off      no integrity option: the gate must not touch the target at all
//   abort    reconcile dies reading a damaged row (TOAST) while the gate is on:
//            verify must fail AND still run the gate
//   abortoff the same without the gate: the error propagates as before
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upgradeVerify } from "../../src/upgrade/verify.ts";
import { COLS_RE, EXT_RE, MD5_RE, mockDb, PK_RE, TBL_RE } from "./card24-mockdb.ts";

const scenario = process.argv[2] ?? "clean";
const USERS = /ONLY "public"\."users"/;
const common = [
  { match: TBL_RE, rows: [{ name: "public.users" }] },
  { match: PK_RE, rows: [{ attname: "id" }] },
  { match: COLS_RE, rows: [{ column_name: "id" }, { column_name: "data" }] },
  { match: USERS, rows: [{ b: 0, n: "5", h: "aaa" }] },
  { match: EXT_RE, rows: [] },
  { match: MD5_RE, rows: [] },
];
const seqRow = {
  seq_schema: "public",
  seq_name: "users_id_seq",
  tbl_schema: "public",
  tbl_name: "users",
  col: "id",
  last_value: scenario === "seqbehind" ? "3" : "5",
  start_value: "1",
  increment_by: "1",
  readable: true,
};
const integrityRows = [
  { match: /FROM pg_extension e/, rows: [{ schema: "public", version: "1.4" }] },
  {
    match: /amname = 'btree'/,
    rows: [{ oid: "1", schema: "public", name: "users_pkey", tbl: "users", bytes: "8192" }],
  },
  { match: /pg_sequences/, rows: [seqRow] },
  { match: /SELECT max\(/, rows: [{ m: "5" }] },
  { match: /server_version_num/, rows: [{ v: 170007 }] },
  {
    match: /datfrozenxid/,
    rows: [{ datname: "postgres", frozen_xid: "700", xid_age: "123" }],
  },
];

const src = mockDb(common);
const tgt = mockDb([...common, ...integrityRows]);
if (scenario === "abort" || scenario === "abortoff") {
  // Reading the damaged row raises mid-scan, as a missing TOAST chunk does.
  // biome-ignore lint/suspicious/noExplicitAny: test double over the postgres.js Sql type
  const unsafe = (tgt as any).unsafe.bind(tgt) as (
    sql: string,
    params?: unknown[],
  ) => Promise<unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: test double over the postgres.js Sql type
  (tgt as any).unsafe = (sql: string, params?: unknown[]) =>
    USERS.test(sql)
      ? Promise.reject(
          Object.assign(new Error("unexpected chunk number 2 (expected 1) for toast value 7"), {
            code: "XX001",
          }),
        )
      : unsafe(sql, params);
}
const outDir = mkdtempSync(join(tmpdir(), "pgmig-verify-integrity-"));
try {
  const ok = await upgradeVerify(src, tgt, {
    outDir,
    integrity: scenario === "off" || scenario === "abortoff" ? undefined : {},
  });
  console.log(`RESULT ok=${ok} outDir=${outDir}`);
} catch (e) {
  console.log(`THROWN ${e instanceof Error ? e.message : String(e)}`);
}
process.exit(0);
