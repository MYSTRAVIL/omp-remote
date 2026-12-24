import type { HeldPrompt } from "@omp-remote/protocol";
import type { OmpMessage, OmpQueue } from "./omp-session";

/** How long after a prompt was handed over an idle omp that queues nothing is
 *  taken not to hold it, ms, where omp's queue never showed it. */
const HANDOVER_MS = 10_000;
/** How long a prompt must be gone from omp's queue before it counts as taken
 *  back, ms: on its way into the conversation it is in neither for a moment. */
const GONE_MS = 2_000;

/** What is known of a prompt omp was handed. */
interface Handed {
  at: number;
  /** omp answered the send. `ran`: it began a turn with it, or may have, so
   *  it no longer counts as taken back. */
  answer: "pending" | "taken" | "ran";
  /** The message omp queued for it, and since when the queue lacks it. */
  message?: OmpMessage;
  gone?: number;
}

export interface WithdrawnHost {
  /** The prompts handed to omp that no user message has claimed yet. */
  waiting: () => HeldPrompt[];
  /** omp's queue; undefined when this omp does not let it be read. */
  queue: () => OmpQueue | undefined;
  /** The text of a queued message as `HeldPrompt.text` has it; undefined for
   *  one that is no user prompt. */
  textOf: (message: OmpMessage) => string | undefined;
  /** omp runs nothing and queues nothing. */
  idle: () => boolean;
  /** Runs `run` after `ms`; returns the cancel. */
  schedule: (ms: number, run: () => void) => () => void;
  /** omp no longer holds the prompt and never took it in. */
  withdrawn: (clientId: string) => void;
}

/**
 * Finds the phone prompts omp was handed that will never run: Esc, Alt+Up or a
 * rewind at the desk takes them out of the queue, and omp says nothing. A
 * prompt seen in omp's queue and gone from it, without having entered the
 * conversation, is one. So is one the queue never showed (a skill omp failed
 * to send, a prompt queued in an omp that hides its queue) once omp has been
 * idle past {@link HANDOVER_MS}, unless a user message came since that may be
 * it under other words. A false report would make the user send it twice, so
 * anything unclear stays unsaid.
 */
export class WithdrawnPrompts {
  readonly #host: WithdrawnHost;
  readonly #handed = new Map<string, Handed>();
  /** When a user message entered the conversation that no prompt claimed. */
  #unclaimedAt = Number.NEGATIVE_INFINITY;
  #cancel: (() => void) | undefined;

  constructor(host: WithdrawnHost) {
    this.#host = host;
  }

  /** omp was handed `clientId`'s prompt. `answer` is its word on the send,
   *  where it gives one; it `runs` a prompt sent to an idle session before it
   *  answers. */
  handedOver(
    clientId: string,
    answer: Promise<void> | undefined,
    runs: boolean,
  ): void {
    // An omp that answers nothing and hides its queue (before 18.18.2) looks
    // idle while it parks a prompt for the end of a compaction.
    const unclear = runs && this.#host.queue() === undefined;
    const handed: Handed = {
      at: Date.now(),
      answer: answer ? "pending" : unclear ? "ran" : "taken",
    };
    this.#handed.set(clientId, handed);
    // A rejection is reported by the sender.
    answer?.then(
      () => {
        handed.answer = runs ? "ran" : "taken";
        this.look();
      },
      () => {},
    );
    this.look();
  }

  /** A user message entered the conversation that no prompt claimed. */
  unclaimed(): void {
    this.#unclaimedAt = Date.now();
  }

  /** Look at what omp holds now: on each change of its queue, and whenever it
   *  settles. */
  look(): void {
    this.#cancel?.();
    this.#cancel = undefined;
    const waiting = this.#host.waiting();
    const ids = new Set(waiting.map(({ clientId }) => clientId));
    for (const id of this.#handed.keys())
      if (!ids.has(id)) this.#handed.delete(id);
    if (this.#handed.size === 0) return;
    const queue = this.#host.queue();
    this.#follow(waiting, queue?.messages() ?? []);
    const moving = queue?.moving() ?? false;
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const { clientId } of waiting) {
      const handed = this.#handed.get(clientId);
      const due = handed && this.#due(handed, queue, now);
      if (due === undefined) continue;
      if (due <= now && !moving) {
        this.#handed.delete(clientId);
        this.#host.withdrawn(clientId);
      } else next = Math.min(next, Math.max(due - now, moving ? GONE_MS : 0));
    }
    if (Number.isFinite(next))
      this.#cancel = this.#host.schedule(next, () => this.look());
  }

  /** Look no more; the prompts stay known (a session that moves takes them
   *  along). */
  stop(): void {
    this.#cancel?.();
    this.#cancel = undefined;
  }

  /** Match the prompts to the messages in omp's queue, by the message once
   *  one is known, else by its text, oldest first. */
  #follow(
    waiting: readonly HeldPrompt[],
    messages: readonly OmpMessage[],
  ): void {
    const free = new Set(messages);
    const unseen: [Handed, string][] = [];
    for (const { clientId, text } of waiting) {
      const handed = this.#handed.get(clientId);
      if (!handed) continue;
      if (handed.message && free.delete(handed.message))
        handed.gone = undefined;
      else unseen.push([handed, text]);
    }
    for (const [handed, text] of unseen) {
      for (const message of free) {
        if (this.#host.textOf(message) !== text) continue;
        free.delete(message);
        handed.message = message;
        handed.gone = undefined;
        break;
      }
    }
    for (const [handed] of unseen)
      if (handed.message && !messages.includes(handed.message))
        handed.gone ??= Date.now();
  }

  /** When `handed` counts as taken back if nothing changes; undefined while
   *  omp has it, or may have it. */
  #due(
    handed: Handed,
    queue: OmpQueue | undefined,
    now: number,
  ): number | undefined {
    if (handed.message) {
      if (handed.gone === undefined || queue?.recorded(handed.message))
        return undefined;
      return handed.gone + GONE_MS;
    }
    if (
      handed.answer !== "taken" ||
      handed.at <= this.#unclaimedAt ||
      !this.#host.idle()
    )
      return undefined;
    // Idle, but it may be this one omp still prepares: look again later.
    if (queue?.admitted()) return now + HANDOVER_MS;
    return Math.max(handed.at + HANDOVER_MS, now);
  }
}
