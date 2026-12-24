/**
 * omp's own messages to the user, as `system` rows of the transcript
 * (`MsgFrame.kind`). An app that predates a kind shows it as a notice.
 */

/** omp stopped, or could not do, something the user counts on: the cost cap,
 *  an automatic continuation it paused, a scheduled prompt that failed. The
 *  notifier names it when the session settles idle after it. */
export const OMP_ERROR_KIND = "omp-error";
/** A warning that changes nothing about the run. */
export const OMP_WARNING_KIND = "omp-warning";
/** The reply above it was cut off at the model's output limit. */
export const REPLY_CUT_KIND = "reply-cut";

/** How the jobs of one `async-result` notice ended, from its
 *  `details.jobs[].status`: `failed` when any failed, else `cancelled` when
 *  any was cancelled; undefined when all completed. */
export function jobsOutcome(
  statuses: readonly (string | undefined)[],
): "failed" | "cancelled" | undefined {
  if (statuses.includes("failed")) return "failed";
  return statuses.includes("cancelled") ? "cancelled" : undefined;
}
