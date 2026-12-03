import { describe, expect, test } from "bun:test";
import { type Config, ConfigSchema, type Secrets, SecretsSchema } from "../src/config.ts";
import type { Db } from "../src/db.ts";

// work-pgmig#34: replicate refuses copyData: false unless the operator asserts the target
// already equals the source. A recording fake Db stands in for both sides: every query
// returns no rows, so replicate walks the create-everything path and the SQL it issues is
// the observable.
//
// engine.test.ts replaces src/steps/replicate.ts process-wide with a spy (bun's mock.module
// persists across test files), so the real module is loaded under a distinct specifier.
const realReplicate = "../src/steps/replicate.ts?real-copydata";
const { replicate } = (await import(realReplicate)) as typeof import("../src/steps/replicate.ts");

function recordingDb(calls: string[]): Db {
  const tag = (strings: TemplateStringsArray) => {
    calls.push(strings.join("?").replace(/\s+/g, " ").trim());
    return Promise.resolve([]);
  };
  const unsafe = (sql: string) => {
    calls.push(sql.replace(/\s+/g, " ").trim());
    return Promise.resolve([]);
  };
  const reserve = () => Promise.resolve({ unsafe, release: () => {} });
  return Object.assign(tag, { unsafe, reserve }) as unknown as Db;
}

function replCfg(copyData: boolean): Config {
  return ConfigSchema.parse({
    source: { ref: "a".repeat(20) },
    target: { ref: "b".repeat(20) },
    replication: {
      tables: ["public.t"],
      publication: "p",
      slot: "s",
      subscription: "sub",
      copyData,
    },
    reconcile: { tables: [{ name: "public.t" }] },
    watchdog: { maxRetainedWalMb: 1000, pollIntervalSec: 1, syncTimeoutMin: 1 },
  });
}

const secrets: Secrets = SecretsSchema.parse({
  SOURCE_DB_URL: "postgresql://u:p@localhost:5432/db",
  TARGET_DB_URL: "postgresql://u:p@localhost:5433/db",
});

const subscriptionSql = (calls: string[]) =>
  calls.find((c) => c.startsWith("CREATE SUBSCRIPTION")) ?? "";

describe("replicate: copyData false guard (work-pgmig#34)", () => {
  test("refuses before touching either database", async () => {
    const calls: string[] = [];
    const db = recordingDb(calls);
    await expect(replicate(db, db, replCfg(false), secrets)).rejects.toThrow(
      /replication\.copyData is false.*--confirm-target-aligned/s,
    );
    expect(calls).toEqual([]); // no publication, slot or subscription was created
  });

  test("an explicit confirmTargetAligned: false is refused the same way", async () => {
    const calls: string[] = [];
    const db = recordingDb(calls);
    await expect(
      replicate(db, db, replCfg(false), secrets, { confirmTargetAligned: false }),
    ).rejects.toThrow(/--confirm-target-aligned/);
    expect(calls).toEqual([]);
  });

  test("with the assertion it creates the slot and a copy_data=false subscription, unchanged", async () => {
    const calls: string[] = [];
    const db = recordingDb(calls);
    await replicate(db, db, replCfg(false), secrets, { confirmTargetAligned: true });
    expect(calls.some((c) => c.includes("pg_create_logical_replication_slot"))).toBe(true);
    expect(subscriptionSql(calls)).toContain(
      "copy_data = false, create_slot = false, slot_name = 's'",
    );
  });

  test("copyData true (default path) needs no assertion and still copies", async () => {
    const calls: string[] = [];
    const db = recordingDb(calls);
    await replicate(db, db, replCfg(true), secrets);
    expect(subscriptionSql(calls)).toContain(
      "copy_data = true, create_slot = false, slot_name = 's'",
    );
  });

  test("the assertion changes nothing when copyData is true", async () => {
    const calls: string[] = [];
    const db = recordingDb(calls);
    await replicate(db, db, replCfg(true), secrets, { confirmTargetAligned: true });
    expect(subscriptionSql(calls)).toContain("copy_data = true");
  });
});
