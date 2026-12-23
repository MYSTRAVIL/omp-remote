import type {
  InteractionFrame,
  InteractionPayload,
  InteractionQuestion,
  InteractionResponse,
} from "@omp-remote/protocol";
import type { AskAnswer, AskDrafts } from "../../core/ask-drafts";
import type { ChatPreferences } from "../../core/chat-preferences";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";

/** Props of `InteractionQueue.svelte`: a session's pending questions and
 *  approvals, below its transcript. */
export interface InteractionQueueProps {
  /** The session's pending requests in first-seen order; the store's stable
   *  snapshot, so an unchanged queue keeps its reference. */
  pending: readonly InteractionFrame[];
  /** The key of the transcript's newest entry. A new one means the session
   *  moved on after an answer: no further part of the request follows. */
  newest?: string;
  /** The session ended: nothing more is asked. */
  ended?: boolean;
  /** Out: an answered card keeps its place for the next part (see
   *  `HOLD_MS`). The owner shows the session as still asking meanwhile. */
  holding?: boolean;
  /** Run `fn` once after `ms`; the result cancels it (the hold's timer). */
  schedule(fn: () => void, ms: number): () => void;
  /** How an ask of several questions shows (`questionLayout`); a change
   *  lays out the open cards again, their answers kept. */
  readonly chat: ChatPreferences;
  /** Where half-filled answers are kept on this device. */
  readonly asks: AskDrafts;
  /** The session's machine, once known; kept with them. */
  machineId?: string | undefined;
  /** Send one request's answer. True once it went: the card leaves at once,
   *  before the store's redraw drops the request, unless it keeps its place
   *  for the next part. False or a throw keeps the answer on the card and
   *  says it was not sent. */
  onreply(
    sessionId: string,
    id: string,
    response: InteractionResponse,
  ): Promise<boolean>;
  /** Gives a form drawing's open viewer its history entry (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
  /** Focus was in a request that left (expired, or answered elsewhere) and no
   *  request is left to take it; the owner puts focus somewhere useful. */
  onfocuslost?(): void;
}

/**
 * How long an answered card keeps its place when it was the only one shown.
 * On the Collab route omp asks each question of an ask (each field of a form
 * that falls back) as its own request, and the next one arrives a round trip
 * after the answer: phone, relay, host, omp and back. Without the hold the
 * queue collapses and grows back, and the transcript jumps twice. The hold
 * ends sooner when the next request takes the card's place, the transcript
 * moves on, or the session ends.
 */
export const HOLD_MS = 3000;

/** What `mount(InteractionQueue, …)` returns, and `bind:this` holds. */
export interface InteractionQueueControls {
  /** Scroll to the first request and focus it, e.g. from "N to answer". */
  focusFirst(): void;
  /** The first request's card, if one shows. */
  firstCard(): HTMLElement | null | undefined;
  /** Text typed into an answer box; a picked option alone is not a draft. */
  hasDraft(): boolean;
}

/** What `bind:this` on `Question.svelte` holds. */
export interface QuestionControls {
  /** The answer to send, or undefined after showing what is missing. */
  answer(): string | undefined;
  /** Focus its first control. */
  focus(): void;
  /** The answer as it is now, to be left for later. */
  draft(): AskAnswer;
}

/** One approval choice and what it does; undefined: this client cannot say,
 *  so it cannot send it. */
export interface ApprovalChoice {
  label: string;
  decision: "allow" | "deny" | undefined;
}

/** What a choice does when the request does not say (older agents, the
 *  bridge): only these names are known. */
function approvalDecision(label: string): "allow" | "deny" | undefined {
  switch (label.trim().toLowerCase()) {
    case "approve":
    case "allow":
      return "allow";
    case "deny":
    case "reject":
      return "deny";
    default:
      return undefined;
  }
}

/** An approval's choices in order. Newer agents say what each one does;
 *  older ones send Approve/Deny, known by name. */
export function approvalChoices(
  payload: Extract<InteractionPayload, { kind: "approval" }>,
): ApprovalChoice[] {
  const decisions =
    payload.decisions?.length === payload.choices.length
      ? payload.decisions
      : undefined;
  return payload.choices.map((label, index) => ({
    label,
    decision: decisions?.[index] ?? approvalDecision(label),
  }));
}

/**
 * The one string the bridge forwards for a question, or undefined when
 * nothing is picked or typed. `picked` are option indexes in order; `text` is
 * the answer box as typed. A picked single answer takes precedence over the
 * text until the text is edited (editing clears the pick); a multi-select
 * puts the text last and joins with comma-space, as omp's native ask does.
 */
export function questionAnswer(
  question: InteractionQuestion,
  picked: readonly number[],
  text: string,
): string | undefined {
  const selected = picked.flatMap((index) => {
    const option = question.options?.[index];
    return option === undefined ? [] : [option.label];
  });
  const typed = text.trim();
  if (typed && (question.multi || selected.length === 0)) selected.push(typed);
  if (selected.length === 0) return undefined;
  return question.multi ? selected.join(", ") : selected[0];
}

/** The question an ask answers with one tap: its only question, when that
 *  takes one answer and offers options. Any other ask waits for Send. */
export function tapQuestion(
  payload: InteractionPayload,
): InteractionQuestion | undefined {
  if (payload.kind !== "ask" || payload.questions.length !== 1)
    return undefined;
  const [question] = payload.questions;
  return question !== undefined &&
    question.multi !== true &&
    (question.options?.length ?? 0) > 0
    ? question
    : undefined;
}

/** What a tap on option `index` of a one-tap question sends: what picking it
 *  and pressing Send sends (a pick wins over typed text). */
export function tapAnswer(
  question: InteractionQuestion,
  index: number,
): InteractionResponse | undefined {
  const answer = questionAnswer(question, [index], "");
  return answer === undefined ? undefined : { kind: "ask", answers: [answer] };
}
