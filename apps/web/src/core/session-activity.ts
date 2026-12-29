import {
  type InteractionFrame,
  OMP_ERROR_KIND,
  type SessionBusy,
} from "@omp-remote/protocol";
import {
  type Activity,
  type ToolActivity,
  activityOf,
  toolActivity,
} from "./omp-orbs";
import type { TranscriptState } from "./transcript";
import { isTurnError } from "./turn-errors";

/** What omp does on the session itself, in a word; see {@link sessionBusyFor}. */
export const BUSY_LABEL: Record<SessionBusy, string> = {
  compacting: "Compacting…",
  retrying: "Retrying…",
};

/**
 * What holds the session while nothing streams: a compaction or a wait before
 * a retry. omp counts a retry until its new reply has ended, so a reply that
 * streams already, its reasoning included, ends the word here.
 */
export function sessionBusyFor(
  transcript: TranscriptState | undefined,
): SessionBusy | undefined {
  const footer = transcript?.footer;
  if (
    footer?.busy === "retrying" &&
    footer.streaming &&
    transcript?.entries.some(
      (entry) =>
        entry.kind === "message" &&
        entry.streaming &&
        (entry.role === "assistant" || entry.role === "thinking"),
    )
  )
    return undefined;
  return footer?.busy;
}

/** Whether a subagent of the session runs. A host that lists its agents says so
 *  there; the job list has a `task` job for one that runs in the background.
 *  Its other jobs (`bash`, `eval`) run on without the agent. */
function subagentRuns(transcript: TranscriptState | undefined): boolean {
  return (
    transcript?.agents?.some(
      ({ kind, status }) => kind === "sub" && status === "running",
    ) === true ||
    transcript?.jobs?.running.some(({ type }) => type === "task") === true
  );
}

/**
 * What a session does now, by the rules it shares with omp's other displays
 * (`activityOf`); `idle` for one that ended or has sent nothing yet.
 * `pending` holds the requests that wait on the user, and `deskApproval` says
 * that its host flagged a tool approval only the desk can give. The flag of a
 * finished turn is no such wait: a session goes on with one still up.
 */
export function sessionActivity(
  transcript: TranscriptState | undefined,
  pending: readonly InteractionFrame[],
  deskApproval = false,
): Activity {
  if (transcript?.ended) return "idle";
  const footer = transcript?.footer;
  let asks = false;
  let waiting = false;
  let writing = false;
  let tool: ToolActivity | undefined;
  // Outside a turn nothing here is open, whatever a lost end left behind.
  if (footer?.streaming)
    for (const entry of transcript?.entries ?? []) {
      if (entry.kind === "message")
        writing ||= entry.streaming && entry.role === "assistant";
      // A call whose background job runs on has ended too: its card is `done`
      // while its status still says `running`.
      else if (entry.done) continue;
      else if (entry.name === "ask") asks = true;
      else if (entry.name === "wait") waiting = true;
      else tool = toolActivity(entry.name);
    }
  return activityOf({
    busy: footer?.streaming === true || footer?.busy !== undefined,
    needs:
      deskApproval || pending.some(({ payload }) => payload.kind === "approval")
        ? "approval"
        : pending.length > 0 || asks || footer?.deskWait !== undefined
          ? "question"
          : undefined,
    stalled: sessionBusyFor(transcript) === "retrying",
    subagents: subagentRuns(transcript),
    tool,
    waiting,
    writing,
  });
}

/** The orb of a session in the list: what it does (see {@link sessionActivity}),
 *  or null for one at rest, whose row says in words and colour how it rests. */
export function sessionOrb(
  ...session: Parameters<typeof sessionActivity>
): Activity | null {
  const activity = sessionActivity(...session);
  return activity === "idle" ? null : activity;
}

/**
 * The ambient border-pulse a session shows in the list — the successor to the
 * old red "needs attention" square. A pending decision (you must answer)
 * pulses even while the agent streams: the run is blocked on you. Every other
 * pulse is for a resting session; while the agent streams the orb carries
 * that, so they return `null`. Priority: a pending decision outranks a landed error, which
 * outranks a plain finished/ended turn.
 *
 * What the session rests on is its last entry but for the prompts omp has not
 * taken in, waiting or not delivered: they stand last and change nothing on
 * the host, so a failed turn stays the last word until omp takes one.
 *
 * - `question` (amber): a pending ask or approval is waiting on you.
 * - `desk` (amber): omp waits for you in a dialog only the desk shows.
 * - `error` (red): the session came to rest on a turn that failed
 *   (`TURN_ERROR_KIND`), on an error of omp's own (`OMP_ERROR_KIND`) or on a
 *   `controlError`, or its omp died.
 * - `done` (green): the agent finished a turn (attention flag) or the session ended.
 */
export type SessionPulse = "question" | "desk" | "error" | "done";

export function sessionPulseFor(
  transcript: TranscriptState | undefined,
  needsAttention: boolean,
  pending: boolean,
): SessionPulse | null {
  if (pending) return "question";
  if (transcript?.ended === true && transcript.unexpected) return "error";
  if (transcript?.footer?.deskWait !== undefined && !transcript.ended)
    return "desk";
  if (transcript?.footer?.streaming === true) return null;
  const last = transcript?.entries.findLast(
    (e) =>
      e.kind !== "message" || (e.pending === undefined && e.failed !== true),
  );
  // Compacting or about to retry is not at rest: the row says that instead.
  if (
    last &&
    (isTurnError(last) ||
      (last.kind === "message" && last.msgKind === OMP_ERROR_KIND))
  )
    return transcript?.footer?.busy === undefined ? "error" : null;
  if (
    last?.kind === "message" &&
    last.role === "system" &&
    last.msgId.startsWith("control-error:")
  )
    return "error";
  if (transcript?.ended === true) return "done";
  // A bare attention flag means the agent finished a turn and wants a look.
  if (needsAttention) return "done";
  return null;
}
