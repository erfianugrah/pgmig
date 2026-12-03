import { describe, expect, test } from "bun:test";
import {
  CONFIRM_TARGET_ALIGNED_FLAG,
  copyDataFalseRefusal,
  copyDataFalseWarning,
} from "../src/steps/copy-data-guard.ts";

// work-pgmig#34: copyData: false starts the subscription at a slot created when replicate
// runs, so a target loaded from a live source (clone, restore, dump) loses every commit
// between its load instant and the slot. Only a target that already equals the source, with
// no commit landing before the slot exists (drained reverse replication, RUNBOOK section 12),
// is safe, and replicate cannot see how the target was loaded: it asks for an assertion.

describe("copyDataFalseRefusal", () => {
  test("copyData true (the default) is never refused, flag or not", () => {
    expect(copyDataFalseRefusal(true, false)).toBeNull();
    expect(copyDataFalseRefusal(true, undefined)).toBeNull();
    expect(copyDataFalseRefusal(true, true)).toBeNull();
  });

  test("copyData false without the assertion is refused", () => {
    expect(copyDataFalseRefusal(false, false)).not.toBeNull();
    expect(copyDataFalseRefusal(false, undefined)).not.toBeNull();
  });

  test("copyData false with the assertion passes", () => {
    expect(copyDataFalseRefusal(false, true)).toBeNull();
  });

  test("the message names the hazard, the safe case, the flag and the safe default", () => {
    const m = copyDataFalseRefusal(false, false) ?? "";
    expect(m).toContain("replication.copyData is false");
    // the gap: commits between the target's load and the slot are never replicated
    expect(m).toMatch(/between the moment the target's data was taken/);
    expect(m).toMatch(/clone, restore or dump/);
    expect(m).toContain("slot");
    // nothing in replicate or watch reports it; only reconcile can
    expect(m).toMatch(/replicate and watch report nothing/);
    expect(m).toContain("reconcile");
    // the one safe case, and where it is documented
    expect(m).toContain("reverse replication");
    expect(m).toContain("docs/RUNBOOK.md section 12");
    // how to proceed in each case
    expect(m).toContain(CONFIRM_TARGET_ALIGNED_FLAG);
    expect(m).toContain("replication.copyData: true");
  });

  test("the flag follows the existing --confirm-writes-stopped assertion pattern", () => {
    expect(CONFIRM_TARGET_ALIGNED_FLAG).toBe("--confirm-target-aligned");
  });

  test("message is ASCII (it is pasted into tickets and logs)", () => {
    const m = copyDataFalseRefusal(false, false) ?? "";
    for (const ch of m) expect(ch.charCodeAt(0)).toBeLessThan(128);
  });
});

describe("copyDataFalseWarning (doctor)", () => {
  test("copyData true -> no warning", () => {
    expect(copyDataFalseWarning(true)).toBeNull();
  });

  test("copyData false -> warns with the same hazard and the flag replicate will need", () => {
    const m = copyDataFalseWarning(false) ?? "";
    expect(m).toContain("replication.copyData is false");
    expect(m).toMatch(/clone, restore or dump/);
    expect(m).toContain("docs/RUNBOOK.md section 12");
    expect(m).toContain(CONFIRM_TARGET_ALIGNED_FLAG);
  });

  test("message is ASCII", () => {
    const m = copyDataFalseWarning(false) ?? "";
    for (const ch of m) expect(ch.charCodeAt(0)).toBeLessThan(128);
  });
});
