import { OMP_ERROR_KIND, type SessionBusy } from "@omp-remote/protocol";
import type { OrbState } from "thinking-orbs/engine";
import type { TranscriptState } from "./transcript";
import { isTurnError } from "./turn-errors";

/**
 * The activity a session's orb reflects, richest first. omp's wire model gives
 * us: `streaming` (agent producing output), running async jobs/subagents, a
 * tool call in flight, a streaming assistant message, a `needsAttention` flag,
 * and an `ended` terminal — `sessionActivity` collapses those to one verb.
 */
type SessionActivity =
  | "delegating"
  | "tooling"
  | "composing"
  | "working"
  | "awaiting"
  | "idle"
  | "ended";

interface SessionSignals {
  ended: boolean;
  streaming: boolean;
  needsAttention: boolean;
  /** Async jobs / subagents are running (`JobsFrame.running`). */
  jobsRunning: boolean;
  /** A tool call is mid-flight (its `end` phase has not landed). */
  toolRunning: boolean;
  /** An assistant message block is still streaming its text. */
  composing: boolean;
  /** omp compacts the context or waits to retry (`StateFrame.busy`). */
  busy: boolean;
  /** omp waits for the user in a dialog only the desk shows. */
  deskWait: boolean;
}

/** Read the live transcript into signals; tool/text only count while streaming. */
function transcriptSignals(
  transcript: TranscriptState | undefined,
  needsAttention: boolean,
): SessionSignals {
  const streaming = transcript?.footer?.streaming ?? false;
  const jobsRunning = (transcript?.jobs?.running.length ?? 0) > 0;
  let toolRunning = false;
  let composing = false;
  if (transcript && streaming) {
    for (const entry of transcript.entries) {
      if (entry.kind === "tool" && !entry.done) toolRunning = true;
      else if (
        entry.kind === "message" &&
        entry.streaming &&
        entry.role === "assistant"
      )
        composing = true;
    }
  }
  return {
    ended: transcript?.ended ?? false,
    streaming,
    needsAttention,
    jobsRunning,
    toolRunning,
    composing,
    busy: transcript?.footer?.busy !== undefined,
    deskWait: transcript?.footer?.deskWait !== undefined,
  };
}

/** Reduce the signals to one activity; more specific work outranks the rest. */
function sessionActivity(signals: SessionSignals): SessionActivity {
  if (signals.ended) return "ended";
  if (signals.needsAttention || signals.deskWait) return "awaiting";
  if (signals.jobsRunning) return "delegating";
  if (signals.toolRunning) return "tooling";
  if (signals.composing) return "composing";
  if (signals.streaming || signals.busy) return "working";
  return "idle";
}

/** What omp does on the session itself, in a word; see {@link sessionBusyFor}. */
export const BUSY_LABEL: Record<SessionBusy, string> = {
  compacting: "Compacting…",
  retrying: "Retrying…",
};

/**
 * What holds the session while nothing streams: a compaction or a wait before
 * a retry. omp counts a retry until its new reply has ended, so a reply that
 * streams already ends the word here.
 */
export function sessionBusyFor(
  transcript: TranscriptState | undefined,
): SessionBusy | undefined {
  const busy = transcript?.footer?.busy;
  if (busy === "retrying" && transcriptSignals(transcript, false).composing)
    return undefined;
  return busy;
}

/**
 * Activity → orb state — the single mapping both placements use; retune here.
 * The orb shows only while the agent works. A session at rest (`idle`), one
 * waiting on the user (`awaiting`) and an `ended` one show none: an animated
 * orb there read as "still running". The list's row pulse marks a finished
 * turn or a pending question instead.
 */
const ACTIVITY_ORB: Record<SessionActivity, OrbState | null> = {
  delegating: "weaving",
  tooling: "searching",
  composing: "composing",
  working: "working",
  awaiting: null,
  idle: null,
  ended: null,
};

/**
 * Resolve a session's orb from its live transcript and attention flag; `null`
 * renders no orb. Shared by the sessions list and the session's wallpaper.
 */
export function orbStateFor(
  transcript: TranscriptState | undefined,
  needsAttention: boolean,
): OrbState | null {
  return ACTIVITY_ORB[
    sessionActivity(transcriptSignals(transcript, needsAttention))
  ];
}

/**
 * The ambient border-pulse a session shows in the list — the successor to the
 * old red "needs attention" square. A pending decision (you must answer)
 * pulses even while the agent streams: the run is blocked on you, so the orb's
 * "working" would hide the one thing the list has to say. Every other pulse is
 * for a resting session; while the agent streams the orb carries that, so they
 * return `null`. Priority: a pending decision outranks a landed error, which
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
