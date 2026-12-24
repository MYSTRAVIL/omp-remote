// What holds a session while no reply streams, in the words of the status
// lines that say it: the composer's notice, a row of the session list, a
// subagent's activity.
import type { DateTimePreference } from "@mystravil/hardpoint";
import type { AgentRow, SessionMeta } from "@omp-remote/protocol";
import { BUSY_LABEL, sessionBusyFor } from "../core/session-activity";
import type { TranscriptState } from "../core/transcript";
import { messageTime } from "./date-time";

/** A wait shorter than this is over before its time is worth reading. */
const SHORT_WAIT_MS = 60_000;

/** When omp sends a failed request again, or undefined when that is unknown
 *  or about now. */
function retryTime(
  until: number | undefined,
  format: DateTimePreference,
  now: number,
): string | undefined {
  return until === undefined || until - now < SHORT_WAIT_MS
    ? undefined
    : messageTime(until, format, now).text;
}

/** "Usage limit reached, retries 14:30"; "Retrying…" for a short wait, or
 *  from a host that does not say how long. */
export function retryText(
  reason: string | undefined,
  until: number | undefined,
  format: DateTimePreference,
  now: number,
): string {
  const time = retryTime(until, format, now);
  if (time === undefined) return BUSY_LABEL.retrying;
  return reason ? `${reason}, retries ${time}` : `Retries ${time}`;
}

/** What the composer says of its session; undefined for nothing. While the
 *  machine has lost the session's room, the rest is only its last word. */
export function sessionStatusText(
  session: Pick<SessionMeta, "relinking"> | undefined,
  transcript: TranscriptState | undefined,
  format: DateTimePreference,
  now: number,
): string | undefined {
  if (session?.relinking) return "Reconnecting to the session…";
  const footer = transcript?.footer;
  if (footer?.deskWait !== undefined)
    return `Waiting at the desk: ${footer.deskWait}`;
  switch (sessionBusyFor(transcript)) {
    case "compacting":
      return "Compacting context…";
    case "retrying":
      return retryText(footer?.busyReason, footer?.busyUntil, format, now);
    case undefined:
      return undefined;
  }
}

/** The same in a list row, beside the model: a word, or the time alone. */
export function sessionRowText(
  session: Pick<SessionMeta, "relinking">,
  transcript: TranscriptState | undefined,
  format: DateTimePreference,
  now: number,
): string | undefined {
  if (session.relinking) return "Reconnecting…";
  const busy = sessionBusyFor(transcript);
  return busy === "retrying"
    ? retryText(undefined, transcript?.footer?.busyUntil, format, now)
    : busy && BUSY_LABEL[busy];
}

/** What a running subagent does now, or what it waits for to retry. */
export function agentActivityText(
  agent: AgentRow,
  format: DateTimePreference,
  now: number,
): string | undefined {
  if (agent.status !== "running") return undefined;
  return agent.retryReason === undefined && agent.retryUntil === undefined
    ? agent.activity || undefined
    : retryText(agent.retryReason, agent.retryUntil, format, now);
}
