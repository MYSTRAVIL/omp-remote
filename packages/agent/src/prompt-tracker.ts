import { type MsgFrame, normalizePromptText } from "@omp-remote/protocol";

/** Most phone prompts a session's record holds before the oldest is forgotten. */
const MAX_RECORDED = 256;
/** How long a handed-over prompt holds a resend back, ms, from when it was
 *  handed over. A taken-in prompt is forgotten then, and so is a session
 *  command still waiting: its message may never come (withdrawn at the desk,
 *  or its expansion never reported). A plain prompt still waiting stays
 *  listed as queued (omp may still take it in), but a resend of it past this
 *  age goes through. */
const RECORD_MAX_AGE_MS = 60 * 60 * 1000;

/** A phone prompt the host-agent handed to a session's omp. */
interface Handed {
  /** The normalized text the user message omp makes of it carries: what the
   *  phone typed, or for a prompt command the text the bridge reported it
   *  expanded to (`PromptExpandedFrame`). */
  text: string;
  /** A session command (`PromptFrame.command`). */
  command?: true;
  /** When it was handed over, epoch ms. */
  at: number;
  /** True once omp took it in (a user message claimed or named it). */
  taken?: true;
  /** The user message omp made of it, the echo a resend of the same
   *  `clientId` gets again. */
  echo?: MsgFrame;
}

/** What a prompt the phone sends again under a known `clientId` gets. */
export type Repeat =
  /** omp has it and has not taken it in yet: its own echo settles the phone. */
  | { kind: "queued" }
  /** omp took it in: this echo settles the phone again. */
  | { kind: "taken"; echo: MsgFrame | undefined };

/**
 * The phone prompts the host-agent handed to each session's omp, keyed by the
 * phone's `clientId`, oldest first. omp gives a prompt no id, so the user
 * message it becomes is matched by its text (`normalizePromptText`), oldest
 * first: the match names the prompt on that message (`MsgFrame.clientId`), and
 * a replay lists the ones not taken in yet (`ReplayEndFrame.queued`). A skill
 * keeps the typed text on its message; a prompt command's message carries its
 * expansion, which the bridge reports before omp sees it ({@link expanded}).
 *
 * The record also makes a resend safe: a prompt sent again under a `clientId`
 * already handed over is never handed over twice (see {@link repeat}). It is
 * in memory only, so a host-agent restart forgets it.
 */
export class PromptTracker {
  /** sessionId → clientId → the prompt, in the order they were handed over. */
  readonly #sessions = new Map<string, Map<string, Handed>>();

  /** `clientId`'s prompt reached `sessionId`'s omp; `command` when it runs a
   *  session command. */
  delivered(
    sessionId: string,
    clientId: string,
    text: string,
    command = false,
  ): void {
    const prompts = this.#prune(sessionId) ?? new Map<string, Handed>();
    this.#sessions.set(sessionId, prompts);
    prompts.delete(clientId);
    prompts.set(clientId, {
      text: normalizePromptText(text),
      at: Date.now(),
      ...(command ? { command: true as const } : {}),
    });
    if (prompts.size > MAX_RECORDED) {
      const oldest = prompts.keys().next().value;
      if (oldest !== undefined) prompts.delete(oldest);
    }
  }

  /** What a prompt sent again as `clientId` gets, or undefined when it was
   *  never handed to `sessionId`'s omp, or longer ago than the record's age
   *  (or is forgotten): then it goes through. */
  repeat(sessionId: string, clientId: string): Repeat | undefined {
    const handed = this.#prune(sessionId)?.get(clientId);
    if (handed === undefined || handed.at < Date.now() - RECORD_MAX_AGE_MS)
      return undefined;
    return handed.taken
      ? { kind: "taken", echo: handed.echo }
      : { kind: "queued" };
  }

  /** The bridge expanded `clientId`'s prompt command to `text`, which the
   *  user message omp makes of it carries: that message is matched by it. */
  expanded(sessionId: string, clientId: string, text: string): void {
    const handed = this.#prune(sessionId)?.get(clientId);
    if (handed?.command && !handed.taken)
      handed.text = normalizePromptText(text);
  }

  /** The prompt a new user message of `sessionId` is, marked taken in: the
   *  oldest waiting one with its text; undefined when there is none (a
   *  message typed at the desk). */
  claim(sessionId: string, text: string): string | undefined {
    const prompts = this.#prune(sessionId);
    if (!prompts) return undefined;
    const wanted = normalizePromptText(text);
    for (const [clientId, handed] of prompts) {
      if (handed.taken || handed.text !== wanted) continue;
      handed.taken = true;
      return clientId;
    }
    return undefined;
  }

  /** `frame`, a user message naming a phone prompt, is that prompt's echo. */
  echoed(frame: MsgFrame): void {
    if (frame.clientId === undefined) return;
    const handed = this.#sessions.get(frame.sessionId)?.get(frame.clientId);
    if (!handed) return;
    handed.taken = true;
    handed.echo = frame;
  }

  /** `clientId`'s prompt will never be taken in: the bridge refused it, so a
   *  resend goes through. */
  refused(sessionId: string, clientId: string): void {
    this.#sessions.get(sessionId)?.delete(clientId);
  }

  /** Every prompt still waiting to be taken in, in any session. */
  queued(): string[] {
    const out: string[] = [];
    for (const sessionId of [...this.#sessions.keys()]) {
      const prompts = this.#prune(sessionId);
      if (!prompts) continue;
      for (const [clientId, handed] of prompts)
        if (!handed.taken) out.push(clientId);
    }
    return out;
  }

  /** The omp holding `sessionId`'s waiting prompts is gone: forget them, so
   *  a resend goes through. The ones it took in stay recorded. */
  drop(sessionId: string): void {
    const prompts = this.#sessions.get(sessionId);
    if (!prompts) return;
    for (const [clientId, handed] of prompts)
      if (!handed.taken) prompts.delete(clientId);
    if (prompts.size === 0) this.#sessions.delete(sessionId);
  }

  /** `sessionId`'s record without the taken prompts and waiting commands
   *  past their age, or undefined when nothing is left. */
  #prune(sessionId: string): Map<string, Handed> | undefined {
    const prompts = this.#sessions.get(sessionId);
    if (!prompts) return undefined;
    const cutoff = Date.now() - RECORD_MAX_AGE_MS;
    for (const [clientId, handed] of prompts)
      if (handed.at < cutoff && (handed.taken || handed.command))
        prompts.delete(clientId);
    if (prompts.size > 0) return prompts;
    this.#sessions.delete(sessionId);
    return undefined;
  }
}
