/**
 * Guard for `replication.copyData: false` (work-pgmig#34).
 *
 * copy_data=false copies nothing: the subscription starts at the LSN of the slot that
 * `replicate` creates when it runs. A target that was loaded earlier from a LIVE source
 * (clone, restore, dump) therefore misses every transaction the source committed between
 * its load instant and the slot's creation. `replicate` and `watch` report nothing about it
 * (the subscription goes to `r` at once); only `reconcile` can show the gap, and only if the
 * affected rows are hashed.
 *
 * The one safe case is a target that already equals the source with no commit landing on the
 * source before the slot exists: the drained reverse replication of docs/RUNBOOK.md section 12.
 * pgmig cannot see how the target was loaded and has no other alignment proof, so it asks the
 * operator to assert that case, the way `run --through cutover` asks for
 * `--confirm-writes-stopped`.
 */

/** CLI flag on `replicate` and `run` that lets `copyData: false` proceed. */
export const CONFIRM_TARGET_ALIGNED_FLAG = "--confirm-target-aligned";

const HAZARD =
  "copy_data=false copies nothing and starts the subscription at the slot that `replicate` " +
  "creates when it runs, so every transaction the source commits between the moment the " +
  "target's data was taken (clone, restore or dump) and the slot's creation is never " +
  "replicated. replicate and watch report nothing about the gap; only reconcile can show it.";

const SAFE_CASE =
  "The one safe case is a target that already equals the source, with no commit landing on " +
  "the source before the slot exists: drained reverse replication (docs/RUNBOOK.md section 12).";

/**
 * Pure: the refusal `replicate` throws for `copyData: false` without the operator's
 * assertion, else null. `copyData: true` is never refused.
 */
export function copyDataFalseRefusal(
  copyData: boolean,
  confirmTargetAligned: boolean | undefined,
): string | null {
  if (copyData || confirmTargetAligned) return null;
  return (
    `replication.copyData is false. ${HAZARD} ${SAFE_CASE} If that is your case, re-run with ` +
    `${CONFIRM_TARGET_ALIGNED_FLAG}. A target restored or cloned from a source that kept taking ` +
    "writes is NOT that case: set replication.copyData: true (the default) and let the " +
    "subscription copy the data."
  );
}

/** Pure: the `doctor` warning for `copyData: false`, else null. */
export function copyDataFalseWarning(copyData: boolean): string | null {
  if (copyData) return null;
  return (
    `replication.copyData is false. ${HAZARD} ${SAFE_CASE} replicate refuses it without ` +
    `${CONFIRM_TARGET_ALIGNED_FLAG}.`
  );
}
