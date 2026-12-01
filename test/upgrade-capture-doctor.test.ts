import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDoctorGate, upgradeCapture } from "../src/upgrade/capture.ts";
import { mockDb } from "./support/card24-mockdb.ts";

// work-pgmig#25 item 6: the doctor is a step of the upgrade flow (capture), not
// only a separate command. Blockers stop the capture before anything is dumped;
// --skip-doctor is the explicit opt-out.

const VERSION = /SHOW server_version/;
const SIZE = /pg_database_size/;
const SLOTS = /pg_replication_slots/;

/** mockDb that also records every SQL string it was asked. */
function spyDb(responses: Parameters<typeof mockDb>[0]) {
  const db = mockDb(responses);
  const seen: string[] = [];
  const unsafe = db.unsafe.bind(db) as (sql: string, params?: unknown[]) => Promise<unknown>;
  (db as unknown as { unsafe: typeof unsafe }).unsafe = (sql, params) => {
    seen.push(sql);
    return unsafe(sql, params);
  };
  return { db, seen };
}

const URL = "postgresql://postgres:pw@localhost:5432/postgres";
const clean = [
  { match: VERSION, rows: [{ server_version: "15.8" }] },
  { match: SIZE, rows: [{ bytes: "1000", user_objects: 3 }] },
];
const blocked = [
  ...clean,
  {
    match: SLOTS,
    rows: [{ slot_name: "sub1", database: "postgres", active: false, temporary: false }],
  },
];

describe("captureDoctorGate", () => {
  test("--skip-doctor: proceeds and never queries the source", async () => {
    const { db, seen } = spyDb(blocked);
    const r = await captureDoctorGate(db, URL, { to: 17, skipDoctor: true });
    expect(r.proceed).toBe(true);
    expect(r.report).toBeUndefined();
    expect(seen).toEqual([]);
  });

  test("clean source: doctor runs and capture may proceed", async () => {
    const { db, seen } = spyDb(clean);
    const r = await captureDoctorGate(db, URL, { to: 17 });
    expect(r.proceed).toBe(true);
    expect(r.report?.fail).toBe(0);
    expect(seen.some((s) => VERSION.test(s))).toBe(true);
  });

  test("a hard blocker (permanent logical slot) stops the capture", async () => {
    const { db } = spyDb(blocked);
    const r = await captureDoctorGate(db, URL, { to: 17 });
    expect(r.proceed).toBe(false);
    expect(r.report?.fail).toBe(1);
  });

  test("target not newer than the source is a blocker", async () => {
    const { db } = spyDb([{ match: VERSION, rows: [{ server_version: "17.2" }] }]);
    const r = await captureDoctorGate(db, URL, { to: 17 });
    expect(r.proceed).toBe(false);
  });
});

describe("upgradeCapture runs the doctor before dumping", () => {
  test("blocked source: ok=false and nothing is written to the out dir", async () => {
    const outDir = join(mkdtempSync(join(tmpdir(), "pgmig-capdoc-")), "capture");
    const { db } = spyDb(blocked);
    const r = await upgradeCapture(db, URL, { outDir, maxCaptureGb: 10, force: false, to: 17 });
    expect(r.ok).toBe(false);
    expect(r.manifestPath).toBe("");
    expect(existsSync(outDir)).toBe(false);
  });
});
