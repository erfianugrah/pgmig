// Child-process script for test/verify-summary.test.ts (work-pgmig#25 item 4).
// NOT auto-discovered (no .test. in the name) and NOT run under `bun test`: it
// is started with `bun run`, so engine.test.ts's process-wide mock.module of
// reconcile.ts cannot replace the real reconcile here, and the parent asserts
// on the log text and exit code this script produces, not on test-runner output.
//
// Three source tables: users identical on both sides, orders with a different
// bucket hash on the target, logs missing from the target.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upgradeVerify } from "../../src/upgrade/verify.ts";
import { COLS_RE, EXT_RE, MD5_RE, mockDb, PK_RE, TBL_RE } from "./card24-mockdb.ts";

const USERS = /ONLY "public"\."users"/;
const ORDERS = /ONLY "public"\."orders"/;

const src = mockDb([
  {
    match: TBL_RE,
    rows: [{ name: "public.users" }, { name: "public.orders" }, { name: "public.logs" }],
  },
  { match: PK_RE, rows: [{ attname: "id" }] },
  { match: COLS_RE, rows: [{ column_name: "id" }, { column_name: "data" }] },
  { match: USERS, rows: [{ b: 0, n: "5", h: "aaa" }] },
  { match: ORDERS, rows: [{ b: 0, n: "2", h: "bbb" }] },
  { match: EXT_RE, rows: [] },
]);
const tgt = mockDb([
  { match: TBL_RE, rows: [{ name: "public.users" }, { name: "public.orders" }] },
  { match: PK_RE, rows: [{ attname: "id" }] },
  { match: COLS_RE, rows: [{ column_name: "id" }, { column_name: "data" }] },
  { match: USERS, rows: [{ b: 0, n: "5", h: "aaa" }] },
  { match: ORDERS, rows: [{ b: 0, n: "2", h: "ccc" }] },
  { match: EXT_RE, rows: [] },
  { match: MD5_RE, rows: [] },
]);

const outDir = mkdtempSync(join(tmpdir(), "pgmig-verify-summary-"));
const ok = await upgradeVerify(src, tgt, { outDir });
console.log(`RESULT ok=${ok} outDir=${outDir}`);
process.exit(0);
