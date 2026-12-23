import type { HeldPrompt, MsgFrame } from "./frames";
import { normalizePromptText } from "./messages";

/** Most phone prompts a session's record holds before the oldest is forgotten. */
const MAX_RECORDED = 256;
/** How long a handed-over prompt holds a resend back, ms, from when it was
 *  handed over. A taken-in prompt is forgotten then, and so is a session
 *  command still waiting: its message may never come (withdrawn at the desk,
 *  or its expansion never reported). A plain prompt still waiting stays
 *  listed as queued (omp may still take it in), but a resend of it past this
 *  age goes through. */
const RECORD_MAX_AGE_MS = 60 * 60 * 1000;

/** A phone prompt handed to a session's omp. */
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
  /** Taken over from a bridge's report (`restore`): only a message from `at`
   *  on is its own, since the session's older rows may come after it. */
  restored?: true;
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
 * The phone prompts handed to each session's omp, keyed by the
 * phone's `clientId`, oldest first. omp gives a prompt no id, so the user
 * message it becomes is matched by its text (`normalizePromptText`), oldest
 * first: the match names the prompt on that message (`MsgFrame.clientId`), and
 * a replay lists the ones not taken in yet (`ReplayEndFrame.queued`). A skill
 * keeps the typed text on its message; a prompt command's message carries its
 * expansion, which the bridge reports before omp sees it ({@link expanded}).
 *
 * The record also makes a resend safe: a prompt sent again under a `clientId`
 * already handed over is never handed over twice (see {@link repeat}). It is
 * in memory only. The host-agent keeps one, and each bridge keeps its own
 * omp's: a restarted host-agent takes that over ({@link held},
 * {@link restore}).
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

  /** The prompt a new user message of `sessionId`, written `at`, is, marked
   *  taken in: the oldest waiting one with its text; undefined when there is
   *  none (a message typed at the desk). One restored as taken in waits for
   *  the message that shows it. */
  claim(sessionId: string, text: string, at?: number): string | undefined {
    return this.#claim(sessionId, text, at, false);
  }

  /** {@link claim} for a message seen before the bridge's report: only a
   *  restored prompt can be it. */
  claimRestored(
    sessionId: string,
    text: string,
    at?: number,
  ): string | undefined {
    return this.#claim(sessionId, text, at, true);
  }

  #claim(
    sessionId: string,
    text: string,
    at: number | undefined,
    restoredOnly: boolean,
  ): string | undefined {
    const prompts = this.#prune(sessionId);
    if (!prompts) return undefined;
    const wanted = normalizePromptText(text);
    for (const [clientId, handed] of prompts) {
      if (restoredOnly && !handed.restored) continue;
      const waits = handed.restored ? !handed.echo : !handed.taken;
      if (!waits || handed.text !== wanted) continue;
      if (handed.restored && at !== undefined && at < handed.at) continue;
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

  /** `sessionId`'s record as a bridge reports it, oldest first. */
  held(sessionId: string): HeldPrompt[] {
    return [...(this.#prune(sessionId) ?? [])].map(([clientId, handed]) => ({
      clientId,
      text: handed.text,
      at: handed.at,
      ...(handed.command ? { command: true as const } : {}),
      ...(handed.taken ? { taken: true as const } : {}),
    }));
  }

  /** `sessionId`'s bridge reports the prompts its omp was handed: take over
   *  the ones this record lacks. One recorded under another session moved
   *  here with its omp. */
  restore(sessionId: string, held: readonly HeldPrompt[]): void {
    const known = this.#prune(sessionId) ?? new Map<string, Handed>();
    const prompts = new Map<string, Handed>();
    for (const { clientId, text, at, command, taken } of held) {
      if (known.has(clientId)) continue;
      for (const [id, others] of this.#sessions)
        if (id !== sessionId) others.delete(clientId);
      prompts.set(clientId, {
        text,
        at,
        restored: true,
        ...(command ? { command } : {}),
        ...(taken ? { taken } : {}),
      });
    }
    // What the bridge had before the agent knew it is older.
    for (const [clientId, handed] of known) prompts.set(clientId, handed);
    if (prompts.size > 0) this.#sessions.set(sessionId, prompts);
  }

  /** Every prompt still waiting to be taken in, in any session. */
  queued(): string[] {
    return [...this.#sessions.keys()].flatMap((id) => this.waiting(id));
  }

  /** `sessionId`'s prompts still waiting to be taken in, oldest first. */
  waiting(sessionId: string): string[] {
    const out: string[] = [];
    for (const [clientId, handed] of this.#prune(sessionId) ?? [])
      if (!handed.taken) out.push(clientId);
    return out;
  }

  /** The omp holding `sessionId`'s waiting prompts is gone: forget them, so
   *  a resend goes through, and name them. The ones it took in stay
   *  recorded. */
  drop(sessionId: string): string[] {
    const prompts = this.#sessions.get(sessionId);
    if (!prompts) return [];
    const dropped: string[] = [];
    for (const [clientId, handed] of prompts)
      if (!handed.taken) {
        prompts.delete(clientId);
        dropped.push(clientId);
      }
    if (prompts.size === 0) this.#sessions.delete(sessionId);
    return dropped;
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
