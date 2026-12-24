import type {
  ExtensionContext,
  SessionEntry,
  SessionTreeEvent,
} from "@oh-my-pi/pi-coding-agent";
import {
  BTW_INJECT_KIND,
  FeedMsgIds,
  JOB_STATUS,
  type TurnErrorRow,
  type UplinkFrame,
  askResultCard,
  describeToolCall,
  feedMsgId,
  jobState,
  jobsOutcome,
  replyRowId,
  replyWriteText,
  toolEndStatus,
  toolPreview,
  toolReplies,
  turnErrorRow,
} from "@omp-remote/protocol";

/** One row of the transcript: a message or a tool card. */
export type TranscriptRow = Extract<UplinkFrame, { t: "msg" | "tool" }>;

/** How much of a branch {@link historyFrames} sends: its newest `rows`,
 *  within `bytes` of text. */
export interface HistoryBudget {
  rows: number;
  bytes: number;
}
/** What a (re)connect re-sends: at most 200 rows, within 256 KiB of text
 *  (messages, and tool cards' titles and bodies). Every session's backfill
 *  lands in each phone's replay, which the relay must hold unsent without
 *  passing its per-socket cap; the newest row goes regardless, as it went
 *  live at that size. */
const BACKFILL: HistoryBudget = { rows: 200, bytes: 256 * 1024 };
/** Every row of a branch. */
const WHOLE_BRANCH: HistoryBudget = {
  rows: Number.POSITIVE_INFINITY,
  bytes: Number.POSITIVE_INFINITY,
};

/** The text blocks of a message's content, joined; "" when there are none. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((c) =>
        c && typeof c === "object" && "text" in c && typeof c.text === "string"
          ? c.text
          : "",
      )
      .join("");
  return "";
}

/** omp's custom message type for a skill the user invoked (`/skill:<name>`). */
export const SKILL_PROMPT_MESSAGE_TYPE = "skill-prompt";

/**
 * What the user typed to run a skill (`/skill:<name> args`), read from omp's
 * user-invoked `skill-prompt` custom message, whose content is the whole
 * skill; undefined for any other custom message. The feed shows it as the
 * user's message, so a phone's command send matches its echo.
 */
function userSkillPrompt(message: {
  customType: string;
  attribution?: string;
  details?: unknown;
}): string | undefined {
  const { customType, attribution, details } = message;
  if (customType !== SKILL_PROMPT_MESSAGE_TYPE || attribution !== "user")
    return undefined;
  if (!details || typeof details !== "object") return undefined;
  const prompt =
    "prompt" in details && typeof details.prompt === "string"
      ? details.prompt.trim()
      : "";
  if (prompt !== "") return prompt;
  // Sessions recorded before omp kept the typed prompt.
  if (!("name" in details) || typeof details.name !== "string")
    return undefined;
  const skill = `/skill:${details.name}`;
  const args =
    "args" in details && typeof details.args === "string" ? details.args : "";
  return args === "" ? skill : `${skill} ${args}`;
}

/** A custom message the feed shows as a user message: its text, and its
 *  `kind` (`MsgFrame.kind`) when the row is labelled. */
export interface UserCustomRow {
  text: string;
  kind?: string;
}

/**
 * The user message omp's custom `message` shows as in the feed: a skill the
 * user ran, as what they typed ({@link userSkillPrompt}); a request a `/btw`
 * side answer passed to the session (omp's `btw → main` row), as its text
 * with {@link BTW_INJECT_KIND}. Undefined for any other custom message.
 */
export function userCustomRow(message: {
  customType: string;
  content?: unknown;
  attribution?: string;
  details?: unknown;
}): UserCustomRow | undefined {
  if (message.customType === BTW_INJECT_KIND)
    return { text: textOf(message.content), kind: BTW_INJECT_KIND };
  const typed = userSkillPrompt(message);
  return typed === undefined ? undefined : { text: typed };
}

/** omp's custom message that hands the agent the results of background jobs
 *  that ended. */
export const JOBS_NOTICE_TYPE = "async-result";

/** One job of a {@link JOBS_NOTICE_TYPE} message (its `details.jobs`). */
interface NoticedJob {
  jobId?: string;
  status?: string;
}

/** The jobs a {@link JOBS_NOTICE_TYPE} message reports, from its `details`. */
function noticedJobs(details: unknown): NoticedJob[] {
  if (typeof details !== "object" || details === null || !("jobs" in details))
    return [];
  const { jobs } = details;
  if (!Array.isArray(jobs)) return [];
  return jobs.map((job: unknown) => {
    if (typeof job !== "object" || job === null) return {};
    return {
      ...("jobId" in job && typeof job.jobId === "string"
        ? { jobId: job.jobId }
        : {}),
      ...("status" in job && typeof job.status === "string"
        ? { status: job.status }
        : {}),
    };
  });
}

/** The notice the feed shows for a custom message: background jobs that
 *  ended, and how when any did not complete. Undefined for any other. */
export function jobsNotice(message: {
  customType: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
}):
  | { kind: string; text: string; outcome?: "failed" | "cancelled" }
  | undefined {
  if (message.customType !== JOBS_NOTICE_TYPE || message.display === false)
    return undefined;
  const text = textOf(message.content);
  if (text === "") return undefined;
  const outcome = jobsOutcome(
    noticedJobs(message.details).map(({ status }) => status),
  );
  return {
    kind: JOBS_NOTICE_TYPE,
    text,
    ...(outcome === undefined ? {} : { outcome }),
  };
}

/** The background job a stored call's result left running
 *  (`details.async.jobId`); undefined for any other result. */
function leftRunning(result: { details?: unknown }): string | undefined {
  const { details } = result;
  if (
    jobState(result) !== "running" ||
    typeof details !== "object" ||
    details === null ||
    !("async" in details)
  )
    return undefined;
  const job = details.async;
  if (typeof job !== "object" || job === null || !("jobId" in job))
    return undefined;
  return typeof job.jobId === "string" ? job.jobId : undefined;
}

/** omp's custom entry for a turn the provider refused: it keeps no message of
 *  one, so that no later request replays it (`session/provider-refusal.ts`). */
const REFUSAL_ENTRY_TYPE = "provider_refusal";

/** The error row of the turn a refusal `entry` stands for; undefined for any
 *  other entry. */
function refusedTurn(entry: SessionEntry): TurnErrorRow | undefined {
  if (entry.type !== "custom" || entry.customType !== REFUSAL_ENTRY_TYPE)
    return undefined;
  const { data } = entry;
  if (!data || typeof data !== "object") return undefined;
  if (!("timestamp" in data) || typeof data.timestamp !== "number")
    return undefined;
  return turnErrorRow(
    feedMsgId("assistant", data.timestamp),
    { ...data, stopReason: "error" },
    data.timestamp,
  );
}

/**
 * When omp's last `/clear` on `branch` emptied the conversation: the time of
 * its `reset_boundary` entry, epoch ms. Undefined when the branch holds none.
 */
export function lastClearAt(
  branch: readonly SessionEntry[],
): number | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "reset_boundary") continue;
    const at = Date.parse(entry.timestamp);
    return Number.isFinite(at) ? at : undefined;
  }
  return undefined;
}

/**
 * The session's recent transcript as the IPC feed shows it live, for the
 * backfill a (re)connect sends first: an agent that restarted, or dropped this
 * bridge's connection, has forgotten it, and a phone opened afterwards would
 * show only what streams from then on. It is read from omp's own session (the
 * current branch, from its last `/clear`), so no second copy is kept.
 *
 * Each row carries the id its live frame carries, so an open phone updates its
 * rows in place: every user message (a skill the user ran as what they
 * typed, a `/btw` request labelled as one: {@link userCustomRow}), an
 * assistant message with text, and a
 * card per tool call (an answered `ask` shows its question and answer; an
 * `xd://` write under its device name),
 * titled and described as it was live, done once its result is in (and then
 * showing the head of it). A reply to the user (omp's `out://`, recorded
 * before omp 19.6.1 removed it) is assistant prose, as omp drew it: a reply
 * write's text in place of its card, and the replies a call's commands wrote
 * after its card. A turn that failed or was cut off ends in the row that says
 * so ({@link turnErrorRow}), unless a reply follows before the next user
 * message: omp then went on by itself. Background jobs that ended are a notice
 * ({@link jobsNotice}), and a call whose job outlived it shows how that job
 * ended, or that it still runs when `running` names it. A message is `end`,
 * stamped with the time omp wrote it. Only the newest rows go, within the
 * `budget`
 * ({@link BACKFILL} by default), and only those of the entries from index
 * `since` on; images are not re-sent.
 */
export function historyFrames(
  sessionId: string,
  branch: readonly SessionEntry[],
  budget: HistoryBudget = BACKFILL,
  since = 0,
  running: ReadonlySet<string> = new Set(),
): TranscriptRow[] {
  // Ids come from the keyer the live feed uses, run over the whole branch in
  // order, so a second same-role message of one millisecond numbers alike.
  const keyer = new FeedMsgIds();
  const ids = new Map<SessionEntry, string>();
  let from = 0;
  for (const [index, entry] of branch.entries()) {
    if (entry.type === "reset_boundary") from = index + 1;
    if (entry.type === "custom_message") {
      const row = userCustomRow(entry);
      const at = Date.parse(entry.timestamp);
      if (row !== undefined) ids.set(entry, keyer.end("user", at, row.text));
      else {
        const notice = jobsNotice(entry);
        if (notice !== undefined)
          ids.set(entry, keyer.end("system", at, notice.text));
      }
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") continue;
    ids.set(
      entry,
      keyer.end(message.role, message.timestamp, textOf(message.content)),
    );
  }

  // Walk back from the newest entry: a tool call's result, which follows the
  // call, is met first. Rows collect newest first and are flipped at the end.
  const rows: TranscriptRow[] = [];
  const results = new Map<
    string,
    { content: unknown; isError: boolean; details?: unknown }
  >();
  /** How the background jobs ended that a later notice reports, by id. */
  const jobEnds = new Map<string, string>();
  let bytes = 0;
  /** Whether the next message after the one looked at is a reply. */
  let replied = false;
  const systemRow = (row: TurnErrorRow) => ({
    row: {
      t: "msg" as const,
      sessionId,
      phase: "end" as const,
      role: "system",
      ...row,
    },
    size: Buffer.byteLength(row.text, "utf8"),
  });
  /** Take a row unless the budget is spent; false once it is. */
  const take = (row: TranscriptRow, size: number): boolean => {
    const full =
      rows.length === budget.rows ||
      (rows.length > 0 && bytes + size > budget.bytes);
    if (full) return false;
    bytes += size;
    rows.push(row);
    return true;
  };
  for (let index = branch.length - 1; index >= Math.max(from, since); index--) {
    const entry = branch[index];
    if (entry?.type === "custom_message") {
      const msgId = ids.get(entry);
      const user = userCustomRow(entry);
      const notice = user === undefined ? jobsNotice(entry) : undefined;
      if (msgId !== undefined && notice !== undefined) {
        // Met before the calls that started the jobs. An id is used again
        // after a while: the nearest later notice is this call's.
        for (const { jobId, status } of noticedJobs(entry.details))
          if (jobId !== undefined && status !== undefined)
            jobEnds.set(jobId, status);
        const row: TranscriptRow = {
          t: "msg",
          sessionId,
          phase: "end",
          msgId,
          role: "system",
          ...notice,
          at: Date.parse(entry.timestamp),
        };
        if (!take(row, Buffer.byteLength(notice.text, "utf8")))
          return rows.reverse();
        continue;
      }
      if (msgId === undefined || user === undefined) continue;
      replied = false;
      const row: TranscriptRow = {
        t: "msg",
        sessionId,
        phase: "end",
        msgId,
        role: "user",
        text: user.text,
        at: Date.parse(entry.timestamp),
        ...(user.kind === undefined ? {} : { kind: user.kind }),
      };
      if (!take(row, Buffer.byteLength(user.text, "utf8")))
        return rows.reverse();
      continue;
    }
    const refused = entry && refusedTurn(entry);
    if (refused !== undefined) {
      if (!replied) {
        const { row, size } = systemRow(refused);
        if (!take(row, size)) return rows.reverse();
      }
      replied = true;
      continue;
    }
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message.role === "toolResult") {
      results.set(message.toolCallId, message);
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant") continue;
    const msgId = ids.get(entry);
    if (msgId === undefined) continue;
    // This message's rows, newest first: its tool cards follow its text.
    const own: { row: TranscriptRow; size: number }[] = [];
    if (message.role === "assistant") {
      const bad = replied
        ? undefined
        : turnErrorRow(msgId, message, message.timestamp);
      if (bad !== undefined) own.push(systemRow(bad));
    }
    replied = message.role === "assistant";
    const prose = (id: string, text: string): void => {
      own.push({
        row: {
          t: "msg",
          sessionId,
          phase: "end",
          msgId: id,
          role: "assistant",
          text,
          at: message.timestamp,
        },
        size: Buffer.byteLength(text, "utf8"),
      });
    };
    if (message.role === "assistant")
      for (const block of message.content.toReversed()) {
        if (block.type !== "toolCall") continue;
        if (block.name === "ask") {
          // An answered question is a card; one still open shows as an interaction.
          const result = results.get(block.id);
          if (!result) continue;
          const card = askResultCard(block.arguments, result);
          own.push({
            row: {
              t: "tool",
              sessionId,
              phase: "end",
              callId: block.id,
              name: "ask",
              status: result.isError ? "error" : "done",
              title: card.title,
              preview: card.preview,
            },
            size: Buffer.byteLength(card.title + card.preview, "utf8"),
          });
          continue;
        }
        const reply = replyWriteText(block.name, block.arguments);
        if (reply !== undefined) {
          if (reply.trim() !== "") prose(replyRowId(block.id), reply);
          continue;
        }
        const result = results.get(block.id);
        const replies = toolReplies(result);
        for (let i = replies.length - 1; i >= 0; i--)
          prose(replyRowId(block.id, i), replies[i] ?? "");
        const card = describeToolCall(
          block.name,
          block.arguments,
          block.intent,
        );
        const preview = result
          ? toolPreview(card, result.content)
          : card.argument;
        const jobId = result && leftRunning(result);
        const jobEnd = jobId === undefined ? undefined : jobEnds.get(jobId);
        const status = !result
          ? "running"
          : jobEnd !== undefined
            ? (JOB_STATUS[jobEnd] ?? "done")
            : jobId !== undefined && !running.has(jobId)
              ? toolEndStatus(undefined, result.isError)
              : toolEndStatus(result, result.isError);
        own.push({
          row: {
            t: "tool",
            sessionId,
            phase: result ? "end" : "start",
            callId: block.id,
            name: card.name,
            status,
            title: card.title,
            preview,
          },
          size: Buffer.byteLength(card.title + preview, "utf8"),
        });
      }
    const text = textOf(message.content);
    // A tool-call-only assistant message never shows as a row.
    if (message.role === "user" || text !== "")
      own.push({
        row: {
          t: "msg",
          sessionId,
          phase: "end",
          msgId,
          role: message.role,
          text,
          at: message.timestamp,
        },
        size: Buffer.byteLength(text, "utf8"),
      });
    for (const { row, size } of own)
      if (!take(row, size)) return rows.reverse();
  }
  return rows.reverse();
}

/**
 * The key (`transcriptRowKey`) of every row the live feed may have sent for
 * `branch` from its last `/clear`: each user and assistant message (also one
 * that showed no text), the row of each turn that failed or was cut off, each
 * notice of background jobs that ended, each tool call's
 * card, and the `out://` replies a stored transcript holds. Messages are keyed
 * as {@link historyFrames} keys them.
 */
function branchRowKeys(branch: readonly SessionEntry[]): Set<string> {
  const keyer = new FeedMsgIds();
  let keys = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "reset_boundary") {
      keys = new Set();
      continue;
    }
    if (entry.type === "custom_message") {
      const row = userCustomRow(entry);
      const text = row?.text ?? jobsNotice(entry)?.text;
      if (text !== undefined) {
        const role = row === undefined ? "system" : "user";
        keys.add(`m:${keyer.end(role, Date.parse(entry.timestamp), text)}`);
      }
      continue;
    }
    const refused = refusedTurn(entry);
    if (refused !== undefined) keys.add(`m:${refused.msgId}`);
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "toolResult") {
      toolReplies(message).forEach((_, i) =>
        keys.add(`m:${replyRowId(message.toolCallId, i)}`),
      );
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant") continue;
    const msgId = keyer.end(
      message.role,
      message.timestamp,
      textOf(message.content),
    );
    keys.add(`m:${msgId}`);
    if (message.role !== "assistant") continue;
    // Also one omp retried since: the feed may have shown it before that.
    const bad = turnErrorRow(
      msgId,
      { ...message, retryRecovery: undefined },
      message.timestamp,
    );
    if (bad !== undefined) keys.add(`m:${bad.msgId}`);
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      keys.add(
        replyWriteText(block.name, block.arguments) === undefined
          ? `t:${block.id}`
          : `m:${replyRowId(block.id)}`,
      );
    }
  }
  return keys;
}

/** The user message `branch` shows under the row key `key` (`transcriptRowKey`),
 *  keyed as {@link historyFrames} keys it; undefined when no row of it has
 *  that key. */
export function userRowEntry(
  branch: readonly SessionEntry[],
  key: string,
): SessionEntry | undefined {
  const keyer = new FeedMsgIds();
  for (const entry of branch) {
    let msgId: string | undefined;
    if (entry.type === "custom_message") {
      const row = userCustomRow(entry);
      if (row !== undefined)
        msgId = keyer.end("user", Date.parse(entry.timestamp), row.text);
    } else if (entry.type === "message" && entry.message.role === "user")
      msgId = keyer.end(
        "user",
        entry.message.timestamp,
        textOf(entry.message.content),
      );
    if (msgId !== undefined && `m:${msgId}` === key) return entry;
  }
  return undefined;
}

/**
 * The branch omp left in the move `event` tells of. omp names the leaf it had
 * when the move began, but a message sent while it summarized that branch went
 * on there: the branch then ends at the newest message written since.
 * `entriesBefore` is how many entries the session held when the move began,
 * when known.
 */
export function branchLeft(
  manager: Pick<ExtensionContext["sessionManager"], "getBranch" | "getEntries">,
  event: Pick<SessionTreeEvent, "oldLeafId">,
  entriesBefore: number | undefined,
): SessionEntry[] {
  const { oldLeafId } = event;
  if (entriesBefore !== undefined) {
    const late = manager
      .getEntries()
      .slice(entriesBefore)
      .findLast(({ type }) => type === "message" || type === "custom_message");
    const branch = late === undefined ? [] : manager.getBranch(late.id);
    if (oldLeafId === null || branch.some(({ id }) => id === oldLeafId))
      return branch;
  }
  return oldLeafId === null ? [] : manager.getBranch(oldLeafId);
}

/**
 * What the phone must change when omp moved a session's active branch in
 * place from `before` to `after` (omp 19.4.9+: a desk rewind, `/tree`, a
 * turn's Edit or Retry): the keys of the rows only `before` held, and the
 * rows of the entries `after` holds past the entries both share, oldest
 * first. A plain rewind has none; a `/tree` move onto another branch has
 * that branch's, and a cut copy of a message (`/tree` to one of its parts)
 * re-sends the row it shares a key with, cut.
 */
export function branchMove(
  sessionId: string,
  before: readonly SessionEntry[],
  after: readonly SessionEntry[],
): { dropped: string[]; added: TranscriptRow[] } {
  const kept = branchRowKeys(after);
  // Both paths hold omp's own entry objects, root first.
  let shared = 0;
  while (
    shared < before.length &&
    shared < after.length &&
    before[shared] === after[shared]
  )
    shared++;
  return {
    dropped: [...branchRowKeys(before)].filter((key) => !kept.has(key)),
    added: historyFrames(sessionId, after, WHOLE_BRANCH, shared),
  };
}
