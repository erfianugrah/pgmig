import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { connect, type Db } from "../src/db.ts";
import { checkSlotRetention, measureWalRate, readSlotCap } from "../src/steps/slot-retention.ts";
import { createErrorCounterReader, pickErrorColumns } from "../src/steps/subscription-stats.ts";

/**
 * LIVE tier for the slot-retention and subscription-stats reads (work-pgmig#36): runs every SQL
 * statement of slot-retention.ts and subscription-stats.ts against a real server, so a catalog
 * or column change between majors fails here (the fake-Db unit tests cannot see one). Skipped
 * unless TEST_SOURCE_DB_URL + TEST_TARGET_DB_URL are set (see integration.test.ts header); both
 * may point at the same throwaway server, since nothing here replicates. Run it once per major:
 *
 *   docker run -d -p 55432:5432 -e POSTGRES_PASSWORD=pw postgres:19-alpine
 *   TEST_SOURCE_DB_URL=postgresql://postgres:pw@localhost:55432/postgres \
 *   TEST_TARGET_DB_URL=postgresql://postgres:pw@localhost:55432/postgres \
 *   bun test test/slot-retention.integration.test.ts
 *
 * ALTER SYSTEM changes max_slot_wal_keep_size and the test resets it afterwards.
 */
const HAVE_DBS = Boolean(process.env.TEST_SOURCE_DB_URL && process.env.TEST_TARGET_DB_URL);
const d = HAVE_DBS ? describe : describe.skip;

const SUB = "pgmig_itest_retention_sub";

let source: Db;
let target: Db;
let close: () => Promise<void>;

const cfg = (watchdogMb: number) =>
  ConfigSchema.parse({
    source: { ref: "a".repeat(20) },
    target: { ref: "b".repeat(20) },
    replication: { tables: ["public.t"], slot: "pgmig_itest_retention_slot" },
    reconcile: { tables: [{ name: "public.t" }] },
    watchdog: { maxRetainedWalMb: watchdogMb },
  });

/** ALTER SYSTEM to `mb` (-1 = unlimited), reload, and wait for this backend to see it. */
const setCap = async (mb: number) => {
  await source.unsafe(`ALTER SYSTEM SET max_slot_wal_keep_size = ${mb}`);
  await source.unsafe("SELECT pg_reload_conf()");
  for (let i = 0; i < 50; i++) {
    const [r] = await source.unsafe(
      "SELECT setting FROM pg_settings WHERE name = 'max_slot_wal_keep_size'",
    );
    if (r?.setting === String(mb)) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`max_slot_wal_keep_size did not become ${mb}`);
};

d("slot retention and subscription stats against a live server", () => {
  beforeAll(async () => {
    const c = connect({
      SOURCE_DB_URL: process.env.TEST_SOURCE_DB_URL as string,
      TARGET_DB_URL: process.env.TEST_TARGET_DB_URL as string,
    } as never);
    source = c.source;
    target = c.target;
    close = c.close;
  });

  afterAll(async () => {
    await source.unsafe("ALTER SYSTEM RESET max_slot_wal_keep_size");
    await source.unsafe("SELECT pg_reload_conf()");
    await target.unsafe(`ALTER SUBSCRIPTION ${SUB} SET (slot_name = NONE)`).catch(() => {});
    await target.unsafe(`DROP SUBSCRIPTION IF EXISTS ${SUB}`).catch(() => {});
    await close();
  });

  test("readSlotCap reads a limit in megabytes and the unlimited default", async () => {
    await setCap(512);
    expect(await readSlotCap(source)).toEqual({ kind: "limited", mb: 512 });
    await setCap(1024);
    expect(await readSlotCap(source)).toEqual({ kind: "limited", mb: 1024 });
    await setCap(-1);
    expect(await readSlotCap(source)).toEqual({ kind: "unlimited" });
  });

  test("measureWalRate reads a positive rate while WAL is being written", async () => {
    await source.unsafe("CREATE TABLE IF NOT EXISTS pgmig_itest_wal (i int, pad text)");
    let stop = false;
    const writer = (async () => {
      while (!stop) {
        await source.unsafe(
          "INSERT INTO pgmig_itest_wal SELECT g, repeat('x', 200) FROM generate_series(1, 2000) g",
        );
      }
    })();
    try {
      const rate = await measureWalRate(source, { sampleMs: 1500 });
      expect(rate).not.toBeNull();
      expect(rate?.bps ?? 0).toBeGreaterThan(0);
    } finally {
      stop = true;
      await writer;
      await source.unsafe("DROP TABLE IF EXISTS pgmig_itest_wal");
    }
  }, 30_000);

  test("checkSlotRetention warns when the watchdog is at or above a finite cap", async () => {
    await setCap(512);
    const out: { level: string; msg: string }[] = [];
    const sink = {
      ok: (msg: string) => out.push({ level: "ok", msg }),
      warn: (msg: string) => out.push({ level: "warn", msg }),
    };
    await checkSlotRetention(source, cfg(2048), sink, { sampleMs: 300 });
    expect(out).toHaveLength(1);
    expect(out[0]?.level).toBe("warn");
    expect(out[0]?.msg).toContain("max_slot_wal_keep_size=512MB");

    out.length = 0;
    await checkSlotRetention(source, cfg(256), sink, { sampleMs: 300 });
    expect(out[0]?.level).toBe("ok");
  }, 30_000);

  test("the error-counter columns on this server match the catalog and read as 0", async () => {
    await target.unsafe(`DROP SUBSCRIPTION IF EXISTS ${SUB}`).catch(() => {});
    // connect = false: no connection and no slot, only the catalog row and its stats entry.
    await target.unsafe(
      `CREATE SUBSCRIPTION ${SUB} CONNECTION 'host=127.0.0.1 port=1 dbname=none' PUBLICATION pgmig_itest_pub WITH (connect = false)`,
    );
    const cols = (
      await target.unsafe(
        `SELECT attname FROM pg_attribute
         WHERE attrelid = 'pg_catalog.pg_stat_subscription_stats'::regclass AND attnum > 0 AND NOT attisdropped`,
      )
    ).map((r) => String(r.attname));
    const [v] = await target.unsafe("SHOW server_version_num");
    const major = Math.floor(Number(v?.server_version_num) / 10_000);
    const picked = pickErrorColumns(cols);
    expect(picked.apply).toBe("apply_error_count");
    // PG15-18 name it sync_error_count; PG19 renamed it (postgres commit 3edaf29).
    expect(picked.sync).toBe(major >= 19 ? "sync_table_error_count" : "sync_error_count");

    const warnings: string[] = [];
    const reader = createErrorCounterReader(target, SUB, {
      warn: (m) => warnings.push(m),
      detail: () => {},
    });
    expect(await reader.read()).toEqual({ apply: 0, sync: 0 });
    expect(warnings).toEqual([]);
  });
});
