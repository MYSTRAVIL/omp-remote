// A `system` message is a notice the host injected into the conversation (a
// background job's result, a reminder). The phone shows it as a collapsed
// card: a label from its kind, a one-line preview, and the body underneath.
// omp's own messages to the user (`omp-notice` in the protocol package) show
// theirs without a tap.
import {
  type MsgFrame,
  OMP_ERROR_KIND,
  OMP_WARNING_KIND,
  REPLY_CUT_KIND,
} from "@omp-remote/protocol";

/** Labels for notice kinds whose humanized name would read wrong. */
const NOTICE_LABELS: Record<string, string> = {
  "async-result": "Background result",
  "mid-run-todo-nudge": "Mid-run todo nudge",
  rule_violation: "Style rule",
  [OMP_ERROR_KIND]: "omp error",
  [OMP_WARNING_KIND]: "omp warning",
  [REPLY_CUT_KIND]: "Reply cut off",
};

/** The label of a background result whose jobs did not all complete. */
const OUTCOME_LABELS: Record<NonNullable<MsgFrame["outcome"]>, string> = {
  failed: "Background job failed",
  cancelled: "Background job cancelled",
};

/** omp's own message to the user, and how it reads: an error or a warning.
 *  Undefined for any other notice. */
export function ompNoticeTone(
  kind: string | undefined,
): "danger" | "warn" | undefined {
  if (kind === OMP_ERROR_KIND) return "danger";
  return kind === OMP_WARNING_KIND || kind === REPLY_CUT_KIND
    ? "warn"
    : undefined;
}

/** The card's label: a known kind's name, any other kind humanized
 *  (`context-warning` → "Context warning"), "System" without one; `outcome`
 *  names a background result by how it ended. */
export function noticeLabel(
  kind: string | undefined,
  outcome?: MsgFrame["outcome"],
): string {
  if (outcome !== undefined) return OUTCOME_LABELS[outcome];
  if (kind === undefined) return "System";
  const known = NOTICE_LABELS[kind];
  if (known !== undefined) return known;
  const words = kind.replace(/[-_]+/g, " ").trim();
  if (words === "") return "System";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const WRAPPER = /^<([a-z][a-z0-9-]*)(?:\s[^>]*)?>([\s\S]*)<\/\1>$/;

/** The notice's own text: when the whole text is one XML-style wrapper
 *  (`<system-notice>…</system-notice>`, attributes allowed), its trimmed content; otherwise the
 *  text as is. Only that single outer pair goes — a mismatched pair, tags
 *  inside, or a second wrapper of the same name stay as text. */
export function unwrapNotice(text: string): string {
  const trimmed = text.trim();
  const match = WRAPPER.exec(trimmed);
  if (!match) return text;
  const [, name, inner = ""] = match;
  if (inner.includes(`</${name}>`)) return text;
  return inner.trim();
}

/** omp's `async-result` opens with these lines, whatever became of the jobs. */
const RESULT_HEADLINE =
  /^\s*(?:Background job \S+.* has completed\.|\d+ background jobs have completed\.)(?:\s*Resume your work using the results? below\.)?\s*/;

/** The body of a background result without omp's headline, which calls every
 *  job completed. */
export function withoutResultHeadline(body: string): string {
  return body.replace(RESULT_HEADLINE, "");
}

/** The first non-empty line of a notice body, trimmed, for the card's
 *  collapsed summary. */
export function noticePreview(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}
