import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { dumpDataCmd, restoreDataCmd } from "../src/upgrade/capture.ts";
import {
  DEFAULT_DOWNTIME_OPTS,
  deprecatedOnTarget,
  estimateUpgradeDowntime,
  extrapolateProdDowntime,
  filterGrantsForLab,
  filterManagedTables,
  partitionRegTypeColumns,
  preUpgradeChecklist,
  renderEstimate,
  renderTail,
  resolveCopyMBps,
  resolveTailMbitPerSec,
  SUPABASE_POSTGRES_IMAGES,
  stripUnsupportedExtensions,
} from "../src/upgrade/kb.ts";
import {
  labContainerName,
  labImageTag,
  labUrls,
  median,
  oldContainerName,
} from "../src/upgrade/lab.ts";

describe("deprecatedOnTarget", () => {
  test("flags PG17-deprecated extensions", () => {
    const hits = deprecatedOnTarget(["pgjwt", "plv8", "pgcrypto"], 17);
    expect(hits.map((h) => h.extname)).toEqual(["pgjwt", "plv8"]);
    expect(hits.find((h) => h.extname === "pgjwt")?.note).toContain("sign()/verify()");
  });

  test("PG15 target deprecates nothing in the KB", () => {
    expect(deprecatedOnTarget(["pgjwt", "plv8", "timescaledb"], 15)).toEqual([]);
  });

  test("unknown target major -> empty", () => {
    expect(deprecatedOnTarget(["pgjwt"], 99)).toEqual([]);
  });
});

describe("estimateUpgradeDowntime", () => {
  test("1 GB at the default 100 MB/s copies in ~10 s", () => {
    const e = estimateUpgradeDowntime(1_000_000_000);
    expect(e.dataCopySec).toBeCloseTo(10, 5);
    expect(e.assumptions.join(" ")).toContain("~100 MB/s");
  });

  test("2 GiB at 100 MB/s: copy ~21.5s, low bound dominated by fixed overhead", () => {
    const e = estimateUpgradeDowntime(2 * 1_073_741_824);
    expect(e.dataCopySec).toBeCloseTo(21.47, 1);
    expect(e.totalSecLow).toBe(Math.ceil(21.47483648 + 900));
    expect(e.totalSecHigh).toBeGreaterThan(e.totalSecLow);
  });

  test("custom overhead + throughput flow through", () => {
    const e = estimateUpgradeDowntime(1_000_000_000, { copyMBps: 1000, fixedOverheadSec: 60 });
    expect(e.dataCopySec).toBeCloseTo(1, 5);
    expect(e.totalSecLow).toBe(61);
    expect(e.assumptions.join(" ")).toContain("1000 MB/s");
  });

  test("an explicit undefined in opts keeps the default", () => {
    const e = estimateUpgradeDowntime(1_000_000_000, {
      copyMBps: undefined,
      fixedOverheadSec: undefined,
    });
    expect(e.dataCopySec).toBeCloseTo(10, 5);
    expect(e.fixedOverheadSec).toBe(900);
  });

  test("NaN / zero / negative throughput is an error, not ~NaN min or Infinity", () => {
    for (const copyMBps of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      expect(() => estimateUpgradeDowntime(1_000_000_000, { copyMBps })).toThrow(/copy throughput/);
    }
  });

  test("renderEstimate renders a minute range", () => {
    const e = estimateUpgradeDowntime(2 * 1_073_741_824);
    expect(renderEstimate(e)).toMatch(/^~\d+-\d+ min$/);
  });
});

describe("extrapolateProdDowntime", () => {
  test("scales the lab-measured upgrade linearly and adds fixed overhead", () => {
    const e = extrapolateProdDowntime(10, 1_073_741_824, 2 * 1_073_741_824);
    expect(e.dataCopySec).toBe(20);
    expect(e.totalSecLow).toBe(920);
    expect(e.totalSecHigh).toBe(Math.ceil(30 + 1125));
  });

  test("zero lab bytes -> scale 1 (no divide-by-zero)", () => {
    const e = extrapolateProdDowntime(10, 0, 5 * 1_073_741_824);
    expect(e.dataCopySec).toBe(10);
  });
});

describe("filterManagedTables", () => {
  test("drops managed schemas, keeps user schemas", () => {
    const out = filterManagedTables(
      ["public.documents", "auth.users", "storage.objects", "app.things"],
      ["auth", "storage", "realtime"],
    );
    expect(out).toEqual(["public.documents", "app.things"]);
  });
});

describe("partitionRegTypeColumns", () => {
  test("splits platform-managed reg* columns from user ones", () => {
    const { user, managed } = partitionRegTypeColumns(
      [
        { schema: "realtime", table: "subscription", column: "entity", type: "regclass" },
        { schema: "public", table: "t", column: "c", type: "regtype" },
      ],
      ["realtime", "auth"],
    );
    expect(user.map((c) => c.table)).toEqual(["t"]);
    expect(managed.map((c) => c.table)).toEqual(["subscription"]);
  });
});

describe("stripUnsupportedExtensions", () => {
  test("drops CREATE/COMMENT ON EXTENSION for non-lab extensions, keeps contrib", () => {
    const input = [
      'CREATE EXTENSION IF NOT EXISTS "pg_net" WITH SCHEMA "extensions";',
      "COMMENT ON EXTENSION \"pg_net\" IS 'x';",
      'CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";',
      'CREATE EXTENSION IF NOT EXISTS "pgjwt" WITH SCHEMA "extensions";',
      'CREATE TABLE "public"."t" ("id" int);',
    ].join("\n");
    const { sql, skipped } = stripUnsupportedExtensions(input);
    expect(skipped).toEqual(["pg_net", "pgjwt"]);
    expect(sql).toContain("pgcrypto");
    expect(sql).toContain('CREATE TABLE "public"."t"');
    expect(sql).not.toContain("pg_net");
    expect(sql).not.toContain("pgjwt");
  });

  test("supabase_vault + pg_graphql are stripped; unquoted names work", () => {
    const { skipped } = stripUnsupportedExtensions(
      "CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;\n" +
        "COMMENT ON EXTENSION pg_graphql IS 'g';",
    );
    expect(skipped).toEqual(["pg_graphql", "supabase_vault"]);
  });
});

describe("preUpgradeChecklist", () => {
  test("core items are provider-agnostic and grounded", () => {
    const core = preUpgradeChecklist("generic").join("\n");
    expect(core).toContain("read replicas");
    expect(core).toContain("logical replication slots");
    expect(core).toContain("reg* columns");
    expect(core).toContain("scram-sha-256");
    expect(core).toContain("cron.job_run_details");
  });

  test("supabase adds platform-specific items", () => {
    const supa = preUpgradeChecklist("supabase");
    expect(supa.length).toBeGreaterThan(preUpgradeChecklist("generic").length);
    expect(supa.join("\n")).toContain("right-sizes the disk");
  });
});

describe("median", () => {
  test("odd + even + empty", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe("lab naming + urls", () => {
  test("deterministic names per major pair", () => {
    expect(oldContainerName(15)).toBe("pgmig-pgup-old-15");
    expect(labContainerName(15, 17)).toBe("pgmig-pgup-lab-15-17");
    expect(labImageTag(15, 17)).toBe("pgmig-pgupgrade:15-17");
    expect(labImageTag(15, 17, "supabase")).toBe("pgmig-pgupgrade-sb:15-17");
    expect(labUrls().source).toContain(":55440/");
    expect(labUrls().target).toContain(":55441/");
  });
});

describe("filterGrantsForLab", () => {
  test("comments out grants OF reserved roles, keeps everything else", () => {
    const input = [
      'GRANT "anon" TO "my_app_role" GRANTED BY "postgres";',
      'GRANT "my_app_role" TO "other_role";',
      'CREATE ROLE "my_app_role";',
    ].join("\n");
    const out = filterGrantsForLab(input, ["anon", "authenticated"]);
    expect(out).toContain('-- GRANT "anon" TO "my_app_role"');
    expect(out).toContain('GRANT "my_app_role" TO "other_role";');
    expect(out).toContain('CREATE ROLE "my_app_role";');
  });

  test("empty reserved list is a no-op", () => {
    expect(filterGrantsForLab("GRANT x TO y;", [])).toBe("GRANT x TO y;");
  });
});

describe("supabase lab images", () => {
  test("default supabase/postgres tags exist for the 15->17 path", () => {
    expect(SUPABASE_POSTGRES_IMAGES[15]).toContain("supabase/postgres:15");
    expect(SUPABASE_POSTGRES_IMAGES[17]).toContain("supabase/postgres:17");
  });
});

describe("capture command builders", () => {
  test("dumpDataCmd excludes managed schemas and keeps hygiene flags", () => {
    const cmd = dumpDataCmd("postgres://u:p@h:5432/db", "data.sql", ["auth", "storage"]).join(" ");
    expect(cmd).toContain("--data-only");
    expect(cmd).toContain("--no-owner");
    expect(cmd).toContain("--exclude-schema=auth");
    expect(cmd).toContain("--exclude-schema=storage");
    expect(cmd).not.toContain("--schema-only");
  });

  test("restoreDataCmd defers FK enforcement in the same session", () => {
    const cmd = restoreDataCmd("postgres://u:p@h:5432/db", "data.sql");
    expect(cmd.join(" ")).toContain("session_replication_role = replica");
    // -c must come before -f so the SET applies to the file load
    expect(cmd.indexOf("--command")).toBeLessThan(cmd.indexOf("-f"));
  });
});

describe("upgrade verify synthetic config", () => {
  test("ConfigSchema.parse fills defaults for a minimal verify config", () => {
    const cfg = ConfigSchema.parse({
      source: { ref: "upgrade-verify-src" },
      target: { ref: "upgrade-verify-tgt" },
      replication: { tables: ["public._placeholder"] },
      reconcile: { tables: [{ name: "public.documents" }] },
      watchdog: {},
    });
    expect(cfg.source.engine).toBe("postgres");
    expect(cfg.reconcile.tables[0]?.name).toBe("public.documents");
    expect(cfg.replication.copyData).toBe(true);
    // maxRetainedWalMb stays unset on purpose: the watchdog resolves it at run time (work-pgmig#38).
    expect(cfg.watchdog.pollIntervalSec).toBeGreaterThan(0);
  });
});

describe("card13: client-visible downtime vs post-upgrade tail", () => {
  const GB = 1_000_000_000;

  test("card13: the tail at 100 Mbit/s is ~80 s per GB (2026-11-09 3.65 GB run)", () => {
    const e = estimateUpgradeDowntime(3.65 * GB);
    expect(e.tailSecLow / 3.65).toBeCloseTo(80, -1);
    expect(e.tailSecHigh).toBeGreaterThan(e.tailSecLow);
  });

  test("card13: the tail is not added to the client-visible window", () => {
    const base = estimateUpgradeDowntime(3.65 * GB);
    expect(base.totalSecLow).toBe(Math.ceil(base.dataCopySec + 900));
    const slowTail = estimateUpgradeDowntime(3.65 * GB, { tailMbitPerSec: 10 });
    expect(slowTail.totalSecLow).toBe(base.totalSecLow);
    expect(slowTail.totalSecHigh).toBe(base.totalSecHigh);
    expect(slowTail.tailSecLow).toBe(base.tailSecLow * 10);
  });

  test("card13: the client-visible window barely grows with size; the tail does", () => {
    const small = estimateUpgradeDowntime(0.06 * GB);
    const large = estimateUpgradeDowntime(3.65 * GB);
    const windowGrowth = large.totalSecLow - small.totalSecLow;
    const tailGrowth = large.tailSecLow - small.tailSecLow;
    expect(tailGrowth).toBeGreaterThan(windowGrowth);
  });

  test("card13: assumptions label the copy as client-visible and the tail as separate", () => {
    const text = estimateUpgradeDowntime(GB).assumptions.join(" ");
    expect(text).toContain("client-visible data-upgrade copy ~100 MB/s");
    expect(text).toContain("post-upgrade tail ~100 Mbit/s (~80 s/GB)");
    expect(text).toContain("NOT in the client-visible window");
  });

  test("card13: renderTail renders a minute range and is separate from renderEstimate", () => {
    const e = estimateUpgradeDowntime(3.65 * GB);
    expect(renderTail(e)).toMatch(/^~\d+(-\d+)? min$/);
    expect(renderEstimate(e)).not.toBe(renderTail(e));
  });

  test("card13: --tail-mbit-per-sec defaults to 100 and validates like the copy flag", () => {
    expect(resolveTailMbitPerSec(undefined)).toBe(100);
    expect(resolveTailMbitPerSec("250")).toBe(250);
    expect(() => resolveTailMbitPerSec("abc")).toThrow(/--tail-mbit-per-sec/);
    expect(() => resolveTailMbitPerSec("0")).toThrow(/--tail-mbit-per-sec/);
    expect(() => estimateUpgradeDowntime(GB, { tailMbitPerSec: -1 })).toThrow(/tail throughput/);
  });

  test("card13: prod extrapolation carries the tail for the prod size", () => {
    const e = extrapolateProdDowntime(10, GB, 100 * GB);
    expect(e.tailSecLow).toBe(8000);
    expect(e.totalSecLow).toBe(Math.ceil(1000 + 900));
  });
});

describe("downtime defaults", () => {
  test("grounded in the Supabase platform guide (GP3 ~100 MB/s, ~15 min fixed)", () => {
    expect(DEFAULT_DOWNTIME_OPTS.copyMBps).toBe(100);
    expect(DEFAULT_DOWNTIME_OPTS.fixedOverheadSec).toBe(900);
  });
});

describe("resolveCopyMBps (CLI flags)", () => {
  test("no flag -> default 100 MB/s, no deprecation note", () => {
    expect(resolveCopyMBps({})).toEqual({ copyMBps: 100 });
  });

  test("--copy-mb-per-sec is megabytes/s as given", () => {
    expect(resolveCopyMBps({ copyMbPerSec: "250" })).toEqual({ copyMBps: 250 });
  });

  test("deprecated --copy-mbps means megabits/s: value / 8, with a one-line note", () => {
    const r = resolveCopyMBps({ copyMbps: "800" });
    expect(r.copyMBps).toBe(100);
    expect(r.deprecation).toMatch(/--copy-mbps.*deprecated.*--copy-mb-per-sec 100/);
    expect(r.deprecation).not.toContain("\n");
  });

  test("garbage / non-positive values are rejected naming the flag", () => {
    expect(() => resolveCopyMBps({ copyMbPerSec: "abc" })).toThrow(/--copy-mb-per-sec/);
    expect(() => resolveCopyMBps({ copyMbPerSec: "0" })).toThrow(/--copy-mb-per-sec/);
    expect(() => resolveCopyMBps({ copyMbps: "-8" })).toThrow(/--copy-mbps/);
  });

  test("passing both flags is ambiguous -> error", () => {
    expect(() => resolveCopyMBps({ copyMbPerSec: "100", copyMbps: "800" })).toThrow(/both/);
  });
});
