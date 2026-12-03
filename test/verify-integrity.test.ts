import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckResult,
  checkAmcheck,
  checkCollation,
  checkFreezeProgress,
  checkInvalidIndexes,
  checkSequences,
  checkServerLog,
  FREEZE_JUDGE_AFTER_MS,
  judgeFreeze,
  runIntegrityChecks,
  scanServerLog,
  sequenceBehind,
  summarizeIntegrity,
} from "../src/upgrade/verify-integrity.ts";
import { type FakeRule, fakeDb, pgError } from "./support/integrity-fakedb.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pgmig-integrity-"));
const joinText = (r: CheckResult) => [r.summary, ...r.details].join("\n");

// ---------------------------------------------------------------------------
// sequences (check 2)
// ---------------------------------------------------------------------------
describe("sequenceBehind (pure)", () => {
  const base = { lastValue: "100", maxValue: "100", increment: "1", start: "1", readable: true };

  test("last_value equal to max(column) is fine: nextval gives max + 1", () => {
    expect(sequenceBehind(base)).toBe("ok");
  });
  test("last_value ahead of max(column) is fine", () => {
    expect(sequenceBehind({ ...base, lastValue: "250" })).toBe("ok");
  });
  test("last_value below max(column) is behind", () => {
    expect(sequenceBehind({ ...base, lastValue: "99" })).toBe("behind");
  });
  test("compares as bigint, not as float: values past 2^53 stay exact", () => {
    expect(
      sequenceBehind({ ...base, lastValue: "9007199254740993", maxValue: "9007199254740994" }),
    ).toBe("behind");
  });
  test("never-called sequence (last_value null) behind a non-empty table is behind", () => {
    expect(sequenceBehind({ ...base, lastValue: null, maxValue: "5" })).toBe("behind");
  });
  test("never-called sequence is fine when the table's max is below its start value", () => {
    expect(sequenceBehind({ ...base, lastValue: null, maxValue: "0", start: "1" })).toBe("ok");
  });
  test("empty table (max null) is fine whatever the sequence says", () => {
    expect(sequenceBehind({ ...base, lastValue: null, maxValue: null })).toBe("ok");
  });
  test("a sequence the role cannot read (last_value null by privilege) is unreadable, not behind", () => {
    expect(sequenceBehind({ ...base, lastValue: null, maxValue: "5", readable: false })).toBe(
      "unreadable",
    );
  });
  test("a descending sequence is not compared", () => {
    expect(sequenceBehind({ ...base, increment: "-1", lastValue: "3", maxValue: "50" })).toBe(
      "skipped",
    );
  });
});

describe("checkSequences", () => {
  const seqRow = (over: Record<string, unknown> = {}) => ({
    seq_schema: "public",
    seq_name: "users_id_seq",
    tbl_schema: "public",
    tbl_name: "users",
    col: "id",
    last_value: "10",
    start_value: "1",
    increment_by: "1",
    readable: true,
    ...over,
  });

  test("FAIL names a sequence behind its table, with both numbers and the setval fix", async () => {
    const db = fakeDb([
      { match: /pg_sequences/, rows: [seqRow({ last_value: "10" })] },
      { match: /SELECT max\(/, rows: [{ m: "12" }] },
    ]);
    const r = await checkSequences(db);
    expect(r.status).toBe("FAIL");
    const text = joinText(r);
    expect(text).toContain("public.users_id_seq");
    expect(text).toContain("public.users.id");
    expect(text).toContain("last_value 10");
    expect(text).toContain("max 12");
    expect(text).toContain("setval");
  });

  test("OK when every owned sequence is at or ahead of its column", async () => {
    const db = fakeDb([
      {
        match: /pg_sequences/,
        rows: [seqRow(), seqRow({ seq_name: "orders_id_seq", tbl_name: "orders" })],
      },
      { match: /SELECT max\(/, rows: [{ m: "10" }] },
    ]);
    const r = await checkSequences(db);
    expect(r.status).toBe("OK");
    expect(r.summary).toContain("2 owned sequences");
  });

  test("the max() query quotes schema, table and column identifiers", async () => {
    const db = fakeDb([
      {
        match: /pg_sequences/,
        rows: [seqRow({ tbl_schema: "My Schema", tbl_name: 'we"ird', col: "Id" })],
      },
      { match: /SELECT max\(/, rows: [{ m: null }] },
    ]);
    await checkSequences(db);
    const q = db.calls.find((c) => /SELECT max\(/.test(c.sql));
    expect(q?.sql).toContain('max("Id")');
    expect(q?.sql).toContain('"My Schema"."we""ird"');
  });

  test("an unreadable sequence is a WARN, not a pass and not a FAIL", async () => {
    const db = fakeDb([
      { match: /pg_sequences/, rows: [seqRow({ last_value: null, readable: false })] },
      { match: /SELECT max\(/, rows: [{ m: "7" }] },
    ]);
    const r = await checkSequences(db);
    expect(r.status).toBe("WARN");
    expect(joinText(r)).toContain("USAGE");
  });

  test("OK with no owned sequences", async () => {
    const r = await checkSequences(fakeDb([{ match: /pg_sequences/, rows: [] }]));
    expect(r.status).toBe("OK");
    expect(r.summary).toContain("0 owned sequences");
  });
});

// ---------------------------------------------------------------------------
// invalid indexes (check 3)
// ---------------------------------------------------------------------------
describe("checkInvalidIndexes", () => {
  test("FAIL lists indisvalid = false and indisready = false indexes", async () => {
    const db = fakeDb([
      {
        match: /NOT i\.indisvalid/,
        rows: [
          {
            schema: "public",
            index_name: "users_email_idx",
            table_name: "users",
            indisvalid: false,
            indisready: true,
          },
          {
            schema: "app",
            index_name: "t_x_idx",
            table_name: "t",
            indisvalid: false,
            indisready: false,
          },
        ],
      },
    ]);
    const r = await checkInvalidIndexes(db);
    expect(r.status).toBe("FAIL");
    const text = joinText(r);
    expect(text).toContain("public.users_email_idx");
    expect(text).toContain("indisvalid=false");
    expect(text).toContain("app.t_x_idx");
    expect(text).toContain("indisready=false");
    expect(text).toContain("REINDEX");
  });

  test("OK when none", async () => {
    const r = await checkInvalidIndexes(fakeDb([{ match: /NOT i\.indisvalid/, rows: [] }]));
    expect(r.status).toBe("OK");
  });
});

// ---------------------------------------------------------------------------
// collation versions (check 4)
// ---------------------------------------------------------------------------
describe("checkCollation", () => {
  const v = (n: number): FakeRule => ({
    match: /server_version_num/,
    rows: [{ v: n }],
  });

  test("WARN when the database collation version recorded differs from the OS one (PG15+)", async () => {
    const db = fakeDb([
      v(170007),
      {
        match: /pg_database_collation_actual_version/,
        rows: [{ datname: "app", recorded: "2.31", actual: "2.36" }],
      },
      { match: /pg_collation_actual_version/, rows: [] },
    ]);
    const r = await checkCollation(db);
    expect(r.status).toBe("WARN");
    const text = joinText(r);
    expect(text).toContain("app");
    expect(text).toContain("2.31");
    expect(text).toContain("2.36");
    expect(text).toContain("REINDEX");
    expect(text).toContain("REFRESH COLLATION VERSION");
  });

  test("WARN when a pg_collation entry's version differs", async () => {
    const db = fakeDb([
      v(170007),
      { match: /pg_database_collation_actual_version/, rows: [] },
      {
        match: /pg_collation_actual_version/,
        rows: [{ schema: "pg_catalog", name: "en_US", recorded: "2.31", actual: "2.36" }],
      },
    ]);
    const r = await checkCollation(db);
    expect(r.status).toBe("WARN");
    expect(joinText(r)).toContain("pg_catalog.en_US");
  });

  test("OK when nothing differs", async () => {
    const db = fakeDb([
      v(170007),
      { match: /pg_database_collation_actual_version/, rows: [] },
      { match: /pg_collation_actual_version/, rows: [] },
    ]);
    expect((await checkCollation(db)).status).toBe("OK");
  });

  test("before PG15 the per-database query is not issued (no datcollversion)", async () => {
    const db = fakeDb([v(140012), { match: /pg_collation_actual_version/, rows: [] }]);
    const r = await checkCollation(db);
    expect(r.status).toBe("OK");
    expect(db.calls.some((c) => /pg_database_collation_actual_version/.test(c.sql))).toBe(false);
    expect(joinText(r)).toContain("PG 15");
  });
});

// ---------------------------------------------------------------------------
// server log (check 5)
// ---------------------------------------------------------------------------
describe("scanServerLog (pure)", () => {
  test("counts each corruption signature and SQLSTATE class", () => {
    const text = [
      "2026-12-01 10:00:00.000 UTC [10] ERROR:  could not access status of transaction 3",
      "2026-12-01 10:00:01.000 UTC [11] ERROR:  uncommitted xmin 8812 needs to be frozen",
      "2026-12-01 10:00:02.000 UTC [12] ERROR:  missing chunk number 0 for toast value 1234 in pg_toast_16385",
      "2026-12-01 10:00:03.000 UTC [13] ERROR:  invalid page in block 7 of relation base/16384/16385",
      "2026-12-01 10:00:04.000 UTC [14] XX001 ERROR:  something",
      '2026-12-01 10:00:05.000 UTC [14] XX002 ERROR:  index "t_pkey" contains unexpected zero page at block 0',
      "2026-12-01 10:00:06.000 UTC [15] XX000 ERROR:  cache lookup failed",
      "2026-12-01 10:00:07.000 UTC [16] LOG:  checkpoint complete",
    ].join("\n");
    const s = scanServerLog(text);
    expect(s.lines).toBe(8);
    expect(s.signatures["xact-status"]).toBe(1);
    expect(s.signatures["uncommitted-xmin"]).toBe(1);
    expect(s.signatures["missing-chunk"]).toBe(1);
    expect(s.signatures["invalid-page"]).toBe(1);
    expect(s.sqlstates).toEqual({ XX000: 1, XX001: 1, XX002: 1 });
    expect(s.examples.length).toBe(7);
  });

  test("matches the sibling TOAST and index texts without a SQLSTATE in the prefix", () => {
    const s = scanServerLog(
      [
        "2026-12-03 06:00:11.000 UTC [9] ERROR:  unexpected chunk number 2 (expected 1) for toast value 18403 in pg_toast_18395",
        '2026-12-03 06:00:12.000 UTC [9] ERROR:  index "orders_user_idx" contains unexpected zero page at block 3',
        '2026-12-03 06:00:13.000 UTC [9] ERROR:  index "t_pkey" contains corrupted page at block 9',
      ].join("\n"),
    );
    expect(s.signatures["unexpected-chunk"]).toBe(1);
    expect(s.signatures["index-zero-page"]).toBe(1);
    expect(s.signatures["index-corrupted-page"]).toBe(1);
    expect(s.sqlstates).toEqual({ XX000: 0, XX001: 0, XX002: 0 });
  });

  test("one entry counts once: DETAIL/HINT/STATEMENT lines with the same SQLSTATE are not hits", () => {
    const s = scanServerLog(
      [
        "2026-12-03 06:00:55.776 UTC [418] XX001 ERROR:  unexpected chunk number 2 (expected 1) for toast value 18403 in pg_toast_18395",
        "2026-12-03 06:00:55.776 UTC [418] XX001 HINT:  Please REINDEX it.",
        "2026-12-03 06:00:55.776 UTC [418] XX001 STATEMENT:  SELECT sum(length(body)) FROM docs WHERE note = 'invalid page in block'",
      ].join("\n"),
    );
    expect(s.sqlstates.XX001).toBe(1);
    expect(s.signatures["unexpected-chunk"]).toBe(1);
    expect(s.signatures["invalid-page"]).toBe(0);
    expect(s.examples).toHaveLength(1);
    expect(s.lines).toBe(3);
  });

  test("a clean log has no hits", () => {
    const s = scanServerLog("2026-12-01 10:00:07.000 UTC [16] LOG:  checkpoint complete\n");
    expect(Object.values(s.signatures).every((n) => n === 0)).toBe(true);
    expect(s.sqlstates).toEqual({ XX000: 0, XX001: 0, XX002: 0 });
  });

  test("since drops earlier lines and keeps continuation lines with their timestamped line", () => {
    const text = [
      "2026-11-30 23:59:59.000 UTC [1] ERROR:  invalid page in block 1 of relation base/1/2",
      "2026-12-01 00:00:01.000 UTC [2] ERROR:  invalid page in block 2 of relation base/1/2",
      "\tDETAIL: continuation of the second",
    ].join("\n");
    const s = scanServerLog(text, { since: "2026-12-01 00:00:00" });
    expect(s.signatures["invalid-page"]).toBe(1);
    expect(s.lines).toBe(2);
  });

  test("reads csvlog and jsonlog lines (timestamp first column / key)", () => {
    const csv =
      '2026-12-02 01:02:03.456 UTC,"app","db",9,,,ERROR,XX001,"missing chunk number 1 for toast value 5 in pg_toast_9"';
    const json = '{"timestamp":"2026-12-02 01:02:04.000 UTC","state_code":"XX002","message":"x"}';
    const s = scanServerLog(`${csv}\n${json}`, { since: "2026-12-02 00:00:00" });
    expect(s.signatures["missing-chunk"]).toBe(1);
    expect(s.sqlstates.XX001).toBe(1);
    expect(s.sqlstates.XX002).toBe(1);
  });
});

describe("checkServerLog", () => {
  const listing = (name = "postgresql-2026-12-01.log", size = "1000") => ({
    match: /pg_ls_logdir/,
    rows: [{ name, size, modification: "2026-12-02T00:00:00.000Z" }],
  });
  const dir: FakeRule = { match: /log_directory/, rows: [{ dir: "log" }] };
  const read = (text: string): FakeRule => ({
    match: /pg_read_binary_file/,
    rows: [{ b: Buffer.from(text) }],
  });

  test("FAIL when a corruption signature is in the log; prints counts and an example", async () => {
    const db = fakeDb([
      listing(),
      dir,
      read("2026-12-01 10:00:01.000 UTC [11] ERROR:  uncommitted xmin 8812 needs to be frozen\n"),
    ]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("FAIL");
    expect(joinText(r)).toContain("uncommitted xmin");
    const call = db.calls.find((c) => /pg_read_binary_file/.test(c.sql));
    expect(String(call?.params[0])).toBe("log/postgresql-2026-12-01.log");
  });

  test("OK on a clean log", async () => {
    const db = fakeDb([listing(), dir, read("2026-12-01 10:00:07.000 UTC [16] LOG:  ok\n")]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("OK");
    expect(r.summary).toContain("1 log file");
  });

  test("XX000 alone is a WARN (internal_error is broader than corruption)", async () => {
    const db = fakeDb([
      listing(),
      dir,
      read("2026-12-01 10:00:07.000 UTC [16] XX000 ERROR:  cache lookup failed for type 5\n"),
    ]);
    expect((await checkServerLog(db, {})).status).toBe("WARN");
  });

  test("only the tail window of a big file is read, from a non-negative offset", async () => {
    const big = 200 * 1024 * 1024;
    const db = fakeDb([listing("big.log", String(big)), dir, read("")]);
    await checkServerLog(db, {});
    const call = db.calls.find((c) => /pg_read_binary_file/.test(c.sql));
    const [, offset, length] = call?.params ?? [];
    expect(Number(offset)).toBeGreaterThan(0);
    expect(Number(offset) + Number(length)).toBe(big);
    expect(Number(length)).toBeLessThan(big);
  });

  test("compressed rotations are skipped (unreadable over SQL)", async () => {
    const db = fakeDb([listing("postgresql-2026-11-30.log.gz"), dir, read("")]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("NOT RUN");
    expect(db.calls.some((c) => /pg_read_binary_file/.test(c.sql))).toBe(false);
  });

  test("NOT RUN with the grep to run by hand when the role may not list the log directory", async () => {
    const db = fakeDb([
      {
        match: /pg_ls_logdir/,
        error: { code: "42501", message: "permission denied for function pg_ls_logdir" },
      },
    ]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("NOT RUN");
    const text = joinText(r);
    expect(text).toContain("pg_monitor");
    expect(text).toContain("grep -E");
    expect(text).toContain("missing chunk number");
    expect(text).toContain("XX00[012]");
  });

  test("NOT RUN when the server does not write a log directory (logs to stderr/stdout)", async () => {
    const db = fakeDb([
      {
        match: /pg_ls_logdir/,
        error: {
          code: "58P01",
          message: 'could not open directory "log": No such file or directory',
        },
      },
    ]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("NOT RUN");
    expect(joinText(r)).toContain("logging_collector");
  });

  test("NOT RUN when pg_read_binary_file is denied after a successful listing", async () => {
    const db = fakeDb([
      listing(),
      dir,
      {
        match: /pg_read_binary_file/,
        error: { code: "42501", message: "permission denied for function pg_read_binary_file" },
      },
    ]);
    const r = await checkServerLog(db, {});
    expect(r.status).toBe("NOT RUN");
    expect(joinText(r)).toContain("GRANT EXECUTE ON FUNCTION pg_read_binary_file");
  });
});

// ---------------------------------------------------------------------------
// freeze progress (check 6)
// ---------------------------------------------------------------------------
describe("judgeFreeze (pure)", () => {
  const snap = (at: string, frozen: string, age: string, db = "app") => ({
    at,
    fingerprint: "sys1",
    databases: [{ datname: db, frozenXid: frozen, xidAge: age }],
  });
  const t0 = "2026-12-01T00:00:00.000Z";
  const t25h = new Date(Date.parse(t0) + 25 * 3600_000);
  const t2h = new Date(Date.parse(t0) + 2 * 3600_000);

  test("datfrozenxid advanced since the reference snapshot -> advanced", () => {
    const v = judgeFreeze({
      reference: snap(t0, "1000", "300000000"),
      current: snap(t25h.toISOString(), "5000", "250000000"),
      freezeMaxAge: 200_000_000,
    });
    expect(v[0]?.state).toBe("advanced");
    expect(v[0]?.advancedBy).toBe(4000);
  });

  test("unchanged while age is past autovacuum_freeze_max_age -> stuck", () => {
    const v = judgeFreeze({
      reference: snap(t0, "1000", "300000000"),
      current: snap(t25h.toISOString(), "1000", "300500000"),
      freezeMaxAge: 200_000_000,
    });
    expect(v[0]?.state).toBe("stuck");
  });

  test("unchanged while age is below autovacuum_freeze_max_age -> not due", () => {
    const v = judgeFreeze({
      reference: snap(t0, "1000", "100"),
      current: snap(t25h.toISOString(), "1000", "5000"),
      freezeMaxAge: 200_000_000,
    });
    expect(v[0]?.state).toBe("not-due");
  });

  test("xid wraparound of the 32-bit counter still counts as an advance", () => {
    const v = judgeFreeze({
      reference: snap(t0, "4294967290", "100"),
      current: snap(t25h.toISOString(), "10", "100"),
      freezeMaxAge: 200_000_000,
    });
    expect(v[0]?.state).toBe("advanced");
  });

  test("a database absent from the reference has no verdict", () => {
    const v = judgeFreeze({
      reference: snap(t0, "1", "1", "other"),
      current: snap(t2h.toISOString(), "1", "1"),
      freezeMaxAge: 200_000_000,
    });
    expect(v[0]?.state).toBe("new");
  });

  test("the minimum gap between snapshots is 24 hours", () => {
    expect(FREEZE_JUDGE_AFTER_MS).toBe(24 * 3600_000);
  });
});

describe("checkFreezeProgress", () => {
  const rules = (frozen: string, age: string, maxAge = "200000000"): FakeRule[] => [
    { match: /autovacuum_freeze_max_age/, rows: [{ setting: maxAge }] },
    { match: /pg_control_system/, rows: [{ system_identifier: "7000000000000000001" }] },
    {
      match: /datfrozenxid/,
      rows: [
        { datname: "app", frozen_xid: frozen, xid_age: age },
        { datname: "postgres", frozen_xid: "700", xid_age: "123" },
      ],
    },
  ];
  const t0 = new Date("2026-12-01T00:00:00.000Z");
  const later = (h: number) => new Date(t0.getTime() + h * 3600_000);

  test("first run records a timestamped snapshot and says it is a baseline", async () => {
    const outDir = tmp();
    const r = await checkFreezeProgress(fakeDb(rules("1000", "300000000")), {
      outDir,
      now: () => t0,
    });
    expect(r.status).toBe("OK");
    expect(joinText(r)).toContain("baseline");
    const file = join(outDir, "freeze-progress.json");
    expect(existsSync(file)).toBe(true);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.snapshots).toHaveLength(1);
    expect(stored.snapshots[0].at).toBe(t0.toISOString());
    expect(stored.snapshots[0].databases[0]).toEqual({
      datname: "app",
      frozenXid: "1000",
      xidAge: "300000000",
    });
  });

  test("a re-run 25 h later with datfrozenxid unchanged and age past the threshold FAILs", async () => {
    const outDir = tmp();
    await checkFreezeProgress(fakeDb(rules("1000", "300000000")), { outDir, now: () => t0 });
    const r = await checkFreezeProgress(fakeDb(rules("1000", "310000000")), {
      outDir,
      now: () => later(25),
    });
    expect(r.status).toBe("FAIL");
    expect(joinText(r)).toContain("app");
    expect(joinText(r)).toContain("not advanced");
  });

  test("a re-run 25 h later with datfrozenxid moved is OK and says by how much", async () => {
    const outDir = tmp();
    await checkFreezeProgress(fakeDb(rules("1000", "300000000")), { outDir, now: () => t0 });
    const r = await checkFreezeProgress(fakeDb(rules("9000", "100000")), {
      outDir,
      now: () => later(25),
    });
    expect(r.status).toBe("OK");
    expect(joinText(r)).toContain("advanced");
  });

  test("a re-run inside 24 h makes no judgement and says when to re-run", async () => {
    const outDir = tmp();
    await checkFreezeProgress(fakeDb(rules("1000", "300000000")), { outDir, now: () => t0 });
    const r = await checkFreezeProgress(fakeDb(rules("1000", "300000000")), {
      outDir,
      now: () => later(3),
    });
    expect(r.status).toBe("OK");
    expect(joinText(r)).toContain("24");
    const stored = JSON.parse(readFileSync(join(outDir, "freeze-progress.json"), "utf8"));
    expect(stored.snapshots).toHaveLength(2);
  });

  test("snapshots from a different cluster (system_identifier) are not compared", async () => {
    const outDir = tmp();
    writeFileSync(
      join(outDir, "freeze-progress.json"),
      JSON.stringify({
        version: 1,
        snapshots: [
          {
            at: t0.toISOString(),
            fingerprint: "someone-else",
            databases: [{ datname: "app", frozenXid: "1000", xidAge: "300000000" }],
          },
        ],
      }),
    );
    const r = await checkFreezeProgress(fakeDb(rules("1000", "310000000")), {
      outDir,
      now: () => later(30),
    });
    expect(r.status).toBe("OK");
    expect(joinText(r)).toContain("baseline");
  });

  test("an unwritable out dir is a WARN, the readings are still printed", async () => {
    const outDir = join(tmp(), "file-not-dir");
    writeFileSync(outDir, "x");
    const r = await checkFreezeProgress(fakeDb(rules("1000", "300")), { outDir, now: () => t0 });
    expect(r.status).toBe("WARN");
    expect(joinText(r)).toContain("app");
  });
});

// ---------------------------------------------------------------------------
// amcheck (check 1)
// ---------------------------------------------------------------------------
describe("checkAmcheck", () => {
  const installed: FakeRule = {
    match: /FROM pg_extension e/,
    rows: [{ schema: "public", version: "1.4" }],
  };
  const idx = (n: number, over: Record<string, unknown> = {}) => ({
    oid: String(16400 + n),
    schema: "public",
    name: `idx_${n}`,
    tbl: "t",
    bytes: String(8192 * (n + 1)),
    ...over,
  });
  const noHeap: FakeRule = { match: /amname = 'heap'/, rows: [] };

  test("NOT RUN with the install instruction when amcheck is absent; nothing is created", async () => {
    const db = fakeDb([{ match: /FROM pg_extension e/, rows: [] }]);
    const r = await checkAmcheck(db, {});
    expect(r.status).toBe("NOT RUN");
    const text = joinText(r);
    expect(text).toContain("CREATE EXTENSION amcheck");
    expect(text).toContain("--install-amcheck");
    expect(db.calls.some((c) => /CREATE EXTENSION/i.test(c.sql))).toBe(false);
  });

  test("--install-amcheck creates it, runs, and drops it again", async () => {
    const db = fakeDb([
      { match: /^CREATE EXTENSION amcheck/, rows: [] },
      {
        match: /FROM pg_extension e/,
        // absent until the CREATE has been issued
        rows: (_p, calls) =>
          calls.some((c) => /^CREATE EXTENSION amcheck/.test(c.sql))
            ? [{ schema: "public", version: "1.4" }]
            : [],
      },
      { match: /amname = 'btree'/, rows: [] },
    ]);
    const r = await checkAmcheck(db, { installAmcheck: true });
    const sqls = db.calls.map((c) => c.sql);
    const create = sqls.findIndex((s) => /^CREATE EXTENSION amcheck/.test(s));
    const drop = sqls.findIndex((s) => /^DROP EXTENSION amcheck/.test(s));
    expect(create).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(create);
    expect(joinText(r)).toContain("dropped");
  });

  test("--install-amcheck that the role may not run is NOT RUN and names the reason", async () => {
    const db = fakeDb([
      { match: /FROM pg_extension e/, rows: [] },
      {
        match: /^CREATE EXTENSION amcheck/,
        error: { code: "42501", message: 'permission denied to create extension "amcheck"' },
      },
    ]);
    const r = await checkAmcheck(db, { installAmcheck: true });
    expect(r.status).toBe("NOT RUN");
    expect(joinText(r)).toContain("superuser");
  });

  test("collects EVERY failing index instead of stopping at the first", async () => {
    // idx_0 and idx_2 fail; idx_1 is fine.
    const db = fakeDb([
      installed,
      noHeap,
      { match: /amname = 'btree'/, rows: [idx(0), idx(1), idx(2)] },
      {
        match: /bt_index_check\(/,
        rows: (params) => {
          const oid = String(params[0]);
          if (oid === "16400" || oid === "16402") {
            throw pgError(
              "XX002",
              `index "idx_${Number(oid) - 16400}" contains unexpected zero page at block 0`,
            );
          }
          return [{}];
        },
      },
    ]);
    const r = await checkAmcheck(db, {});
    expect(r.status).toBe("FAIL");
    const text = joinText(r);
    expect(text).toContain("public.idx_0");
    expect(text).toContain("public.idx_2");
    expect(text).not.toContain("public.idx_1:");
    expect(r.summary).toContain("2 of 3");
    expect(db.calls.filter((c) => /bt_index_check\(/.test(c.sql))).toHaveLength(3);
  });

  test("the index call is bt_index_check with heapallindexed => true, schema-qualified", async () => {
    const db = fakeDb([
      { match: /FROM pg_extension e/, rows: [{ schema: "extensions", version: "1.4" }] },
      noHeap,
      { match: /amname = 'btree'/, rows: [idx(0)] },
    ]);
    await checkAmcheck(db, {});
    const call = db.calls.find((c) => /bt_index_check\(/.test(c.sql));
    expect(call?.sql).toContain('"extensions".bt_index_check(');
    expect(call?.sql).toContain("heapallindexed => true");
  });

  test("Supabase-managed schemas are left out unless includeManaged", async () => {
    const rows = [idx(0), idx(1, { schema: "auth", name: "users_pkey" })];
    const mk = () => fakeDb([installed, noHeap, { match: /amname = 'btree'/, rows }]);
    const a = mk();
    await checkAmcheck(a, {});
    expect(a.calls.filter((c) => /bt_index_check\(/.test(c.sql))).toHaveLength(1);
    const b = mk();
    await checkAmcheck(b, { includeManaged: true });
    expect(b.calls.filter((c) => /bt_index_check\(/.test(c.sql))).toHaveLength(2);
  });

  test("time budget: stops between indexes, reports what was skipped, status WARN", async () => {
    let t = 0;
    const db = fakeDb([
      installed,
      noHeap,
      { match: /amname = 'btree'/, rows: [idx(0), idx(1), idx(2), idx(3)] },
      { match: /bt_index_check\(/, rows: [{}] },
    ]);
    const r = await checkAmcheck(db, {
      budgetMs: 1000,
      clock: () => {
        t += 400;
        return t;
      },
    });
    expect(r.status).toBe("WARN");
    const checked = db.calls.filter((c) => /bt_index_check\(/.test(c.sql)).length;
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThan(4);
    expect(joinText(r)).toContain("budget");
    expect(joinText(r)).toContain(`${4 - checked} skipped`);
  });

  test("a permission error on bt_index_check is NOT RUN, not a corruption FAIL", async () => {
    const db = fakeDb([
      installed,
      noHeap,
      { match: /amname = 'btree'/, rows: [idx(0), idx(1)] },
      {
        match: /bt_index_check\(/,
        error: { code: "42501", message: "permission denied for function bt_index_check" },
      },
    ]);
    const r = await checkAmcheck(db, {});
    expect(r.status).toBe("NOT RUN");
    expect(db.calls.filter((c) => /bt_index_check\(/.test(c.sql))).toHaveLength(1);
  });

  test("without --heap verify_heapam is not called and the result says so", async () => {
    const db = fakeDb([installed, { match: /amname = 'btree'/, rows: [idx(0)] }]);
    const r = await checkAmcheck(db, {});
    expect(r.status).toBe("OK");
    expect(db.calls.some((c) => /verify_heapam\(/.test(c.sql))).toBe(false);
    expect(joinText(r)).toContain("--heap");
  });

  test("--heap runs verify_heapam with check_toast and FAILs with the reported rows", async () => {
    const db = fakeDb([
      installed,
      { match: /amname = 'btree'/, rows: [] },
      {
        match: /amname = 'heap'/,
        rows: [{ oid: "16385", schema: "public", name: "docs", bytes: "8192" }],
      },
      {
        match: /verify_heapam\(/,
        rows: [
          { blkno: "3", offnum: 7, attnum: 2, msg: "toast value 9000 not found in toast table" },
          {
            blkno: "3",
            offnum: 8,
            attnum: null,
            msg: "xmin 12 precedes relation freeze threshold 0:100",
          },
        ],
      },
    ]);
    const r = await checkAmcheck(db, { heap: true });
    expect(r.status).toBe("FAIL");
    const call = db.calls.find((c) => /verify_heapam\(/.test(c.sql));
    expect(call?.sql).toContain("check_toast => true");
    expect(call?.sql).toContain('"public".verify_heapam(');
    const text = joinText(r);
    expect(text).toContain("public.docs");
    expect(text).toContain("toast value 9000 not found");
    expect(text).toContain("2 corruption");
  });

  test("--heap on a clean table is OK", async () => {
    const db = fakeDb([
      installed,
      { match: /amname = 'btree'/, rows: [] },
      { match: /amname = 'heap'/, rows: [{ oid: "1", schema: "public", name: "t", bytes: "1" }] },
      { match: /verify_heapam\(/, rows: [] },
    ]);
    const r = await checkAmcheck(db, { heap: true });
    expect(r.status).toBe("OK");
    expect(r.summary).toContain("verify_heapam");
  });
});

// ---------------------------------------------------------------------------
// aggregate
// ---------------------------------------------------------------------------
describe("summarizeIntegrity / runIntegrityChecks", () => {
  const res = (id: string, status: CheckResult["status"]): CheckResult => ({
    id,
    status,
    summary: id,
    details: [],
  });

  test("counts by status; only FAIL fails the gate", () => {
    const s = summarizeIntegrity([
      res("a", "OK"),
      res("b", "WARN"),
      res("c", "NOT RUN"),
      res("d", "FAIL"),
    ]);
    expect(s.counts).toEqual({ OK: 1, WARN: 1, "NOT RUN": 1, FAIL: 1 });
    expect(s.failed).toBe(true);
    expect(summarizeIntegrity([res("a", "OK"), res("b", "WARN"), res("c", "NOT RUN")]).failed).toBe(
      false,
    );
  });

  test("a check that throws unexpectedly is a FAIL (a gate that cannot evaluate must not pass)", async () => {
    const db = fakeDb([
      { match: /pg_sequences/, error: { code: "XX000", message: "boom" } },
      { match: /NOT i\.indisvalid/, rows: [] },
    ]);
    const report = await runIntegrityChecks(db, { outDir: tmp(), now: () => new Date() });
    const seq = report.results.find((r) => r.id === "sequences");
    expect(seq?.status).toBe("FAIL");
    expect(seq?.summary).toContain("boom");
    expect(report.failed).toBe(true);
  });

  test("runs all six checks in order", async () => {
    const report = await runIntegrityChecks(fakeDb([]), { outDir: tmp(), now: () => new Date() });
    expect(report.results.map((r) => r.id)).toEqual([
      "amcheck",
      "sequences",
      "invalid-indexes",
      "collation",
      "server-log",
      "freeze",
    ]);
  });
});
