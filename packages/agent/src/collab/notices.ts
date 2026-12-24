/**
 * Which of omp's own messages to the user reach the phone, and as what
 * (`OMP_ERROR_KIND`, `OMP_WARNING_KIND`). omp shows them at the desk only
 * (`emitNotice`, checked against 19.8.6) and names where each came from.
 */
import { OMP_ERROR_KIND, OMP_WARNING_KIND } from "@omp-remote/protocol";
import type { CollabAgentEvent } from "./schema";

/** The `source` of omp's cost cap and its spending warning. */
export const COST_GATE_SOURCE = "cost-gate";
/** The `source` of what omp says of compacting and of a turn it could not
 *  recover by it. */
export const COMPACTION_SOURCE = "compaction";

export type NoticeKind = typeof OMP_ERROR_KIND | typeof OMP_WARNING_KIND;

/** What a notice is, by its source and text; the first match wins. `error`:
 *  the run stopped, or something it counts on will not happen. Without a
 *  `kind` it is not shown. */
const RULES: readonly { source: string; text?: RegExp; kind?: NoticeKind }[] = [
  // Something waits at the desk, and only there.
  {
    source: "collab",
    text: /^Prompt too large to share/,
    kind: OMP_ERROR_KIND,
  },
  // A row the room could not carry: the phone misses it.
  {
    source: "collab",
    text: /^Host (?:entry|event) omitted/,
    kind: OMP_WARNING_KIND,
  },
  // Who joined, left or fell behind.
  { source: "collab" },
  // The row below that reply says it (`REPLY_CUT_KIND`), and a snapshot too.
  {
    source: COMPACTION_SOURCE,
    text: /^Response hit the .+ output limit/,
  },
  // omp cannot shrink the context, or the provider refused its size, and it
  // does not go on by itself.
  {
    source: COMPACTION_SOURCE,
    text: /pausing automatic maintenance|^Length-stop recovery gave up|^The provider (?:rejected|reports)/,
    kind: OMP_ERROR_KIND,
  },
  { source: COMPACTION_SOURCE, kind: OMP_WARNING_KIND },
  { source: COST_GATE_SOURCE, text: /^Cost cap/, kind: OMP_ERROR_KIND },
  { source: COST_GATE_SOURCE, kind: OMP_WARNING_KIND },
  // What omp does after a turn (a retry, a compaction) broke, so the run ended.
  { source: "agent-end", kind: OMP_ERROR_KIND },
  { source: "schedule", kind: OMP_ERROR_KIND },
  {
    source: "streaming-edit",
    text: /stopped auto-recovery/,
    kind: OMP_ERROR_KIND,
  },
];

/** What the phone shows a `notice` event as; undefined for one it does not
 *  show. An error no rule names is something omp could not do (a setting that
 *  did not apply); any other such notice stays at the desk. */
export function noticeKind(event: CollabAgentEvent): NoticeKind | undefined {
  const text = event.message;
  if (
    typeof text !== "string" ||
    (event.level !== "error" && event.level !== "warning")
  )
    return undefined;
  const rule = RULES.find(
    (r) => r.source === event.source && (r.text?.test(text) ?? true),
  );
  if (rule) return rule.kind;
  return event.level === "error" ? OMP_WARNING_KIND : undefined;
}

/** What the phone shows of an automatic compaction that failed; undefined for
 *  one that worked, was stopped, or had nothing to do. */
export function compactionFailure(
  event: CollabAgentEvent,
): { text: string; kind: NoticeKind } | undefined {
  const error = event.errorMessage?.trim();
  if (!error || event.aborted || event.skipped) return undefined;
  const text = /compaction|recovery|handoff/i.test(error)
    ? error
    : `Compaction failed: ${error}`;
  // A failed turn it was to recover: omp stops there.
  const stopped = /recovery failed/.test(text) && !/trying the next/.test(text);
  return { text, kind: stopped ? OMP_ERROR_KIND : OMP_WARNING_KIND };
}
