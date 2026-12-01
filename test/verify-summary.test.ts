import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { summarizeTables } from "../src/upgrade/verify.ts";

const REPO_ROOT = join(import.meta.dir, "..");

const report = (table: string, sourceRows: number, targetRows: number, mismatched: number[]) => ({
  table,
  mode: "chunked" as const,
  buckets: 256,
  sourceRows,
  targetRows,
  mismatchedBuckets: mismatched,
  examples: [],
  match: mismatched.length === 0,
});

describe("summarizeTables (work-pgmig#25 item 4: end-of-run per-table summary)", () => {
  test("one row per table with counts, plus tables missing on the upgraded cluster", () => {
    const s = summarizeTables({
      reports: [report("public.users", 5, 5, []), report("public.orders", 2, 2, [0, 7])],
      missingOnTarget: ["public.logs"],
    });
    expect(s.identical).toBe(1);
    expect(s.differ).toBe(1);
    expect(s.missing).toBe(1);
    expect(s.rows.map((r) => r.status)).toEqual(["OK", "DIFF", "MISSING"]);
    expect(s.rows[0]?.text).toBe("OK       public.users  src=5 tgt=5");
    expect(s.rows[1]?.text).toBe("DIFF     public.orders  src=2 tgt=2 mismatched buckets=2");
    expect(s.rows[2]?.text).toBe("MISSING  public.logs  only on the pre-upgrade copy");
    expect(s.headline).toBe("3 tables: 1 identical, 1 differ, 1 missing on the upgraded cluster");
  });

  test("a row-count difference is DIFF even when no bucket mismatch is listed", () => {
    const s = summarizeTables({ reports: [report("public.t", 3, 2, [])], missingOnTarget: [] });
    expect(s.rows[0]?.status).toBe("DIFF");
  });

  test("no reports and nothing missing -> empty summary, no rows", () => {
    const s = summarizeTables({ reports: [], missingOnTarget: [] });
    expect(s.rows).toEqual([]);
    expect(s.headline).toBe("0 tables: 0 identical, 0 differ, 0 missing on the upgraded cluster");
  });
});

describe("upgradeVerify prints the per-table summary at the end", () => {
  test("summary follows the checks, names every table and the report path", async () => {
    // Own process via `bun run`: assertions are on the log text and exit code,
    // never on bun test's "(pass)" lines (which agent environments hide).
    const proc = Bun.spawn(
      [process.execPath, "run", join(REPO_ROOT, "test/support/verify-summary.fixture.ts")],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(out).toContain("RESULT ok=false");
    // stdout: the step header and the identical table
    expect(out).toContain("upgrade verify: per-table summary");
    expect(out).toContain("3 tables: 1 identical, 1 differ, 1 missing on the upgraded cluster");
    expect(out).toContain("OK       public.users  src=5 tgt=5");
    expect(out).toMatch(/reconcile report: \S+reconcile-\d+\.json/);
    expect(out).toContain("docker run --rm");
    // stderr: failing rows and the verdict
    expect(err).toContain("DIFF     public.orders  src=2 tgt=2 mismatched buckets=1");
    expect(err).toContain("MISSING  public.logs  only on the pre-upgrade copy");
    expect(err).toContain("VERIFY FAILED");
  });
});
