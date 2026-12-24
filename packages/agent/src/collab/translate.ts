/**
 * Translate between omp Collab host/guest frames and omp-remote uplink/downlink
 * frames, so the phone keeps rendering its existing contract while the engine is
 * Collab.
 *
 * Reducer notes (verified against a real trace, see collab-trace.json):
 * - Only ASSISTANT messages stream. `message_start/update/end` events carry the
 *   full accumulating message with no id and can arrive out of order (an
 *   `update` before its `start`), but every event of one message carries its
 *   `timestamp`, so role + timestamp key the row (`FeedMsgIds`), exactly as
 *   they key that message's entry in a snapshot.
 * - Empty (tool-call-only) assistant messages emit nothing; the tool shows via
 *   `tool_execution_*` events.
 * - `toolResult` never becomes a message; live tool output rides the
 *   `tool_execution_*` events, and a finalized `entry` for an assistant message
 *   is skipped because it was already streamed. A `collab-prompt`
 *   `custom_message` (the injected remote prompt) is shown once as the user's
 *   message, a `skill-prompt` one as the `/skill:` line the user typed, a
 *   `btw-inject` one (a `/btw` request passed to the session, omp 19.8.2+) as
 *   the user's message labelled `kind: btw-inject`; any other is a `system`
 *   notice labelled by its `customType` (`kind`).
 * - An assistant message's `thinking` blocks become one `thinking` row, keyed
 *   off the message's row (`thinkingRowId`), live and in a snapshot alike.
 * - An assistant message that ended in an error omp did not recover from, or
 *   was cut off at the output limit, leaves a `system` row of kind
 *   `turn-error` or `reply-cut` below it (`FailedTurn`), live and in a
 *   snapshot alike. A refusal has no entry, so only its events tell.
 * - omp's own warnings and errors to the user (`notice`, a failed compaction)
 *   are `system` rows of kind `omp-error` or `omp-warning` (`notices.ts`).
 *   They are no entries: a snapshot has none.
 * - A call whose background job outlives it shows `running` until the job
 *   ends: live by the job's updates, in a snapshot by the `async-result` (or
 *   the call that waited for the job) that follows.
 * - The agent list (`welcome.agents`, `agents`) merged with each subagent's
 *   latest `task:subagent:progress` becomes an `agents` frame; a `todo` call
 *   that changed the list, a `todos` frame (a snapshot's last one at its end).
 */
import type { GuestFrame } from "@oh-my-pi/pi-wire";
import type {
  AgentRow,
  AskForm,
  BranchLeafFrame,
  ByeFrame,
  DownlinkFrame,
  FormFieldAnswer,
  ImageBlock,
  InteractionQuestion,
  InteractionResponse,
  MediaInitFrame,
  MsgFrame,
  TodosFrame,
  ToolCard,
  ToolDiffFile,
  ToolFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import {
  BTW_INJECT_KIND,
  FailedTurn,
  FeedMsgIds,
  JOB_STATUS,
  OMP_ERROR_KIND,
  TOOL_INTERRUPTED,
  TURN_ERROR_MAX,
  askResultCard,
  clippedToolOutput,
  describeToolCall,
  imageBlocks,
  jobState,
  jobsOutcome,
  mediaTransfer,
  replyRowId,
  replyWriteText,
  toolDiff,
  toolEndStatus,
  toolPreview,
  toolReplies,
  transcriptRowKey,
  turnErrorTitle,
} from "@omp-remote/protocol";
import {
  readLocalImage,
  replyImages,
  withLocalImages,
} from "@omp-remote/protocol/local-image";
import {
  COMPACTION_SOURCE,
  COST_GATE_SOURCE,
  type NoticeKind,
  compactionFailure,
  noticeKind,
} from "./notices";
import {
  type CollabAgentEvent,
  type CollabAgentSnapshot,
  CollabAsyncDetailsSchema,
  type CollabHostFrame,
  CollabJobEndsSchema,
  type CollabSessionEntry,
  type CollabSessionState,
  CollabSkillPromptDetailsSchema,
  CollabSubagentLifecycleSchema,
  type CollabSubagentProgress,
  CollabSubagentProgressSchema,
  CollabTodoDetailsSchema,
  type CollabUiRequest,
  type CollabWireMessage,
} from "./schema";

/** The keys (`transcriptRowKey`) of the transcript rows among `frames`. */
function rowKeys(frames: readonly UplinkFrame[]): string[] {
  const keys: string[] = [];
  for (const frame of frames)
    if (frame.t === "msg" || frame.t === "tool")
      keys.push(transcriptRowKey(frame));
  return keys;
}

/** Whether `frame` is a row keyed in `keys`. */
function hasKey(frame: UplinkFrame, keys: ReadonlySet<string>): boolean {
  return (
    (frame.t === "msg" || frame.t === "tool") &&
    keys.has(transcriptRowKey(frame))
  );
}

/** Whether `entry` is something the user sent: it starts a turn of its own. */
function fromUser(entry: CollabSessionEntry): boolean {
  return entry.type === "message"
    ? entry.message?.role === "user"
    : entry.customType === "collab-prompt" ||
        entry.customType === "skill-prompt" ||
        entry.customType === BTW_INJECT_KIND;
}

/** The `customType` of the message that brings a background job's result into
 *  the session. */
const ASYNC_RESULT = "async-result";

/** Whether `entry` starts a turn: what the turn before it ended on is final. */
function startsTurn(entry: CollabSessionEntry): boolean {
  return (
    fromUser(entry) ||
    (entry.type === "custom_message" && entry.customType === ASYNC_RESULT)
  );
}

/** The roles of what the user did at the desk itself, a `!` or `$` command or
 *  an `@file` they named: no message, so they show no row and end no turn. */
const DESK_ROLES: ReadonlySet<string> = new Set([
  "bashExecution",
  "pythonExecution",
  "fileMention",
]);

/** Collab ui-request reqId (number) <-> omp-remote interaction id (string). */
function interactionId(reqId: number): string {
  return `ui-${reqId}`;
}

function reqIdFromInteraction(id: string): number | undefined {
  if (!id.startsWith("ui-")) return undefined;
  const n = Number(id.slice(3));
  return Number.isInteger(n) ? n : undefined;
}

function extractText(
  content: CollabWireMessage["content"] | undefined,
): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("");
}

/** The longest thinking row, in UTF-16 code units; a longer one keeps its tail. */
export const THINKING_MAX = 16 * 1024;
/** Live updates of one thinking row are at least this far apart; its end always goes. */
export const THINKING_THROTTLE_MS = 500;

/** The thinking row of the assistant message whose row is `msgId`. */
export function thinkingRowId(msgId: string): string {
  return `${msgId}:thinking`;
}

/** A message's reasoning: its non-empty `thinking` blocks joined by a blank
 *  line, capped at {@link THINKING_MAX} (tail kept, "…" first). Redacted
 *  blocks carry no text and are skipped. */
function extractThinking(
  content: CollabWireMessage["content"] | undefined,
): string {
  if (content === undefined || typeof content === "string") return "";
  const text = content
    .filter((block) => block.type === "thinking")
    .map((block) => block.thinking?.trim() ?? "")
    .filter((thinking) => thinking.length > 0)
    .join("\n\n");
  if (text.length <= THINKING_MAX) return text;
  let tail = text.slice(text.length - (THINKING_MAX - 1));
  // Never start on the second half of a surrogate pair.
  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
  return `\u2026${tail}`;
}

/** A Collab timestamp as epoch ms: message objects carry numeric ms, session
 *  entries an ISO string. Absent or malformed values yield undefined, so a
 *  foreign-format change drops only the time, never the frame. */
function epochMs(value: unknown): number | undefined {
  let ms = Number.NaN;
  if (typeof value === "number") ms = value;
  else if (typeof value === "string") ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function optionLabels(request: CollabUiRequest): string[] {
  return (request.options ?? []).map((option) =>
    typeof option === "string" ? option : option.label,
  );
}

function optionsFrom(request: CollabUiRequest): InteractionQuestion["options"] {
  if (!request.options || request.options.length === 0) return undefined;
  return request.options.map((option) =>
    typeof option === "string" ? { label: option } : option,
  );
}

/** omp's own dialog entries in its collab `select` requests: the custom-answer
 *  entry (answered by a follow-up `editor` request), the multi-select finish,
 *  and the chat redirect that skips the ask. omp's question dialog offers all
 *  three; its form dialog (the `ask` tool since omp 19) never offers the chat
 *  redirect. */
const OTHER_LABEL = "Other (type your own)";
const NEXT_LABEL = "Next \u2192";
const CHAT_LABEL = "Chat about this";
const DIALOG_LABELS = new Set([OTHER_LABEL, NEXT_LABEL, CHAT_LABEL]);
/** The last entry of omp's select for a `<booldeck>` card (omp 19.4+), after
 *  the card's two sides: it leaves the card unanswered. */
const SKIP_CARD_LABEL = "Skip";

/** The one label in omp's permission selects that denies; every other
 *  choice of a tool approval allows the call (omp `approvalChoiceLabels`/
 *  `approvalAnswerForChoice`), of a `cfg://` change the change. */
const DENY_LABEL = "Deny";

/**
 * omp's permission select as an approval the phone answers: `labels` are its
 * choices in omp's order, `approve` the one that allows by decision alone,
 * the least of them. omp flags each permission select `approval: true`: a tool
 * approval titled "Allow tool: <name>" (then its reason and details) over its
 * grants, `Approve Once` (or `Approve`), its session choice and `Deny`; a
 * `cfg://` change over `Always for this session`, `Allow once` (preselected)
 * and `Deny`. One without `Deny` (the auto-QA consent's `Yes`/`No`) or with
 * no plain allow stays a question, answered by its exact labels. Undefined
 * when the request is no approval.
 */
function approvalLabels(
  request: CollabUiRequest,
): { approve: string; labels: string[] } | undefined {
  if (request.kind !== "select") return undefined;
  // Hosts before omp 18.18.9 (MIN_OMP_VERSION is 18.1.20) send no flag: their only unmarked select titled "Allow tool: " is a tool approval (ask and form selects carry a selection marker).
  const permission =
    request.approval ??
    (request.selectionMarker === undefined &&
      request.title.startsWith("Allow tool: "));
  if (!permission) return undefined;
  const labels = optionLabels(request);
  if (!labels.includes(DENY_LABEL)) return undefined;
  const preselected =
    request.initialIndex === undefined
      ? undefined
      : labels[request.initialIndex];
  const approve =
    ["Approve Once", "Approve"].find((label) => labels.includes(label)) ??
    (preselected === DENY_LABEL ? undefined : preselected);
  return approve === undefined ? undefined : { approve, labels };
}

/** How omp 19.4.10+ titles the select that mirrors its plan review to
 *  writable guests (`requestGuestUi` in `modes/interactive-mode.ts`). */
const PLAN_REVIEW_TITLE = "Review plan: ";

/**
 * Whether `request` is omp's mirror of its plan review: a select flagged
 * `approval: true`, titled `Review plan: <title>`, over the review's entries.
 * The bridge already asks the phone about the review in both modes
 * (`PlanReviewRelay`; in Collab the host-agent relays its question beside the
 * room's), with free text as Refine feedback, which this select
 * cannot carry; the translator leaves the mirror unanswered so the phone
 * shows the review once. An unanswered mirror changes nothing: omp withdraws
 * it when the review closes. A room without the omp-remote bridge shows no
 * review on the phone, as before omp mirrored it.
 */
function mirroredPlanReview(request: CollabUiRequest): boolean {
  return (
    request.kind === "select" &&
    request.approval === true &&
    request.title.startsWith(PLAN_REVIEW_TITLE)
  );
}

/** The guest's answer to one Collab ui-request. */
type UiResponse = Extract<GuestFrame, { t: "ui-response" }>;

/** One reply to a Collab ui-request, sent for the phone without showing it. */
interface PlanStep {
  kind: CollabUiRequest["kind"];
  value: string;
}

/**
 * The replies that make omp's dialog record the phone's `answer` to `request`,
 * or undefined when it cannot. omp matches a select `value` against its labels,
 * so a free-text answer (which matches none) would come back empty and cancel
 * the ask. Free text therefore goes through `Other` and its editor, and only a
 * select that offers `Other` takes it: a form `<select>`, a group with its own
 * "Other…" option, a card or a plain extension select takes only its labels.
 *
 * A multi-select answer arrives as labels joined with ", " (custom text last),
 * and lists every option the phone wants picked. omp takes one toggle per
 * request, starting from the options it already checked (`checkedIndices`: a
 * form's preselected boxes), so the plan toggles only the options whose state
 * differs, then sends `Next`. Custom text goes through `Other` and its editor
 * instead: omp's question dialog ends there, while its form dialog asks the
 * select again and needs `Next`.
 */
function answerPlan(
  request: CollabUiRequest,
  answer: string,
): PlanStep[] | undefined {
  const labels = optionLabels(request);
  const custom = (text: string): PlanStep[] | undefined =>
    labels.includes(OTHER_LABEL)
      ? [
          { kind: "select", value: OTHER_LABEL },
          { kind: "editor", value: text },
        ]
      : undefined;
  if (
    request.selectionMarker !== "checkbox" ||
    (DIALOG_LABELS.has(answer) && labels.includes(answer))
  )
    return labels.includes(answer)
      ? [{ kind: "select", value: answer }]
      : custom(answer);
  const options = labels.filter((label) => !DIALOG_LABELS.has(label));
  // Longest label first, so a label containing ", " wins over its prefix.
  const candidates = [...options].sort((a, b) => b.length - a.length);
  const picks = new Set<string>();
  let rest = answer;
  while (rest.length > 0) {
    const label = candidates.find(
      (c) => rest === c || rest.startsWith(`${c}, `),
    );
    if (label === undefined) break;
    picks.add(label);
    rest = rest.slice(Math.min(rest.length, label.length + 2));
  }
  const checked = new Set(
    (request.checkedIndices ?? []).flatMap((index) => labels[index] ?? []),
  );
  const toggles = options
    .filter((label) => picks.has(label) !== checked.has(label))
    .map((value): PlanStep => ({ kind: "select", value }));
  const next: PlanStep = { kind: "select", value: NEXT_LABEL };
  if (rest.length === 0) return [...toggles, next];
  const typed = custom(rest);
  if (typed === undefined) return undefined;
  return labels.includes(CHAT_LABEL)
    ? [...toggles, ...typed]
    : [...toggles, ...typed, next];
}

/** Whether two label lists are the same, in order. */
function sameLabels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((label, i) => label === b[i]);
}

/**
 * The replies that give omp's form dialog the phone's answer to one field, or
 * undefined when `request` is not that field: its title differs, it is not the
 * same kind of question, or its own labels are not the field's. omp's select
 * for a choice lists the field's enabled labels, then `Other` when the field
 * takes one, then `Next →` for a checkbox group. A checkbox select starts from
 * omp's checked boxes, so only the boxes that change are toggled; custom text
 * goes through `Other` and its editor (then `Next`). A card's select offers
 * exactly its two sides and `Skip`, with no selection marker.
 */
function fieldSteps(
  request: CollabUiRequest,
  field: FormFieldAnswer,
): PlanStep[] | undefined {
  if (request.title !== field.title) return undefined;
  if (field.kind === "text")
    return request.kind === "editor"
      ? [{ kind: "editor", value: field.value }]
      : undefined;
  if (request.kind !== "select") return undefined;
  if (field.kind === "card")
    return request.selectionMarker === undefined &&
      sameLabels(optionLabels(request), [field.yes, field.no, SKIP_CARD_LABEL])
      ? [{ kind: "select", value: fieldAnswerText(field) }]
      : undefined;
  if ((request.selectionMarker === "checkbox") !== field.multi)
    return undefined;
  const labels = optionLabels(request);
  const own = labels.slice(0, field.options.length);
  const extra = labels.slice(field.options.length);
  if (
    !sameLabels(own, field.options) ||
    !extra.every((label) => label === OTHER_LABEL || label === NEXT_LABEL)
  )
    return undefined;
  const text = field.text?.trim() ?? "";
  if (text !== "" && !extra.includes(OTHER_LABEL)) return undefined;
  const custom: PlanStep[] =
    text === ""
      ? []
      : [
          { kind: "select", value: OTHER_LABEL },
          { kind: "editor", value: text },
        ];
  if (!field.multi) {
    if (custom.length > 0) return custom;
    const label = field.options[field.picks[0] ?? -1];
    return label === undefined ? undefined : [{ kind: "select", value: label }];
  }
  const want = new Set(field.picks.flatMap((i) => field.options[i] ?? []));
  const checked = new Set(
    (request.checkedIndices ?? []).flatMap((i) => own[i] ?? []),
  );
  const toggles = own
    .filter((label) => want.has(label) !== checked.has(label))
    .map((value): PlanStep => ({ kind: "select", value }));
  return [...toggles, ...custom, { kind: "select", value: NEXT_LABEL }];
}

/** One form question's answer as the phone's single-question answer: picked
 *  labels joined with ", ", custom text last; a text field's value; a card's
 *  side, or `Skip`. */
function fieldAnswerText(field: FormFieldAnswer): string {
  if (field.kind === "text") return field.value;
  if (field.kind === "card")
    return field.verdict === undefined
      ? SKIP_CARD_LABEL
      : field.verdict
        ? field.yes
        : field.no;
  const parts = field.picks.flatMap((i) => field.options[i] ?? []);
  const text = field.text?.trim() ?? "";
  if (text !== "") parts.push(text);
  return parts.join(", ");
}

/** The `reason` of a `<system-reminder reason="…">` wrapper, as the notice kind. */
function reminderReason(text: string): string | undefined {
  return /^\s*<[a-z][a-z0-9-]*\s[^>]*\breason="([^"]+)"/.exec(text)?.[1];
}

/** A call that returned while its background job runs. */
interface DetachedCall {
  card: ToolCard;
  /** The card as last sent. */
  frame: ToolFrame;
  /** Each of its jobs (a batched `task` has several) and how it ended;
   *  undefined while that is not known. */
  jobs: Map<string, string | undefined>;
  /** When it was made, as far as is known. */
  since: number;
  /** Read from the session's history: its job may be long gone, with the omp
   *  that ran it. */
  restored: boolean;
}

/** How many settled jobs' cards are remembered, the oldest forgotten first. */
const JOB_CARDS_MAX = 200;

/** The background jobs a call's `result` names. */
function jobIds(result: unknown): string[] {
  const details =
    typeof result === "object" && result !== null && "details" in result
      ? CollabAsyncDetailsSchema.safeParse(result.details)
      : undefined;
  if (!details?.success) return [];
  const { jobId, jobIds: ids } = details.data.async;
  return ids ?? (jobId === undefined ? [] : [jobId]);
}

/** The background jobs `entry` says ended, and how (omp's own status). */
function endedJobs(entry: CollabSessionEntry): Map<string, string> {
  const ended = new Map<string, string>();
  const delivered =
    entry.type === "custom_message" && entry.customType === ASYNC_RESULT;
  const details = delivered
    ? entry.details
    : entry.message?.role === "toolResult"
      ? entry.message.details
      : undefined;
  const parsed = CollabJobEndsSchema.safeParse(details);
  if (!parsed.success) return ended;
  const { jobs = [], cancelled = [], proc } = parsed.data;
  for (const job of [...jobs, ...cancelled, ...(proc?.jobs ?? []), proc?.job]) {
    const id = job?.jobId ?? job?.id;
    const status = job?.status ?? (delivered ? "completed" : undefined);
    if (
      id !== undefined &&
      status !== undefined &&
      Object.hasOwn(JOB_STATUS, status)
    )
      ended.set(id, status);
  }
  return ended;
}

/** The longest `AgentRow.activity`. */
const ACTIVITY_MAX = 300;
/** The most agents one `agents` frame lists (`AgentsFrame`'s cap). */
const AGENTS_MAX = 200;
/** Subagents whose latest progress is kept, the least recently updated
 *  forgotten first. */
const PROGRESS_MAX = 200;
/** `TodosFrame`'s caps: phases, and tasks per phase. */
const TODO_PHASES_MAX = 50;
const TODO_TASKS_MAX = 200;

/** `text` on one line, whitespace collapsed, at most {@link ACTIVITY_MAX}
 *  code units ("…" last when cut); undefined when blank. */
function activityLine(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length === 0) return undefined;
  if (line.length <= ACTIVITY_MAX) return line;
  let head = line.slice(0, ACTIVITY_MAX - 1);
  // Never end on the first half of a surrogate pair.
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}\u2026`;
}

/** A subagent's `status` once its run ended, and the `AgentRow.outcome` of
 *  one that did not complete. */
const RUN_ENDS: Record<string, AgentRow["outcome"]> = {
  completed: undefined,
  failed: "failed",
  aborted: "aborted",
};

/** What the translator keeps of one subagent. */
interface AgentProgress {
  activity: string | undefined;
  tokens: number | undefined;
  type: string | undefined;
  /** How its last run ended, when it did not complete. */
  outcome: AgentRow["outcome"];
  /** What its model request failed on, and when omp sends it again. */
  retry: { reason: string; until: number } | undefined;
}

/** What a subagent's progress says it does now, while it works: the intent
 *  of the call it runs, else that call's tool and argument, else its latest
 *  intent between calls. A finished subagent does nothing now. */
function progressActivity(
  progress: CollabSubagentProgress,
): string | undefined {
  if (progress.status !== undefined && Object.hasOwn(RUN_ENDS, progress.status))
    return undefined;
  const tool = progress.currentTool;
  if (tool === undefined)
    return progress.lastIntent === undefined
      ? undefined
      : activityLine(progress.lastIntent);
  if (progress.currentToolIntent !== undefined)
    return activityLine(progress.currentToolIntent);
  const args = progress.currentToolArgs?.trim();
  return activityLine(args ? `${tool}: ${args}` : tool);
}

export class CollabTranslator {
  readonly #sessionId: string;
  /** The footer's model: its display name, else its id. */
  #model = "";
  /** The model's catalog id (`provider/id`) and display name, as the room's
   *  last state named them. */
  #modelId: string | undefined;
  #modelName: string | undefined;
  #title = "";
  #seq = 0;
  /** Row ids of the messages that carry a timestamp (see `#streamAssistant`).
   *  A welcome's snapshot replays the history in order, so it starts afresh. */
  #ids = new FeedMsgIds();
  /** Entry id → the row id its assistant message took from `#ids`, so an
   *  entry shown again after a move of the branch keeps its row. */
  readonly #entryMsgIds = new Map<string, string>();
  /** Row id of the assistant message last streamed, or null between messages. */
  #streamId: string | null = null;
  /** Row id of the assistant message streaming now, text or not, or null
   *  between messages: a message without a timestamp keeps one synthetic id. */
  #streamKey: string | null = null;
  /** The thinking row of the message streaming now: what it last sent, when,
   *  and whether that was its end. */
  #thinking: { id: string; text: string; at: number; ended: boolean } | null =
    null;
  /** The last assistant message's error, until omp retries, goes on or
   *  leaves it at that; `#failedEntry` is the entry it belongs to, when the
   *  room sent one. */
  readonly #failed = new FailedTurn();
  #failedEntry: string | undefined;
  #wasStreaming = false;
  /** A run is open whose end no idle attention told yet: it streams, or it
   *  stopped to go on later (a retry, a background job that resumes it). */
  #runOpen = false;
  /** The time of the last assistant message seen: names the idle wait that
   *  follows its turn, live and when a snapshot restores it, so a phone that
   *  saw the wait before a host-agent restart does not see it as new. */
  #lastTurnAt: number | undefined;
  /** Whether the snapshot being received ends on a finished assistant turn. */
  #snapshotTurnEnded = false;
  #thinkingLevel?: string;
  #contextPct?: number;
  #contextTokens?: number;
  #contextWindow?: number;
  /** What the room's last state said omp does on the session itself; its
   *  events say first that it retries. */
  #compacting = false;
  #retrying = false;
  /** While omp waits to send a failed request again: what that failed on, and
   *  when it goes. */
  #retryWait: { reason: string; until: number } | undefined;
  /** Since when the run goes on though the model loop stopped (`agent_end`
   *  with `isTerminal: false`): it waits on work of its own. Undefined
   *  otherwise. */
  #paused: number | undefined;
  /** When omp's last `/clear` emptied the conversation, as the session's
   *  bridge says: the run ended with it, and no event tells. */
  #clearedAt = Number.NEGATIVE_INFINITY;
  /** The room said goodbye. */
  #ended = false;
  /** The entries that are the user's own messages: what no entry shows (a
   *  notice, a refusal) leaves the branch with the prompt it followed. */
  readonly #prompts = new Set<string>();
  /** The text of the last notice shown, until a compaction ends: omp may
   *  repeat a notice at once in the end of the compaction it is about. */
  #lastNotice: string | undefined;
  /** The cost cap's notice of the run it stops: the turn it cut off ends on
   *  the same words, so it shows only if that turn does not say them. */
  #costNotice: string | undefined;
  /** callId → the card its start described, so the end (its event carries
   *  no args) keeps its label, title and argument, and a device call stays
   *  labelled by the device, not the outer `write`. */
  readonly #toolCards = new Map<string, ToolCard>();
  /** callId → the body its last update showed, for an open call that an
   *  interrupt ends (see `#interrupt`). */
  readonly #streamed = new Map<string, string>();
  /** callId → a call that returned while its background job runs (omp
   *  18.10.2+ keeps sending the job's updates after the call's end). They
   *  stream into the finished card until one settles it, or an entry that
   *  tells how the job ended does. */
  readonly #detached = new Map<string, DetachedCall>();
  /** callId → the card a job settled live. The session's history keeps only
   *  the result the call returned with, so a rejoin's snapshot shows this. */
  readonly #jobCards = new Map<string, ToolFrame>();
  /** callId → the arguments of an `ask` call still waiting for its answer: the
   *  question shows on the phone as an interaction, and the call's end (which
   *  carries no arguments) leaves one card with the question and its answer. */
  readonly #askArgs = new Map<string, unknown>();
  /** The phone's answers to the fields of the open form omp has not asked
   *  yet, in order (see `fieldSteps`). */
  #formQueue: FormFieldAnswer[] = [];
  /** Forms (ask call ids) omp asked differently from the phone's reading:
   *  their remaining questions reach the phone one at a time. */
  readonly #formsFailed = new Set<string>();
  /** Requests the phone never sees (omp's plan review mirror), so their end
   *  withdraws nothing. */
  readonly #hidden = new Set<number>();
  /** A snapshot's calls that are `out://` reply writes (omp before 19.6.1):
   *  their text went out as prose at their call, so their result adds no
   *  card. */
  readonly #replyWrites = new Set<string>();
  #cwd = "";
  /** Open ui-requests shown to the phone, so a reply can be matched to its options. */
  readonly #requests = new Map<number, CollabUiRequest>();
  /** On a rejoin, the open and answered requests omp has not re-sent yet.
   *  omp re-sends the ones still pending right after the snapshot; one
   *  answered (at the desk, or by a reply that reached it) while the guest
   *  was away never gets its `ui-request-end` here. */
  #unconfirmed = new Set<number>();
  /** The rejoin's snapshot is over and its re-sent requests are arriving:
   *  the first other frame (or {@link settleRejoin}) retires the rest. */
  #rejoinSettling = false;
  /** Replies still owed to the ask dialog the phone last answered (see
   *  `answerPlan`). A select step applies only to a request offering its
   *  label; any other request drops the plan and reaches the phone. */
  #plan: PlanStep[] = [];
  /** ui-requests answered from the plan; the phone never saw them. */
  readonly #planned = new Set<number>();
  /** reqId → the reply sent for a request the phone answered, or the plan
   *  answered, that omp has not ended yet. A rejoining guest sends them again
   *  ({@link unsettledReplies}), and they reach omp only after it re-sent its
   *  open requests: a re-sent one in here is already answered, and must not
   *  take the next plan step or reach the phone again. */
  readonly #answered = new Map<number, UiResponse>();
  /** The session's agents as omp last listed them (`welcome`, `agents`). */
  #agents: CollabAgentSnapshot[] = [];
  /** Subagent id → what its latest `task:subagent:progress` and `lifecycle`
   *  reported, least recently updated first. */
  readonly #progress = new Map<string, AgentProgress>();
  /** An `agents` frame went out: from then on every change goes out, a list
   *  back to the main agent alone too. */
  #agentsShown = false;
  /** The rows of the last `agents` frame (JSON), so an unchanged list is not
   *  sent again. */
  #agentsSent = "";
  /** The list the last `todo` result of the snapshot being received left;
   *  sent once at its end. */
  #snapshotTodos: TodosFrame | undefined;
  /** The entries of the snapshot being received, by id, until its last
   *  chunk tells which are off the host's active branch. */
  readonly #snapshotEntries = new Map<string, CollabSessionEntry>();
  /** The last entry the snapshot being received held so far. */
  #snapshotLast: CollabSessionEntry | undefined;
  /** The session tree as guests receive it (omp 19.4.9+ moves the active
   *  branch in place): each entry id's parent. */
  readonly #parents = new Map<string, string | null>();
  /** Each entry on the active branch shown so far, and the keys
   *  (`transcriptRowKey`) of the rows it showed. */
  readonly #entryRows = new Map<string, string[]>();
  /** Snapshot entries off the active branch, kept to show if the host
   *  moves back onto them. */
  readonly #offBranch = new Map<string, CollabSessionEntry>();
  /** The active branch's newest entry, as far as entries tell; undefined
   *  until a snapshot or entry says. */
  #leaf: string | null | undefined;
  /** The newest entry of the room, on the active branch or not; undefined
   *  until the first snapshot is whole. */
  #newest: string | undefined;
  /** Where the bridge last said the active branch ends. */
  #told: BranchLeafFrame | undefined;
  /** Message timestamp → the row a streamed assistant message ended under,
   *  until its entry names the entry's rows. */
  readonly #streamedIds = new Map<number, string>();
  /** Calls of an assistant message omp wrote whole: no tool events end
   *  them, their live result entries do. */
  readonly #wholeCalls = new Set<string>();
  readonly #sendGuest: (frame: GuestFrame) => void;
  readonly #emit: (frame: UplinkFrame) => void;
  readonly #now: () => number;
  readonly #retainOutput: (callId: string, text: string) => boolean;
  readonly #resync: () => void;

  /** `sendGuest` carries the plan's follow-up replies, which answer host frames.
   *  `now` (epoch ms) paces live thinking updates. `retainOutput` is handed a
   *  finished call's whole output when its card shows only the head, and says
   *  whether the host-agent kept it for a phone that asks (the card's end then
   *  says `truncated`). `emit` sends the phone what a phone reply causes
   *  outside `host`: a question asked again. `resync` asks the room for its
   *  snapshot again: the host moved its active branch onto entries this
   *  translator never had. */
  constructor(
    sessionId: string,
    sendGuest: (frame: GuestFrame) => void = () => {},
    now: () => number = Date.now,
    retainOutput: (callId: string, text: string) => boolean = () => false,
    emit: (frame: UplinkFrame) => void = () => {},
    resync: () => void = () => {},
  ) {
    this.#sessionId = sessionId;
    this.#sendGuest = sendGuest;
    this.#emit = emit;
    this.#now = now;
    this.#retainOutput = retainOutput;
    this.#resync = resync;
  }

  /** Translate an inbound host frame to zero or more uplink frames for the phone. */
  host(frame: CollabHostFrame): UplinkFrame[] {
    const settled =
      this.#rejoinSettling && frame.t !== "ui-request"
        ? this.settleRejoin()
        : [];
    const out = this.#host(frame);
    return settled.length === 0 ? out : [...settled, ...out];
  }

  /** Whether a rejoin still waits to learn which open requests omp re-sends. */
  get rejoinPending(): boolean {
    return this.#rejoinSettling;
  }

  /** End every request shown before a rejoin that omp did not ask again: it
   *  was answered while the guest was away. */
  settleRejoin(): UplinkFrame[] {
    this.#rejoinSettling = false;
    const out: UplinkFrame[] = [];
    for (const reqId of this.#unconfirmed) {
      this.#answered.delete(reqId);
      this.#planned.delete(reqId);
      if (!this.#requests.delete(reqId)) continue;
      out.push({
        t: "interactionEnd",
        sessionId: this.#sessionId,
        id: interactionId(reqId),
        reason: "resolved",
      });
    }
    this.#unconfirmed.clear();
    return out;
  }

  /** The replies sent for requests omp has not ended, oldest first: the room
   *  may have lost them with a guest it shed or that left. omp ends a request
   *  it already settled when one comes again. */
  unsettledReplies(): UiResponse[] {
    return [...this.#answered.values()];
  }

  #host(frame: CollabHostFrame): UplinkFrame[] {
    switch (frame.t) {
      case "welcome": {
        this.#unconfirmed = new Set([
          ...this.#requests.keys(),
          ...this.#answered.keys(),
        ]);
        this.#rejoinSettling = false;
        this.#hidden.clear();
        this.#snapshotEntries.clear();
        this.#snapshotLast = undefined;
        this.#parents.clear();
        this.#entryRows.clear();
        this.#offBranch.clear();
        this.#streamedIds.clear();
        this.#wholeCalls.clear();
        this.#leaf = undefined;
        this.#newest = undefined;
        this.#ids = new FeedMsgIds();
        this.#entryMsgIds.clear();
        this.#snapshotTurnEnded = false;
        this.#snapshotTodos = undefined;
        this.#failed.reset();
        this.#prompts.clear();
        this.#costNotice = undefined;
        this.#ended = false;
        // The wait goes on unless it ran out while the guest was away.
        if (this.#retryWait && this.#retryWait.until <= this.#now())
          this.#retryWait = undefined;
        this.#retrying = this.#retryWait !== undefined;
        this.#compacting = false;
        this.#title = frame.header.title ?? frame.state.sessionName ?? "";
        this.#absorbState(frame.state);
        if (frame.agents) this.#setAgents(frame.agents);
        const state = this.#stateFrames(frame.state.isStreaming);
        this.#runOpen = this.#busy();
        return [...state, ...this.#agentsFrames()];
      }
      case "state":
        this.#absorbState(frame.state);
        return this.#stateFrames(frame.state.isStreaming);
      case "agents":
        this.#setAgents(frame.agents);
        return this.#agentsFrames();
      case "bus":
        if (frame.channel === "task:subagent:progress")
          return this.#progressFrames(frame.data);
        return frame.channel === "task:subagent:lifecycle"
          ? this.#lifecycleFrames(frame.data)
          : [];
      case "transcript":
        // The answer to one `fetch-transcript`; the adapter reads it.
        return [];
      case "snapshot-chunk": {
        const out = this.#snapshotChunk(frame.entries, frame.final);
        if (frame.final && this.#unconfirmed.size > 0)
          this.#rejoinSettling = true;
        // The list the session's todo calls left, for a phone that was not
        // there when they ran.
        if (frame.final && this.#snapshotTodos) {
          out.push(this.#snapshotTodos);
          this.#snapshotTodos = undefined;
        }
        if (frame.final) out.push(...this.#deadJobs());
        // An idle session's history can hold a call with no result: its
        // process died mid-call, and the session was resumed. It never ends.
        if (frame.final && !this.#wasStreaming) {
          out.push(...this.#interrupt());
          this.#runOpen = this.#busy() || this.#waitsOnWork();
          this.#paused = this.#waitsOnWork()
            ? (this.#lastTurnAt ?? this.#now())
            : undefined;
          // An idle session that ended on its reply waits on the user, unless
          // its run is still open and waits on a background job. A restarted
          // host-agent hears no idle edge for it, so it says so here, flagged
          // as re-stated: the notifier pushes it only if it is new. A reply
          // an earlier omp process gave waits no more: the session was
          // reopened since.
          if (
            this.#snapshotTurnEnded &&
            this.#lastTurnAt !== undefined &&
            !this.#runOpen &&
            this.#sinceStart(this.#lastTurnAt) !== false
          )
            out.push({
              t: "attention",
              sessionId: this.#sessionId,
              reason: "idle",
              at: this.#lastTurnAt,
              restored: true,
            });
        }
        return out;
      }
      case "entry":
        return this.#liveEntry(frame.entry);
      case "event":
        return this.#eventFrames(frame.event);
      case "ui-request": {
        const { request } = frame;
        if (mirroredPlanReview(request)) {
          this.#hidden.add(request.reqId);
          return [];
        }
        if (this.#answered.has(request.reqId)) {
          this.#unconfirmed.delete(request.reqId);
          return [];
        }
        const step = this.#plan.shift();
        const next = step === undefined ? this.#formQueue.shift() : undefined;
        const steps =
          step !== undefined
            ? step.kind === request.kind &&
              (step.kind !== "select" ||
                optionLabels(request).includes(step.value))
              ? [step]
              : undefined
            : next === undefined
              ? undefined
              : fieldSteps(request, next);
        const [first, ...rest] = steps ?? [];
        if (first !== undefined) {
          const reply: UiResponse = {
            t: "ui-response",
            reqId: request.reqId,
            value: first.value,
          };
          if (next !== undefined) this.#plan = rest;
          this.#planned.add(request.reqId);
          this.#answered.set(request.reqId, reply);
          this.#sendGuest(reply);
          return [];
        }
        if (step !== undefined || next !== undefined) this.#dropForm();
        this.#plan = [];
        this.#unconfirmed.delete(request.reqId);
        this.#requests.set(request.reqId, request);
        return [this.#interactionFrame(request)];
      }
      case "ui-request-end":
        if (this.#hidden.delete(frame.reqId)) return [];
        this.#requests.delete(frame.reqId);
        this.#unconfirmed.delete(frame.reqId);
        this.#answered.delete(frame.reqId);
        if (this.#planned.delete(frame.reqId)) return [];
        return [
          {
            t: "interactionEnd",
            sessionId: this.#sessionId,
            id: interactionId(frame.reqId),
            reason: "resolved",
          },
        ];
      case "bye":
        return this.#end({ t: "bye", sessionId: this.#sessionId });
      case "error":
        return [];
    }
  }

  /** The session is over: `bye` tells the phone. */
  #end(bye: ByeFrame): UplinkFrame[] {
    // A job dies with its session. The phone interrupts open cards on `bye`,
    // but a backgrounded call's card is finished: it says here that its job
    // was cut off.
    const out: UplinkFrame[] = this.#interruptJobs(() => true);
    this.#detached.clear();
    // The host-agent forgets the session's agent list with it: a room
    // rejoined later lists them again.
    this.#agentsSent = "";
    this.#agentsShown = false;
    this.#ended = true;
    out.push(bye);
    return out;
  }

  /** omp's process is gone, and no goodbye came. While its run was open that
   *  was no exit but a crash or a kill, and the phone is told; nothing for a
   *  session that was at rest. */
  processGone(): UplinkFrame[] {
    if (this.#ended || !(this.#busy() || this.#paused !== undefined)) return [];
    return this.#end({
      t: "bye",
      sessionId: this.#sessionId,
      unexpected: true,
    });
  }

  /** Whether omp works on the session itself, as the room last told. Its agent
   *  list does not: the main agent stays `running` there from omp's start to
   *  its end (19.8.6), at rest too. */
  #busy(): boolean {
    return this.#wasStreaming || this.#retrying || this.#compacting;
  }

  /** Whether something that resumes the run works for the session: a subagent
   *  runs, or a call's background job. All a snapshot tells of an open run
   *  that streams nothing. */
  #waitsOnWork(): boolean {
    return (
      this.#subagentRuns() ||
      [...this.#detached.values()].some(
        ({ frame, since }) =>
          frame.status === "running" && since > this.#clearedAt,
      )
    );
  }

  #subagentRuns(): boolean {
    return this.#agents.some(
      ({ kind, status }) => kind === "sub" && status === "running",
    );
  }

  /** Whether `at` is from the time of the omp process that runs the session
   *  now (its main agent is as old as it); undefined when not known. */
  #sinceStart(at: number | undefined): boolean | undefined {
    const main = this.#agents.find((agent) => agent.kind === "main");
    if (main === undefined || at === undefined) return undefined;
    return at >= main.createdAt;
  }

  /** Translate an outbound (phone -> session) frame to a Collab guest frame, or null if not applicable. */
  downlink(frame: DownlinkFrame): GuestFrame | null {
    switch (frame.t) {
      case "prompt":
        // Phone prompts travel over the mode-aware IPC bridge, which carries
        // Queue, Steer, Aside, commands and file attachments. A native Collab
        // prompt only steers, or waits for the turn with `followUp` (omp 19.1+).
        return null;
      case "interrupt":
        return { t: "abort" };
      case "interactionReply": {
        const reqId = reqIdFromInteraction(frame.id);
        if (reqId === undefined) return null;
        const request = this.#requests.get(reqId);
        this.#plan = [];
        this.#formQueue = [];
        const reply = this.#reply(reqId, request, frame.response);
        if (reply !== null) this.#answered.set(reqId, reply);
        return reply;
      }
      case "agentChat":
        // omp steers a running subagent, revives a parked one first, and
        // answers only a failure (`error` "agent <id>: …").
        return {
          t: "agent-cmd",
          cmd: "chat",
          agentId: frame.agentId,
          text: frame.text,
        };
      default:
        return null;
    }
  }

  /** The phone's answer to `reqId` never reached omp (its hold expired): the
   *  request omp re-sends goes to the phone again, and no plan follows it. */
  answerLost(reqId: number): void {
    this.#answered.delete(reqId);
    this.#planned.delete(reqId);
    this.#plan = [];
    this.#formQueue = [];
  }

  #reply(
    reqId: number,
    request: CollabUiRequest | undefined,
    response: InteractionResponse,
  ): UiResponse | null {
    if (response.kind === "approval") {
      const approval = request ? approvalLabels(request) : undefined;
      if (!approval) return null;
      // The picked label goes to omp only when this request offers it and it
      // does what `decision` says; `decision` stays the authority.
      const { choice, decision } = response;
      const picked =
        choice !== undefined &&
        approval.labels.includes(choice) &&
        (choice === DENY_LABEL) === (decision === "deny")
          ? choice
          : undefined;
      const value =
        picked ?? (decision === "allow" ? approval.approve : DENY_LABEL);
      return { t: "ui-response", reqId, value };
    }
    if (response.kind === "form") {
      const [field, ...rest] = response.fields;
      if (field === undefined || request === undefined) return null;
      const steps = fieldSteps(request, field);
      if (steps === undefined) {
        // omp is not asking the field the phone answered first: answer it
        // as one question, and let the rest reach the phone one at a time.
        this.#dropForm();
        return this.#reply(reqId, request, {
          kind: "ask",
          answers: [fieldAnswerText(field)],
        });
      }
      const [first, ...more] = steps;
      this.#plan = more;
      this.#formQueue = rest;
      return { t: "ui-response", reqId, value: first?.value };
    }
    const answer = response.answers[0];
    if (answer === undefined || request?.kind !== "select")
      return { t: "ui-response", reqId, value: answer };
    const steps = answerPlan(request, answer);
    if (steps === undefined) {
      this.#askAgain(request);
      return null;
    }
    const [first, ...rest] = steps;
    this.#plan = rest;
    return { t: "ui-response", reqId, value: first?.value ?? answer };
  }

  /** The phone typed an answer to a select without `Other` (a phone built
   *  before `optionsOnly`): omp would record nothing for it, so nothing goes
   *  to omp. A row says why, and the question goes back to the phone. */
  #askAgain(request: CollabUiRequest): void {
    this.#emit({
      t: "controlError",
      sessionId: this.#sessionId,
      action: "interactionReply",
      code: "control-failed",
      message:
        "That question takes only its own options, not a typed answer. Pick one and send again.",
    });
    this.#emit(this.#interactionFrame(request));
  }

  /** The open `ask` whose arguments hold an HTML form, unless omp asked it
   *  differently from the phone's reading. omp runs one ask at a time. */
  #openForm(): AskForm | undefined {
    let form: AskForm | undefined;
    for (const [id, args] of this.#askArgs) {
      const html =
        typeof args === "object" && args !== null && "html" in args
          ? args.html
          : undefined;
      if (typeof html === "string" && !this.#formsFailed.has(id))
        form = { id, html };
    }
    return form;
  }

  /** Stop answering the open form from the phone's answers: what omp asks
   *  next reaches the phone one question at a time. */
  #dropForm(): void {
    this.#formQueue = [];
    const form = this.#openForm();
    if (form) this.#formsFailed.add(form.id);
  }

  /** Absorb the model/title/effort/context from a real host state so synthetic
   *  lifecycle states (agent/turn boundaries) can reuse the latest footer. */
  #absorbState(state: CollabSessionState): void {
    const model = state.model;
    if (model) {
      this.#model = model.name ?? model.id ?? this.#model;
      this.#modelId =
        model.provider === undefined || model.id === undefined
          ? undefined
          : `${model.provider}/${model.id}`;
      this.#modelName = model.name;
    }
    if (state.sessionName) this.#title = state.sessionName;
    if (state.cwd) this.#cwd = state.cwd;
    this.#thinkingLevel = state.thinkingLevel ?? this.#thinkingLevel;
    // An omp before 19.4.10 names neither: only its events tell.
    this.#compacting = state.isCompacting ?? this.#compacting;
    this.#retrying = state.isRetrying ?? this.#retrying;
    if (!this.#retrying) this.#retryWait = undefined;
    const usage = state.contextUsage;
    if (usage) {
      this.#contextPct = usage.percent ?? this.#contextPct;
      this.#contextTokens = usage.tokens ?? this.#contextTokens;
      this.#contextWindow = usage.contextWindow ?? this.#contextWindow;
    }
  }

  /** A state frame carrying the working flag, plus a one-shot idle `attention`
   *  when the session's run just ended (drives push). `loop` says how the
   *  model loop that stopped left the run: `ended`, or `paused` (omp resumes
   *  it by itself, after a retry or once a background job is done), which
   *  waits on nobody. A bare footer that stops streaming does not know: its
   *  loop's end decides. */
  #stateFrames(streaming: boolean, loop?: "ended" | "paused"): UplinkFrame[] {
    const out: UplinkFrame[] = [this.#stateFrame(streaming)];
    if (streaming) this.#runOpen = true;
    if (streaming || loop !== undefined)
      this.#paused = loop === "paused" ? this.#now() : undefined;
    if (loop === "ended" && this.#runOpen) {
      this.#runOpen = false;
      out.push({
        t: "attention",
        sessionId: this.#sessionId,
        reason: "idle",
        ...(this.#lastTurnAt === undefined ? {} : { at: this.#lastTurnAt }),
      });
    }
    this.#wasStreaming = streaming;
    return out;
  }
  #stateFrame(streaming: boolean): UplinkFrame {
    const frame: UplinkFrame = {
      t: "state",
      sessionId: this.#sessionId,
      model: this.#model,
      ...(this.#modelId === undefined ? {} : { modelId: this.#modelId }),
      ...(this.#modelName === undefined ? {} : { modelName: this.#modelName }),
      thinkingLevel: this.#thinkingLevel,
      contextPct: this.#contextPct,
      streaming,
      title: this.#title,
    };
    if (this.#contextTokens !== undefined) {
      frame.contextTokens = this.#contextTokens;
    }
    if (this.#contextWindow !== undefined) {
      frame.contextWindow = this.#contextWindow;
    }
    if (this.#compacting) frame.busy = "compacting";
    else if (this.#retrying) {
      frame.busy = "retrying";
      if (this.#retryWait) {
        frame.busyReason = this.#retryWait.reason;
        frame.busyUntil = this.#retryWait.until;
      }
    }
    return frame;
  }

  #interactionFrame(request: CollabUiRequest): UplinkFrame {
    const approval = approvalLabels(request);
    if (approval) {
      const [head = "", ...rest] = request.title.split("\n");
      const tool = /^Allow tool: (.+)$/.exec(head.trim())?.[1] ?? head.trim();
      const detail = rest.join("\n").trim();
      return {
        t: "interaction",
        sessionId: this.#sessionId,
        id: interactionId(request.reqId),
        payload: {
          kind: "approval",
          tool,
          ...(detail === "" ? {} : { reason: detail }),
          choices: approval.labels,
          decisions: approval.labels.map((label) =>
            label === DENY_LABEL ? "deny" : "allow",
          ),
          terminal: true,
        },
      };
    }
    const question: InteractionQuestion = { question: request.title };
    const options = optionsFrom(request);
    if (options) question.options = options;
    if (request.selectionMarker === "checkbox") {
      question.multi = true;
      // omp's own dialog entries are never picked, even when it marks `Other`.
      const checked = (request.checkedIndices ?? []).filter((index) => {
        const option = options?.[index];
        return option !== undefined && !DIALOG_LABELS.has(option.label);
      });
      if (checked.length > 0) question.checked = checked;
    }
    if (typeof request.initialIndex === "number")
      question.recommended = request.initialIndex;
    const labels = options?.map((option) => option.label) ?? [];
    // Typed text reaches omp only through its `Other` entry (`answerPlan`).
    if (request.kind === "select" && !labels.includes(OTHER_LABEL))
      question.optionsOnly = true;
    // Only omp's ask dialog offers `Other`; its chat-redirect entry skips the
    // ask and lets the turn go on. Any other select cannot be skipped.
    const skippable =
      request.kind === "select" &&
      labels.includes(OTHER_LABEL) &&
      labels.includes(CHAT_LABEL);
    // A field of omp's HTML form: the phone may show the whole form.
    const form = this.#openForm();
    return {
      t: "interaction",
      sessionId: this.#sessionId,
      id: interactionId(request.reqId),
      payload: {
        kind: "ask",
        questions: [question],
        ...(skippable ? { skipLabel: CHAT_LABEL } : {}),
        ...(form
          ? { form: { ...form, html: withLocalImages(this.#cwd, form.html) } }
          : {}),
      },
    };
  }

  /**
   * One chunk of a snapshot: every entry of every branch, in the order omp
   * wrote them, rendered in that order so rows key as they did live. The
   * last chunk tells the host's active branch: the path to the leaf the last
   * entry selects (omp's loader rule; an entry appended off the branch names
   * the leaf it left in place). The rows of every entry off it are named in
   * a `transcriptRewound`, so the host-agent and the phone drop them (the
   * last chunk's own are left out), and the entries are kept to show if the
   * host moves back onto them. A move made since the host's last write is
   * known from the bridge ({@link branchLeaf}), else it shows with the host's
   * next entry.
   */
  #snapshotChunk(
    entries: readonly CollabSessionEntry[],
    final: boolean,
  ): UplinkFrame[] {
    const out: UplinkFrame[] = [];
    for (const entry of entries) {
      if (startsTurn(entry)) out.push(...this.#closingRows());
      const frames = this.#entryFrames(entry, false);
      out.push(...frames, ...this.#settleJobs(entry));
      this.#snapshotLast = entry;
      if (entry.id === undefined) continue;
      if (entry.parentId !== undefined)
        this.#parents.set(entry.id, entry.parentId);
      this.#entryRows.set(entry.id, rowKeys(frames));
      this.#snapshotEntries.set(entry.id, entry);
      if (fromUser(entry)) this.#prompts.add(entry.id);
    }
    if (!final) return out;
    // While the session works, omp may still go on from its last error.
    if (!this.#wasStreaming && !this.#retrying)
      out.push(...this.#closingRows());
    const last = this.#snapshotLast;
    const snapshot = this.#snapshotEntries;
    this.#snapshotLast = undefined;
    this.#newest = last?.id;
    const told = this.#toldLeaf();
    this.#leaf =
      told !== undefined
        ? told
        : last === undefined
          ? null
          : last.activeLeafId !== undefined
            ? last.activeLeafId
            : (last.id ?? null);
    // A host that links entries past ones guests never receive (an older
    // omp) breaks the path: every entry shows, as before branches did.
    const branch = this.#pathTo(this.#leaf);
    const left = new Set<string>();
    if (branch)
      for (const [id, keys] of this.#entryRows) {
        if (branch.has(id)) continue;
        this.#entryRows.delete(id);
        const entry = snapshot.get(id);
        if (entry) this.#offBranch.set(id, entry);
        for (const key of keys) left.add(key);
      }
    snapshot.clear();
    if (left.size === 0) return out;
    // A row both branches show (a call's card a later frame repeats) stays.
    for (const keys of this.#entryRows.values())
      for (const key of keys) left.delete(key);
    this.#forgetCalls(left);
    return [
      ...out.filter((frame) => !hasKey(frame, left)),
      ...this.#rewound([...left]),
    ];
  }

  /** A live entry: when its parent is not the branch's newest entry, the
   *  host moved its active branch (a desk rewind, `/tree`) before writing
   *  it, and the rows off the new branch go first. An entry appended off
   *  the active branch shows nothing. */
  #liveEntry(entry: CollabSessionEntry): UplinkFrame[] {
    // Before the branch moves on, so the error stays with the turn it ended.
    const closing = startsTurn(entry) ? this.#closingRows() : [];
    return [
      ...closing,
      ...this.#liveEntryFrames(entry),
      ...this.#settleJobs(entry),
    ];
  }

  #liveEntryFrames(entry: CollabSessionEntry): UplinkFrame[] {
    const { id, parentId: parent } = entry;
    if (id === undefined || parent === undefined)
      return this.#entryFrames(entry, true);
    this.#parents.set(id, parent);
    this.#newest = id;
    if (fromUser(entry)) this.#prompts.add(id);
    if (typeof entry.activeLeafId === "string") {
      this.#offBranch.set(id, entry);
      return this.#followTold();
    }
    // A parent this translator does not know (omp before 19.4.6 links past
    // entries guests never receive) tells nothing about the branch.
    const moved =
      this.#leaf !== undefined &&
      parent !== this.#leaf &&
      (parent === null || this.#parents.has(parent));
    const out = moved ? this.#moveTo(parent) : [];
    this.#leaf = id;
    const message = entry.type === "message" ? entry.message : undefined;
    const timestamp =
      message?.role === "assistant" ? epochMs(message.timestamp) : undefined;
    const msgId =
      timestamp === undefined ? undefined : this.#streamedIds.get(timestamp);
    if (timestamp !== undefined) this.#streamedIds.delete(timestamp);
    // An assistant message omp wrote whole, never streamed (a cut copy of
    // a message, `/tree` to one of its parts), shows as a snapshot shows it,
    // its calls ended by the results that follow it.
    const whole = timestamp !== undefined && msgId === undefined;
    const frames = this.#entryFrames(entry, !whole);
    const keys = rowKeys(frames);
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      // A streamed one's rows went out with its events, under the id its
      // end took.
      if (msgId !== undefined)
        keys.push(`m:${msgId}`, `m:${thinkingRowId(msgId)}`);
      for (const block of message.content)
        if (block.type === "toolCall" && block.id) {
          keys.push(`t:${block.id}`);
          if (whole) this.#wholeCalls.add(block.id);
        }
    }
    this.#entryRows.set(id, keys);
    if (message?.role === "assistant") this.#failedEntry = id;
    // One written whole ends no run that would show its error.
    if (whole) frames.push(...this.#closingRows());
    out.push(...frames, ...this.#followTold());
    return out;
  }

  /** The session's bridge says where its active branch ends: a room tells
   *  its guests of a move only with the next entry. It can come before the
   *  room's own frames, so it waits until the entry it counts as the newest
   *  is here. */
  branchLeaf(frame: BranchLeafFrame): UplinkFrame[] {
    this.#told = frame;
    return this.#followTold();
  }

  /** The session's bridge says omp's `/clear` emptied the conversation at
   *  `at`. A run that waited on work of its own then is over. */
  cleared(at: number): void {
    this.#clearedAt = at;
    if (this.#paused === undefined || this.#paused > at) return;
    this.#paused = undefined;
    this.#runOpen = false;
  }

  /** Move to where the bridge says the active branch ends. */
  #followTold(): UplinkFrame[] {
    const leaf = this.#toldLeaf();
    if (leaf === undefined || leaf === this.#leaf || !this.#pathTo(leaf))
      return [];
    this.#leaf = leaf;
    return this.#moveTo(leaf);
  }

  /** The active branch's newest entry this room sent, as the bridge last
   *  said it; undefined when it said nothing about the entries sent so far. */
  #toldLeaf(): string | null | undefined {
    const told = this.#told;
    if (!told || this.#newest === undefined) return undefined;
    if (!told.newest.includes(this.#newest)) return undefined;
    return told.leaf.find((id) => id === null || this.#parents.has(id));
  }

  /** The rows keyed `keys` left the active branch: nothing more is told of
   *  their calls, which would bring a card back. */
  #forgetCalls(keys: Iterable<string>): void {
    for (const key of keys) {
      if (!key.startsWith("t:")) continue;
      const callId = key.slice(2);
      this.#toolCards.delete(callId);
      this.#streamed.delete(callId);
      this.#detached.delete(callId);
      this.#askArgs.delete(callId);
    }
  }

  /** The host's active branch now ends at entry `leaf`: drop the rows of
   *  every entry off it, and show the entries on it not shown yet, which a
   *  snapshot kept. One this translator never had (shown and dropped live
   *  before) makes the room send its snapshot again. */
  #moveTo(leaf: string | null): UplinkFrame[] {
    const branch = this.#pathTo(leaf);
    if (!branch) return [];
    const dropped: string[] = [];
    for (const [id, keys] of this.#entryRows) {
      if (branch.has(id)) continue;
      this.#entryRows.delete(id);
      dropped.push(...keys);
    }
    this.#forgetCalls(dropped);
    const out = dropped.length > 0 ? this.#rewound(dropped) : [];
    for (const id of [...branch].reverse()) {
      if (this.#entryRows.has(id)) continue;
      const entry = this.#offBranch.get(id);
      if (!entry) {
        this.#resync();
        return out;
      }
      this.#offBranch.delete(id);
      if (startsTurn(entry)) out.push(...this.#closingRows());
      const frames = this.#entryFrames(entry, false);
      this.#entryRows.set(id, rowKeys(frames));
      out.push(...frames, ...this.#settleJobs(entry));
    }
    out.push(...this.#closingRows(), ...this.#deadJobs());
    return out;
  }

  /** The ids on the path from `leaf` to the root, newest first; undefined
   *  when a parent on the way is one this translator does not know, or the
   *  links loop. */
  #pathTo(leaf: string | null): Set<string> | undefined {
    const path = new Set<string>();
    let at = leaf;
    while (at !== null) {
      if (path.has(at)) return undefined;
      path.add(at);
      const parent = this.#parents.get(at);
      if (parent === undefined) return undefined;
      at = parent;
    }
    return path;
  }

  /** The phone and the host-agent drop the rows keyed `dropped`. */
  #rewound(dropped: string[]): UplinkFrame[] {
    return [{ t: "transcriptRewound", sessionId: this.#sessionId, dropped }];
  }

  #entryFrames(entry: CollabSessionEntry, live: boolean): UplinkFrame[] {
    if (entry.type === "message" && entry.message) {
      const message = entry.message;
      const role = message.role;
      if (DESK_ROLES.has(role)) return [];
      if (!live)
        this.#snapshotTurnEnded =
          role === "assistant" && message.stopReason !== "toolUse";
      const at = epochMs(message.timestamp);
      if (role === "assistant" && at !== undefined) this.#lastTurnAt = at;
      if (role === "toolResult") {
        // Live tool output arrives via tool_execution events; only the historical
        // snapshot reconstructs a finished tool. The result message carries the
        // call id + tool name, so the card merges with its start (below). An
        // `ask` shows as an interaction while open; once answered its call ends
        // as a card holding the question and the answer. A result of a call
        // omp wrote whole (never run live) ends its card here.
        if (
          live &&
          !(
            message.toolCallId !== undefined &&
            this.#wholeCalls.delete(message.toolCallId)
          )
        )
          return [];
        const todos = this.#todosFrame(message.toolName, message);
        if (todos) this.#snapshotTodos = todos;
        if (message.toolName === "ask") {
          const callId = message.toolCallId ?? entry.id ?? `t${++this.#seq}`;
          return [
            this.#askCard(
              callId,
              message.isError ? "error" : "done",
              message,
              at,
            ),
          ];
        }
        const callId = message.toolCallId ?? entry.id ?? `t${++this.#seq}`;
        // A reply write showed as prose at its call; it has no card to end.
        if (this.#replyWrites.delete(callId)) return [];
        const card = this.#toolCards.get(callId);
        this.#toolCards.delete(callId);
        this.#streamed.delete(callId);
        const status = toolEndStatus(message, message.isError === true);
        if (status === "running") {
          // What the job showed or ended with live says more than the result
          // its call returned with.
          const settled = this.#jobCards.get(callId);
          const seen = settled ?? this.#detached.get(callId)?.frame;
          if (seen) {
            const frame = at === undefined ? seen : { ...seen, at };
            if (settled) return [frame];
            return this.#detach({ ...frame, status }, card, message, true);
          }
        }
        const replies = this.#replyFrames(callId, message, at);
        const frame = this.#tool(
          callId,
          card?.name ?? message.toolName ?? "",
          "end",
          status,
          toolPreview(card, message.content),
          card?.title,
          this.#keepOutput(callId, message.content),
          toolDiff(message, card?.file),
          at,
        );
        return [
          ...(status === "running"
            ? this.#detach(frame, card, message, true)
            : [frame]),
          ...replies,
        ];
      }
      // A live assistant entry was streamed already, through its events.
      if (live && role === "assistant") return [];
      const text = extractText(message.content);
      const timestamp = epochMs(message.timestamp);
      // A reply keys its row as it streamed; every one takes its occurrence,
      // text or not. A user message keeps its entry id, the same live and in
      // a snapshot, and always gets a row: an image sent without words
      // settles the phone's copy of it too.
      const msgId =
        role === "assistant" && timestamp !== undefined
          ? ((entry.id === undefined
              ? undefined
              : this.#entryMsgIds.get(entry.id)) ??
            this.#ids.end("assistant", timestamp, text))
          : (entry.id ?? `e${++this.#seq}`);
      if (role === "assistant") {
        if (entry.id !== undefined) this.#entryMsgIds.set(entry.id, msgId);
        this.#failed.ended(msgId, message, timestamp);
        this.#failedEntry = entry.id;
      }
      const out: UplinkFrame[] = [];
      if (role === "assistant") {
        // The order the rows took live: the reasoning, the text, then the
        // calls, which run once the message has ended.
        const thinking = extractThinking(message.content);
        if (thinking)
          out.push(
            this.#msg(
              thinkingRowId(msgId),
              "end",
              "thinking",
              thinking,
              timestamp,
            ),
          );
        if (text)
          out.push(
            this.#msg(
              msgId,
              "end",
              "assistant",
              text,
              timestamp ?? epochMs(entry.timestamp),
            ),
          );
        const { content } = message;
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type !== "toolCall" || !block.id) continue;
          if (block.name === "ask") {
            // Open, it shows as an interaction; its result makes the card.
            this.#askArgs.set(block.id, block.arguments);
            continue;
          }
          const reply = replyWriteText(block.name ?? "", block.arguments);
          if (reply !== undefined) {
            this.#replyWrites.add(block.id);
            if (reply.trim() !== "")
              out.push(
                this.#msg(
                  replyRowId(block.id),
                  "end",
                  "assistant",
                  reply,
                  timestamp,
                ),
              );
            continue;
          }
          const card = describeToolCall(
            block.name ?? "",
            block.arguments,
            block.intent,
          );
          this.#toolCards.set(block.id, card);
          out.push(
            this.#tool(
              block.id,
              card.name,
              "start",
              "running",
              card.argument,
              card.title,
              false,
              undefined,
              timestamp,
            ),
          );
        }
      }
      if (role === "developer") {
        // omp's injected reminders (style-rule hits, notices) are for the model:
        // the phone shows them as a collapsed notice, labelled by their reason.
        if (text)
          out.push(
            this.#msg(
              msgId,
              "end",
              "system",
              text,
              timestamp ?? epochMs(entry.timestamp),
              reminderReason(text),
            ),
          );
      } else if (role !== "assistant" && (text || role === "user"))
        out.push(
          this.#msg(
            msgId,
            "end",
            role,
            text,
            timestamp ?? epochMs(entry.timestamp),
          ),
        );
      // The photos sent with a prompt show in its bubble, after the row they
      // anchor to. Only live: a snapshot comes again with every reconnect.
      if (live && role === "user")
        for (const [i, image] of imageBlocks(message.content).entries())
          out.push(
            ...this.#mediaFor(
              `${msgId}:${i}`,
              { kind: "message", msgId },
              image,
            ),
          );
      return out;
    }
    if (entry.type === "custom_message" && entry.display !== false) {
      if (entry.customType === BTW_INJECT_KIND) {
        // A request a `/btw` side answer passed to the session: the user's
        // message, labelled as one (omp's `btw → main` row), with the photos
        // of the question it answers (only live, as a prompt's).
        const msgId = entry.id ?? `c${++this.#seq}`;
        const out: UplinkFrame[] = [
          this.#msg(
            msgId,
            "end",
            "user",
            extractText(entry.content),
            epochMs(entry.timestamp),
            BTW_INJECT_KIND,
          ),
        ];
        if (live)
          for (const [i, image] of imageBlocks(entry.content).entries())
            out.push(
              ...this.#mediaFor(
                `${msgId}:${i}`,
                { kind: "message", msgId },
                image,
              ),
            );
        return out;
      }
      // A skill run (`/skill:<name>`, typed at the desk or sent from the
      // phone) is the user's message: what they typed, not the skill's body
      // omp hands the model.
      const skill =
        entry.customType === "skill-prompt"
          ? CollabSkillPromptDetailsSchema.safeParse(entry.details)
          : undefined;
      const typed = skill?.success ? skill.data.prompt.trim() : "";
      const text = typed || extractText(entry.content);
      if (!text) return [];
      const prompt = entry.customType === "collab-prompt" || typed !== "";
      const row = this.#msg(
        entry.id ?? `c${++this.#seq}`,
        "end",
        prompt ? "user" : "system",
        text,
        epochMs(entry.timestamp),
        prompt ? undefined : entry.customType,
      );
      const jobs =
        entry.customType === ASYNC_RESULT
          ? CollabJobEndsSchema.safeParse(entry.details)
          : undefined;
      const outcome = jobsOutcome(
        jobs?.data?.jobs?.map(({ status }) => status) ?? [],
      );
      return [outcome === undefined ? row : { ...row, outcome }];
    }
    return [];
  }

  #eventFrames(event: CollabAgentEvent): UplinkFrame[] {
    switch (event.type) {
      case "message_start":
      case "message_update":
        return this.#streamAssistant(event, false);
      case "message_end":
        return this.#streamAssistant(event, true);
      case "tool_execution_start":
        return this.#toolEvent(event, "start", "running");
      case "tool_execution_update":
        return this.#toolEvent(event, "update", "running");
      case "tool_execution_end":
        return this.#toolEvent(
          event,
          "end",
          toolEndStatus(event.result, event.isError === true),
        );
      case "agent_start":
      case "turn_start":
        // The model runs again, so a compaction before it is over. A retry
        // ends only once its request succeeds; the room's state says so.
        this.#compacting = false;
        this.#retryWait = undefined;
        return this.#stateFrames(true);
      case "auto_retry_start":
        this.#failed.retryStarted();
        this.#retrying = true;
        this.#retryWait = {
          reason: turnErrorTitle(event.errorMessage ?? ""),
          // omp's delay carries fractions of a millisecond.
          until: Math.round(this.#now() + (event.delayMs ?? 0)),
        };
        return [this.#stateFrame(this.#wasStreaming)];
      case "auto_retry_end":
        this.#failed.retryEnded(event.success === true, event.finalError);
        // omp drops the entry of a reply that stayed empty from its branch;
        // the error that ended the run stays with the prompt.
        if (event.success !== true) this.#failedEntry = undefined;
        this.#retrying = false;
        this.#retryWait = undefined;
        return [this.#stateFrame(this.#wasStreaming)];
      case "notice":
        return this.#noticeFrames(event);
      case "auto_compaction_end": {
        const failure = compactionFailure(event);
        const told = this.#lastNotice;
        this.#lastNotice = undefined;
        return failure === undefined || failure.text === told
          ? []
          : this.#notice(failure.text, failure.kind);
      }
      case "agent_end":
        if (event.isTerminal !== false) {
          this.#retrying = false;
          this.#retryWait = undefined;
        }
        // omp ends every call it ran, aborted ones too; a call it left open
        // would show running forever. Async `task` calls ended at their own
        // `tool_execution_end` already, so their background progress stays.
        return [
          ...this.#interrupt(),
          // A run ends only once no job can resume it.
          ...(event.isTerminal === true ? this.#deadJobs(true) : []),
          ...(event.isTerminal !== false || event.awaitingAsyncWork === true
            ? this.#closingRows()
            : []),
          ...this.#stateFrames(
            false,
            event.isTerminal === false ? "paused" : "ended",
          ),
        ];
      default:
        return [];
    }
  }

  /** What the turn that ended last leaves below it, if it is still to be
   *  shown: its error, or that its reply was cut off, and the notice of the
   *  cost cap that stopped it. Its row leaves with the entry it belongs to; a
   *  refusal has none, and leaves with its prompt. */
  #closingRows(): UplinkFrame[] {
    const row = this.#failed.take();
    const cost = this.#costNotice;
    this.#costNotice = undefined;
    const out: UplinkFrame[] = [];
    if (row !== undefined) {
      const frame = this.#msg(
        row.msgId,
        "end",
        "system",
        row.text,
        row.at,
        row.kind,
      );
      this.#attach(frame, this.#failedEntry);
      out.push(frame);
    }
    if (cost !== undefined && !row?.text.includes(cost))
      out.push(...this.#notice(cost, OMP_ERROR_KIND));
    return out;
  }

  /** `frame` leaves the transcript with entry `id`, else with the prompt the
   *  branch last came from. */
  #attach(frame: MsgFrame, id = this.#lastPrompt()): void {
    if (typeof id === "string")
      this.#entryRows.get(id)?.push(transcriptRowKey(frame));
  }

  /** The user's newest message on the active branch, else its newest entry. */
  #lastPrompt(): string | null | undefined {
    const leaf = this.#leaf;
    if (typeof leaf !== "string") return leaf;
    for (const id of this.#pathTo(leaf) ?? [])
      if (this.#prompts.has(id)) return id;
    return leaf;
  }

  /** A row of the host-agent's own on why this session cannot be followed;
   *  the same `id` never shows twice. */
  hostError(id: string, text: string): UplinkFrame {
    return this.#msg(id, "end", "system", text, this.#now(), OMP_ERROR_KIND);
  }

  /** What omp told the user at the desk, as far as the phone shows it. */
  #noticeFrames(event: CollabAgentEvent): UplinkFrame[] {
    const kind = noticeKind(event);
    if (kind === undefined || typeof event.message !== "string") return [];
    const text = event.message;
    if (event.source === COST_GATE_SOURCE && kind === OMP_ERROR_KIND) {
      // Of a prompt it refuses to start no turn tells.
      if (!this.#wasStreaming) return this.#notice(text, kind);
      this.#costNotice = text;
      return [];
    }
    // omp gave up on replies that stopped at the output limit: this says so,
    // and the last of them, which it dropped, needs no word of its own.
    if (event.source === COMPACTION_SOURCE && event.level === "error")
      this.#failed.resumed();
    this.#lastNotice = text;
    return this.#notice(text, kind);
  }

  /** One of omp's own messages as a row. No entry holds it, so its id names
   *  its time: a restarted host-agent never reuses it. */
  #notice(text: string, kind: NoticeKind): MsgFrame[] {
    const at = this.#now();
    const frame = this.#msg(
      `notice-${at}-${++this.#seq}`,
      "end",
      "system",
      text.slice(0, TURN_ERROR_MAX),
      at,
      kind,
    );
    this.#attach(frame);
    return [frame];
  }

  #streamAssistant(event: CollabAgentEvent, isEnd: boolean): UplinkFrame[] {
    const message = event.message;
    if (
      !message ||
      typeof message !== "object" ||
      message.role !== "assistant"
    ) {
      if (isEnd) this.#endStream();
      return [];
    }
    // On omp 19.0.1 an `ask` form's first field reached a guest before the
    // call's `tool_execution_start`; the message's end comes before the call
    // runs and holds its arguments (the form's HTML).
    if (isEnd && Array.isArray(message.content))
      for (const block of message.content)
        if (block.type === "toolCall" && block.id && block.name === "ask")
          this.#askArgs.set(block.id, block.arguments);
    const text = extractText(message.content);
    // omp gives a message no id, but all its events share one timestamp: it
    // keys the row, as it keys the message's snapshot entry, so a reconnect's
    // snapshot and a restarted translator land on the same rows instead of
    // doubling them or reusing a synthetic id. A message without one streams
    // under a synthetic id until it ends.
    const timestamp = epochMs(message.timestamp);
    // omp's trailing snapshot after `message_end` repeats the ended reply.
    if (
      !isEnd &&
      timestamp !== undefined &&
      this.#ids.repeatsEnded("assistant", timestamp, text)
    )
      return [];
    if (!isEnd) this.#failed.resumed();
    const id =
      timestamp === undefined
        ? (this.#streamKey ?? `a${++this.#seq}`)
        : isEnd
          ? this.#ids.end("assistant", timestamp, text)
          : this.#ids.id("assistant", timestamp);
    const streamed = this.#streamId === id;
    const content = message.content;
    // A thinking block is over once the stream says so or another block
    // follows it; the message's end closes it in any case.
    const thinkingDone =
      isEnd ||
      event.assistantMessageEvent?.type === "thinking_end" ||
      (Array.isArray(content) && content.at(-1)?.type !== "thinking");
    const out = this.#thinkingFrames(
      thinkingRowId(id),
      extractThinking(content),
      thinkingDone,
      timestamp,
    );
    if (isEnd) {
      this.#endStream();
      this.#failed.ended(id, message, timestamp);
      this.#failedEntry = undefined;
      if (timestamp !== undefined) {
        this.#lastTurnAt = timestamp;
        this.#streamedIds.set(timestamp, id);
        // Its entry follows at once; one that never came is long gone.
        for (const key of this.#streamedIds.keys()) {
          if (this.#streamedIds.size <= 64) break;
          this.#streamedIds.delete(key);
        }
      }
      if (text || streamed)
        out.push(this.#msg(id, "end", "assistant", text, timestamp));
      // The image files the reply embeds, read now that its text is whole.
      // Only live, as a prompt's photos.
      for (const [i, { src, image }] of replyImages(this.#cwd, text).entries())
        out.push(
          ...this.#mediaFor(
            `${id}:src${i}`,
            { kind: "message", msgId: id },
            image,
            image.name,
            src,
          ),
        );
      return out;
    }
    this.#streamKey = id;
    if (!text) return out;
    this.#streamId = id;
    out.push(
      this.#msg(
        id,
        streamed ? "update" : "start",
        "assistant",
        text,
        timestamp,
      ),
    );
    return out;
  }

  #endStream(): void {
    this.#streamId = null;
    this.#streamKey = null;
    this.#thinking = null;
  }

  /** The frame, if any, that brings the thinking row `rowId` up to `text`:
   *  live updates at most every {@link THINKING_THROTTLE_MS}, the block's end
   *  always, and nothing that repeats what the row last showed. */
  #thinkingFrames(
    rowId: string,
    text: string,
    done: boolean,
    at: number | undefined,
  ): UplinkFrame[] {
    if (!text) return [];
    const now = this.#now();
    const row = this.#thinking?.id === rowId ? this.#thinking : null;
    if (row && row.text === text && (row.ended || !done)) return [];
    if (row && !done && now - row.at < THINKING_THROTTLE_MS) return [];
    this.#thinking = { id: rowId, text, at: now, ended: done };
    const phase = done ? "end" : row ? "update" : "start";
    return [this.#msg(rowId, phase, "thinking", text, at)];
  }

  /** An `ask` call's events: nothing while it waits (the interaction shows
   *  the question), then one card at its end, row `callId` live and in a
   *  snapshot alike so a replay updates it in place. */
  #askEvent(
    event: CollabAgentEvent,
    phase: "start" | "update" | "end",
    status: string,
  ): UplinkFrame[] {
    const callId = event.toolCallId;
    if (!callId) return [];
    if (phase === "start" && event.args !== undefined)
      this.#askArgs.set(callId, event.args);
    if (phase !== "end") return [];
    return [this.#askCard(callId, status, event.result)];
  }

  /** The card of a finished `ask`: its question and the answer it got. */
  #askCard(
    callId: string,
    status: string,
    result: unknown,
    at?: number,
  ): UplinkFrame {
    // A rejoin's snapshot ends earlier asks too: only the open form's end
    // drops the answers still queued for it.
    if (this.#openForm()?.id === callId) this.#formQueue = [];
    const card = askResultCard(this.#askArgs.get(callId), result);
    this.#askArgs.delete(callId);
    this.#formsFailed.delete(callId);
    return this.#tool(
      callId,
      "ask",
      "end",
      status,
      card.preview,
      card.title,
      false,
      undefined,
      at,
    );
  }

  #toolEvent(
    event: CollabAgentEvent,
    phase: "start" | "update" | "end",
    status: string,
  ): UplinkFrame[] {
    if (!event.toolCallId) return [];
    if (event.toolName === "ask") return this.#askEvent(event, phase, status);
    const callId = event.toolCallId;
    // omp 19.6.1 has no `out://` reply channel any more: a live call is
    // always a card. Only a snapshot's stored calls can be replies.
    if (phase === "start") {
      const card = describeToolCall(
        event.toolName ?? "",
        event.args,
        event.intent,
      );
      this.#toolCards.set(callId, card);
      return [
        this.#tool(callId, card.name, phase, status, card.argument, card.title),
      ];
    }
    const card = this.#toolCards.get(callId);
    const name = card?.name ?? event.toolName ?? "";
    if (phase === "update") {
      // No card means the call already ended. Only a backgrounded call's job
      // reports after that; any other late update would reopen the phone's
      // finished card and replace the agent's retained end frame.
      if (!card) return this.#jobUpdate(callId, event.partialResult);
      const preview = toolPreview(card, event.partialResult);
      this.#streamed.set(callId, preview);
      return [this.#tool(callId, name, phase, status, preview, card.title)];
    }
    this.#toolCards.delete(callId);
    this.#streamed.delete(callId);
    const result = event.result;
    const todos = this.#todosFrame(event.toolName, result);
    const frame = this.#tool(
      callId,
      name,
      phase,
      status,
      toolPreview(card, result),
      card?.title,
      this.#keepOutput(callId, result),
      toolDiff(result, card?.file),
    );
    return [
      ...(status === "running"
        ? this.#detach(frame, card, result, false)
        : [frame]),
      ...this.#mediaFrames(
        callId,
        typeof result === "object" && result !== null && "content" in result
          ? result.content
          : undefined,
        card?.file,
      ),
      ...(todos ? [todos] : []),
    ];
  }

  /** The todo list a `todo` call's result (or its `toolResult` message)
   *  carries, unless the call only read it (`view`); capped to what a
   *  `todos` frame holds. */
  #todosFrame(
    toolName: string | undefined,
    result: unknown,
  ): TodosFrame | undefined {
    if (
      toolName !== "todo" ||
      typeof result !== "object" ||
      result === null ||
      !("details" in result)
    )
      return undefined;
    const details = CollabTodoDetailsSchema.safeParse(result.details);
    if (!details.success || details.data.op === "view") return undefined;
    return {
      t: "todos",
      sessionId: this.#sessionId,
      phases: details.data.phases
        .slice(0, TODO_PHASES_MAX)
        .map(({ name, tasks }) => ({
          name,
          tasks: tasks
            .slice(0, TODO_TASKS_MAX)
            .map(({ content, status }) => ({ content, status })),
        })),
    };
  }

  /** The `agents` frame the session's agent list calls for now, if it
   *  changed: one row per agent the phone can show, with its subagent's
   *  latest progress. Nothing while the list never held more than the main
   *  agent. */
  #agentsFrames(): UplinkFrame[] {
    let listed = this.#agents.filter(
      (agent) => agent.kind === "main" || agent.kind === "sub",
    );
    if (!this.#agentsShown && listed.every((agent) => agent.kind === "main"))
      return [];
    if (listed.length > AGENTS_MAX) {
      // The main agent and the subagents active last.
      const kept = new Set(
        [...listed]
          .sort(
            (a, b) =>
              Number(b.kind === "main") - Number(a.kind === "main") ||
              b.lastActivity - a.lastActivity,
          )
          .slice(0, AGENTS_MAX),
      );
      listed = listed.filter((agent) => kept.has(agent));
    }
    const now = this.#now();
    const agents = listed.map((agent): AgentRow => {
      const progress = this.#progress.get(agent.id);
      const running = agent.status === "running";
      // omp names the retry until its request succeeds; once that is out, the
      // agent waits no more.
      const retry =
        running && progress?.retry && progress.retry.until > now
          ? progress.retry
          : undefined;
      // omp's `displayName` is the agent's type, shared by every agent of
      // that type; one revived from its transcript has its id there instead.
      const type =
        agent.displayName === agent.id ? progress?.type : agent.displayName;
      return {
        id: agent.id,
        // Its own name is the last part of its id: omp ids a subagent by the
        // unique name it was spawned under, after its parent's id and a dot
        // (`Parent.Child`); a name holds no dot.
        name: agent.id.slice(agent.id.lastIndexOf(".") + 1),
        ...(agent.kind === "sub" && type ? { type } : {}),
        kind: agent.kind === "main" ? "main" : "sub",
        ...(agent.parentId ? { parentId: agent.parentId } : {}),
        status: agent.status,
        createdAt: agent.createdAt,
        lastActivity: agent.lastActivity,
        hasTranscript: agent.hasSessionFile,
        // Only a running agent does something now, and not while it waits.
        ...(progress?.activity === undefined || !running || retry
          ? {}
          : { activity: progress.activity }),
        ...(progress?.tokens === undefined ? {} : { tokens: progress.tokens }),
        ...(progress?.outcome === undefined || running
          ? {}
          : { outcome: progress.outcome }),
        ...(retry
          ? { retryReason: retry.reason, retryUntil: retry.until }
          : {}),
      };
    });
    const json = JSON.stringify(agents);
    if (json === this.#agentsSent) return [];
    this.#agentsSent = json;
    this.#agentsShown = true;
    return [{ t: "agents", sessionId: this.#sessionId, agents }];
  }

  /** Take the room's agent list. One that rests no more forgets how its last
   *  run ended: its `started` may have come while the guest was away. */
  #setAgents(agents: CollabAgentSnapshot[]): void {
    for (const { id, status } of agents) {
      const progress = this.#progress.get(id);
      if (
        progress?.outcome !== undefined &&
        status === "running" &&
        (this.agentStatus(id) ?? "running") !== "running"
      )
        progress.outcome = undefined;
    }
    this.#agents = agents;
  }

  /** Take a `task:subagent:progress` payload into its subagent's row. */
  #progressFrames(data: unknown): UplinkFrame[] {
    const parsed = CollabSubagentProgressSchema.safeParse(data);
    if (!parsed.success) return [];
    const { progress } = parsed.data;
    const { id, status, retryState: retry } = progress;
    const over = status !== undefined && Object.hasOwn(RUN_ENDS, status);
    this.#keepProgress(id, {
      activity: progressActivity(progress),
      tokens: progress.tokens,
      type: progress.agent,
      // A late report of an ended run says it still runs.
      outcome: over ? RUN_ENDS[status] : this.#progress.get(id)?.outcome,
      retry:
        retry && !over
          ? {
              reason: turnErrorTitle(retry.errorMessage),
              until: Math.round(retry.startedAtMs + retry.delayMs),
            }
          : undefined,
    });
    return this.#agentsFrames();
  }

  /** Take a `task:subagent:lifecycle` payload: a run of the subagent started,
   *  or ended. */
  #lifecycleFrames(data: unknown): UplinkFrame[] {
    const parsed = CollabSubagentLifecycleSchema.safeParse(data);
    if (!parsed.success) return [];
    const { id, status } = parsed.data;
    const last = this.#progress.get(id);
    this.#keepProgress(id, {
      activity: last?.activity,
      tokens: last?.tokens,
      type: last?.type,
      outcome: RUN_ENDS[status],
      retry: undefined,
    });
    return this.#agentsFrames();
  }

  #keepProgress(agentId: string, progress: AgentProgress): void {
    this.#progress.delete(agentId);
    this.#progress.set(agentId, progress);
    for (const id of this.#progress.keys()) {
      if (this.#progress.size <= PROGRESS_MAX) break;
      this.#progress.delete(id);
    }
  }

  /** The status omp's agent list gives `agentId` (`running`, `idle`,
   *  `parked`, `aborted`), undefined for one it does not list. */
  agentStatus(agentId: string): string | undefined {
    return this.#agents.find((agent) => agent.id === agentId)?.status;
  }

  /** The rows the session-file `entries` of an agent's transcript (read in
   *  order, a few at a time) add or change, titled and previewed as a
   *  snapshot shows them. A call stays open (`start`) until the entry with
   *  its result is read, which ends it under the same `callId`. While the
   *  agent is `running` it may still go on from an error it ended on, and its
   *  background jobs may still end. */
  transcriptRows(
    entries: readonly CollabSessionEntry[],
    running: boolean,
  ): (MsgFrame | ToolFrame)[] {
    const out: UplinkFrame[] = [];
    for (const entry of entries) {
      if (startsTurn(entry)) out.push(...this.#closingRows());
      out.push(...this.#entryFrames(entry, false), ...this.#settleJobs(entry));
    }
    if (!running) out.push(...this.#closingRows(), ...this.#deadJobs(true));
    return out.filter((frame) => frame.t === "msg" || frame.t === "tool");
  }

  /** The replies a stored result carries (`details.replies`, what the call's
   *  commands wrote to `out://` before omp 19.6.1), as assistant prose under
   *  the rows the bridge's backfill uses too. */
  #replyFrames(callId: string, result: unknown, at?: number): UplinkFrame[] {
    return toolReplies(result).map((text, i) =>
      this.#msg(replyRowId(callId, i), "end", "assistant", text, at),
    );
  }

  /** The call of `frame` returned while the job `result` names runs: follow
   *  it. omp reuses the id of a job that is gone, so an earlier call still
   *  waiting for a job of that id is cut off. */
  #detach(
    frame: ToolFrame,
    card: ToolCard | undefined,
    result: unknown,
    restored: boolean,
  ): UplinkFrame[] {
    const { callId } = frame;
    const jobs = new Map<string, string | undefined>();
    for (const id of jobIds(result)) jobs.set(id, undefined);
    this.#detached.delete(callId);
    const reused = (call: DetachedCall): boolean =>
      [...call.jobs.keys()].some((id) => jobs.has(id));
    const gone = this.#interruptJobs(reused);
    for (const [id, call] of this.#detached)
      if (reused(call)) this.#detached.delete(id);
    this.#detached.set(callId, {
      card: card ?? describeToolCall(frame.name, undefined),
      frame,
      jobs,
      since: frame.at ?? this.#now(),
      restored,
    });
    return [...gone, frame];
  }

  /** A backgrounded call's job update: its output in the finished card,
   *  status `running` until a frame reports the state the job settled in. */
  #jobUpdate(callId: string, partial: unknown): UplinkFrame[] {
    const call = this.#detached.get(callId);
    const state = jobState(partial);
    if (!call || state === undefined) return [];
    const { card } = call;
    const preview = toolPreview(card, partial);
    if (state === "running") {
      call.frame = this.#tool(
        callId,
        card.name,
        "end",
        "running",
        preview,
        card.title,
      );
      return [call.frame];
    }
    return [
      this.#jobCard(
        this.#tool(
          callId,
          card.name,
          "end",
          JOB_STATUS[state] ?? "done",
          preview,
          card.title,
          this.#keepOutput(callId, partial),
        ),
      ),
    ];
  }

  /** `frame` shows how its call's jobs ended: nothing more is told of them. */
  #jobCard(frame: ToolFrame): ToolFrame {
    this.#detached.delete(frame.callId);
    this.#jobCards.set(frame.callId, frame);
    for (const callId of this.#jobCards.keys()) {
      if (this.#jobCards.size <= JOB_CARDS_MAX) break;
      this.#jobCards.delete(callId);
    }
    return frame;
  }

  /** End the cards of the calls whose background jobs `entry` says ended,
   *  each once all of its jobs did. A job's end holds on every branch, so
   *  these are no rows of the entry. */
  #settleJobs(entry: CollabSessionEntry): UplinkFrame[] {
    if (this.#detached.size === 0) return [];
    const ended = endedJobs(entry);
    if (ended.size === 0) return [];
    const out: UplinkFrame[] = [];
    for (const { frame, jobs } of [...this.#detached.values()]) {
      let told = false;
      for (const id of jobs.keys()) {
        const status = ended.get(id);
        if (status === undefined) continue;
        jobs.set(id, status);
        told = true;
      }
      const ends = [...jobs.values()];
      if (!told || ends.includes(undefined)) continue;
      const status = JOB_STATUS[jobsOutcome(ends) ?? "completed"] ?? "done";
      out.push(this.#jobCard({ ...frame, status }));
    }
    return out;
  }

  /** Mark the cards of the calls `cut` picks whose job showed as running as
   *  cut off. They are followed on: a job that lives after all says so. */
  #interruptJobs(cut: (call: DetachedCall) => boolean): ToolFrame[] {
    const out: ToolFrame[] = [];
    for (const call of this.#detached.values()) {
      if (call.frame.status === TOOL_INTERRUPTED || !cut(call)) continue;
      call.frame = { ...call.frame, status: TOOL_INTERRUPTED };
      out.push(call.frame);
    }
    return out;
  }

  /** The calls of the session's history whose job no entry ended and that can
   *  run no more. A job keeps its run open, so none outlives a run that
   *  `ended`, nor the omp process that started it. While nothing else works,
   *  a `task` needs a subagent that runs, and any other job a process known
   *  to be its own. */
  #deadJobs(ended = false): UplinkFrame[] {
    return this.#interruptJobs(({ restored, frame }) => {
      if (!restored) return false;
      const own = this.#sinceStart(frame.at);
      if (ended || own === false) return true;
      return (
        !this.#busy() &&
        !(frame.name === "task" ? this.#subagentRuns() : own === true)
      );
    });
  }

  /** End every call still open, status `interrupted`: the run that made it
   *  is over. Its card keeps what it showed: the output streamed so far, else
   *  its argument. */
  #interrupt(): UplinkFrame[] {
    const out = [...this.#toolCards].map(([callId, card]) =>
      this.#tool(
        callId,
        card.name,
        "end",
        TOOL_INTERRUPTED,
        this.#streamed.get(callId) ?? card.argument,
        card.title,
      ),
    );
    this.#toolCards.clear();
    this.#streamed.clear();
    this.#replyWrites.clear();
    this.#askArgs.clear();
    this.#formsFailed.clear();
    this.#formQueue = [];
    return out;
  }

  /** The images a tool result returned, anchored to its call so the phone
   *  shows them under the card. Integrity rides the sealed channel, so no
   *  per-transfer hash. */
  #mediaFrames(
    callId: string,
    content: unknown,
    sourcePath?: string,
  ): UplinkFrame[] {
    const images = imageBlocks(content);
    if (images.length === 0) return [];
    const anchor = { kind: "tool", callId } as const;
    // Prefer the ORIGINAL file on disk (true name + filetype) over omp's inline
    // content, which may be transcoded (a png read can arrive as webp).
    // A `read` path may end in a selector (`shot.png:img`).
    const file = sourcePath
      ? /^(.+?\.(?:png|jpe?g|webp|gif|bmp|avif))(?::.*)?$/i.exec(
          sourcePath,
        )?.[1]
      : undefined;
    const original = file ? readLocalImage(this.#cwd, file) : undefined;
    if (original)
      return this.#mediaFor(`${callId}:0`, anchor, original, original.name);
    const base = sourcePath
      ? ((sourcePath.split(/[\\/]/).pop() ?? "").split(":")[0] ?? "")
      : "";
    return images.flatMap((image, i) =>
      this.#mediaFor(`${callId}:${i}`, anchor, image, base || undefined),
    );
  }

  /** One image's frames (see `mediaTransfer`) stamped with this session: its
   *  `mediaInit` and chunks, or its `mediaInit` and the error to show in its
   *  place (over budget, or clipped by Collab's replication cap). */
  #mediaFor(
    mediaId: string,
    anchor: MediaInitFrame["anchor"],
    image: ImageBlock,
    name?: string,
    src?: string,
  ): UplinkFrame[] {
    const transfer = mediaTransfer(mediaId, anchor, image, name, src);
    if (!transfer) return [];
    const sessionId = this.#sessionId;
    const init: UplinkFrame = { ...transfer.init, sessionId };
    if (!transfer.ok)
      return [
        init,
        { t: "mediaError", sessionId, mediaId, code: transfer.code },
      ];
    return [init, ...transfer.chunks.map((chunk) => ({ ...chunk, sessionId }))];
  }

  #msg(
    msgId: string,
    phase: "start" | "update" | "end",
    role: string,
    text: string,
    at?: number,
    kind?: string,
  ): MsgFrame {
    return {
      t: "msg",
      sessionId: this.#sessionId,
      phase,
      msgId,
      role,
      text,
      ...(at === undefined ? {} : { at }),
      ...(kind === undefined ? {} : { kind }),
    };
  }

  /** Hand a finished call's whole output to the host-agent when its preview
   *  shows only the head; true when the host-agent kept it. */
  #keepOutput(callId: string, output: unknown): boolean {
    const full = clippedToolOutput(output);
    return full !== undefined && this.#retainOutput(callId, full);
  }

  /** A tool frame; `at` is the time of the message it comes from, given
   *  only for a call read from the session's history (the host-agent stamps
   *  a live one when it first sees it). */
  #tool(
    callId: string,
    name: string,
    phase: "start" | "update" | "end",
    status: string,
    previewText: string,
    title = "",
    truncated = false,
    diff?: ToolDiffFile[],
    at?: number,
  ): ToolFrame {
    return {
      t: "tool",
      sessionId: this.#sessionId,
      phase,
      callId,
      name,
      status,
      preview: previewText,
      title,
      ...(truncated ? { truncated } : {}),
      ...(diff === undefined ? {} : { diff }),
      ...(at === undefined ? {} : { at }),
    };
  }
}
