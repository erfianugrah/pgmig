import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");

async function run(args: string[]) {
  // Own process via `bun run`: assertions are on the log text and exit code,
  // never on bun test's "(pass)" lines (which agent environments hide).
  const proc = Bun.spawn([process.execPath, "run", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}
const fixture = (scenario: string) =>
  run([join(REPO_ROOT, "test/support/verify-integrity.fixture.ts"), scenario]);

describe("upgradeVerify --integrity wiring (work-pgmig#30)", () => {
  test("clean target: PASSED, one line per check, NOT RUN checks are called out", async () => {
    const r = await fixture("clean");
    expect(r.code).toBe(0);
    expect(r.out).toContain("RESULT ok=true");
    expect(r.out).toContain("post-upgrade integrity gate");
    expect(r.out).toMatch(/OK +amcheck: 1 btree index verified/);
    expect(r.out).toMatch(/OK +sequences: 1 owned sequence/);
    expect(r.out).toMatch(/OK +invalid-indexes:/);
    expect(r.out).toMatch(/OK +collation:/);
    expect(r.out).toMatch(/NOT RUN +server-log:/);
    expect(r.out).toMatch(/OK +freeze: baseline snapshot recorded/);
    expect(r.out).toContain("integrity: 5 OK, 0 WARN, 1 NOT RUN, 0 FAIL");
    expect(r.out).toContain("integrity gate is incomplete: server-log did not run");
    expect(r.out).toContain("VERIFY PASSED");
    // per-table summary still ends the run
    expect(r.out.indexOf("per-table summary")).toBeGreaterThan(r.out.indexOf("integrity gate"));
    const dir = /outDir=(\S+)/.exec(r.out)?.[1] ?? "";
    expect(existsSync(join(dir, "freeze-progress.json"))).toBe(true);
    const report = readdirSync(dir).find((f) => /^integrity-\d+\.json$/.test(f));
    expect(report).toBeDefined();
    const parsed = JSON.parse(readFileSync(join(dir, report as string), "utf8"));
    expect(parsed.failed).toBe(false);
    expect(parsed.results).toHaveLength(6);
  });

  test("a sequence behind its table makes verify FAIL (exit semantics: ok=false)", async () => {
    const r = await fixture("seqbehind");
    expect(r.out).toContain("RESULT ok=false");
    expect(r.err).toMatch(/FAIL +sequences: 1 of 1 owned sequence behind/);
    expect(r.err).toContain("VERIFY FAILED");
    expect(r.out).toContain("integrity: 4 OK, 0 WARN, 1 NOT RUN, 1 FAIL");
  });

  test("reconcile aborting on a damaged row still runs the gate and fails verify", async () => {
    const r = await fixture("abort");
    expect(r.out).toContain("RESULT ok=false");
    expect(r.err).toContain("reconcile aborted: unexpected chunk number 2");
    expect(r.out).toMatch(/OK +amcheck: 1 btree index verified/);
    expect(r.out).toContain("integrity: 5 OK, 0 WARN, 1 NOT RUN, 0 FAIL");
    expect(r.err).toContain("VERIFY FAILED");
  });

  test("without the gate a reconcile error still propagates unchanged", async () => {
    const r = await fixture("abortoff");
    expect(r.out).toContain("THROWN unexpected chunk number 2");
    expect(r.out).not.toContain("integrity gate");
  });

  test("without the integrity option the gate does not run", async () => {
    const r = await fixture("off");
    expect(r.out).toContain("RESULT ok=true");
    expect(r.out).not.toContain("integrity gate");
    expect(r.out).not.toContain("freeze");
  });
});

describe("upgrade verify CLI flags", () => {
  test("--help lists the integrity flags", async () => {
    const r = await run([join(REPO_ROOT, "src/cli.ts"), "upgrade", "verify", "--help"]);
    for (const flag of [
      "--integrity",
      "--heap",
      "--install-amcheck",
      "--amcheck-budget",
      "--log-since",
    ]) {
      expect(r.out).toContain(flag);
    }
  });

  test("--heap without --integrity is refused before any connection", async () => {
    const r = await run([join(REPO_ROOT, "src/cli.ts"), "upgrade", "verify", "--heap"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("only apply with --integrity");
  });
});
