import { REPLY_CUT_KIND } from "./omp-notice";

/**
 * A model turn that ended in an error: a usage limit, a refusal, a provider or
 * connection failure, or a stop nobody asked for (omp's time limit, a killed
 * process). Every host emitter (the bridge's IPC feed, its history
 * re-send, the Collab translator) shows it as a `system` message of this
 * `kind` (`MsgFrame.kind`) below what the turn wrote, once omp no longer
 * retries it. Its text is omp's error message; an app that predates the kind
 * shows it as a notice.
 */
export const TURN_ERROR_KIND = "turn-error";

/** The most of an error message a row carries: a provider can answer with a
 *  whole HTML page. */
export const TURN_ERROR_MAX = 4000;

/** The error row of the assistant message whose row is `msgId`. */
export function turnErrorRowId(msgId: string): string {
  return `${msgId}:error`;
}

/** What omp says of an assistant message, as far as its error goes. Read from
 *  foreign data, so nothing about a field's type is taken for granted. */
interface MaybeFailed {
  stopReason?: unknown;
  errorMessage?: unknown;
  retryRecovery?: unknown;
  content?: unknown;
}

/** omp's labels (`errorMessage`) of a turn a person or the parent agent
 *  stopped. */
const STOPPED_ON_PURPOSE = /^(?:interrupted by user|stopped by parent agent)$/i;
/**
 * What omp writes on an `aborted` turn that is no failure either: an abort
 * that names no reason (`/new`, a compaction), omp's silent marker, and the
 * stops omp goes on from by itself (a rule that matched, an edit whose preview
 * failed). Any other text names what cut the turn off: `Deadline exceeded`,
 * `Previous OMP process exited before completing the turn.`, the cost cap.
 */
const HARMLESS_ABORT =
  /^aborted\b|\baborted\.?$|^__omp\.silent_abort__$|^TTSR (?:matched|interrupt)|^streaming edit preview failed|^stopped before model call$/i;

/**
 * The error text of an assistant message that failed, cut to
 * {@link TURN_ERROR_MAX}; undefined for one that did not, for one stopped on
 * purpose, and for a stored one omp retried since (`retryRecovery`). A turn
 * omp marks `aborted` for a reason nobody asked for failed too.
 */
export function turnErrorText(message: object): string | undefined {
  const { stopReason, errorMessage, retryRecovery }: MaybeFailed = message;
  if (retryRecovery) return undefined;
  const text = typeof errorMessage === "string" ? errorMessage.trim() : "";
  if (stopReason === "aborted") {
    if (
      text === "" ||
      STOPPED_ON_PURPOSE.test(text) ||
      HARMLESS_ABORT.test(text)
    )
      return undefined;
  } else if (stopReason !== "error") return undefined;
  if (text === "") return "The model request failed without a message.";
  return text.length <= TURN_ERROR_MAX
    ? text
    : `${text.slice(0, TURN_ERROR_MAX - 1)}…`;
}

/** The row below a turn that ended badly, as `MsgFrame` carries it: its
 *  error, or that its reply was cut off. */
export interface TurnErrorRow {
  msgId: string;
  kind: typeof TURN_ERROR_KIND | typeof REPLY_CUT_KIND;
  text: string;
  at?: number;
}

/** Whether an assistant message's `content` holds text to read. */
function hasText(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block: unknown) =>
        typeof block === "object" &&
        block !== null &&
        "text" in block &&
        typeof block.text === "string" &&
        block.text.trim() !== "",
    )
  );
}

/**
 * The row an assistant `message` whose own row is `msgId` leaves below it when
 * the run ends with it: its error ({@link TURN_ERROR_KIND}), or that the
 * model's output limit cut it off ({@link REPLY_CUT_KIND}). Undefined for one
 * that ended well.
 */
export function turnErrorRow(
  msgId: string,
  message: object,
  at: number | undefined,
): TurnErrorRow | undefined {
  const when = at === undefined ? {} : { at };
  const text = turnErrorText(message);
  if (text !== undefined)
    return {
      msgId: turnErrorRowId(msgId),
      kind: TURN_ERROR_KIND,
      text,
      ...when,
    };
  const { stopReason, content }: MaybeFailed = message;
  if (stopReason !== "length") return undefined;
  return {
    msgId: `${msgId}:cut`,
    kind: REPLY_CUT_KIND,
    text: hasText(content)
      ? "The reply was cut off at the model's output limit."
      : "The model reached its output limit before it wrote a reply.",
    ...when,
  };
}

/**
 * Follows a live, ordered event stream to tell a turn's final error from one
 * omp recovers from. An error, or a reply cut off, waits here from its
 * message's end: a retry holds it back and a new reply drops it (omp went on).
 * It is {@link take}n when the run ends, or when the next user message comes:
 * omp sends its queued prompts on after a failure without ending the run in
 * between.
 */
export class FailedTurn {
  #row: TurnErrorRow | undefined;
  #retrying = false;
  /** The assistant message that ended last. */
  #last: { msgId: string; at: number | undefined } | undefined;

  /** An assistant message, whose row is `msgId`, ended. */
  ended(msgId: string, message: object, at: number | undefined): void {
    this.#retrying = false;
    this.#last = { msgId, at };
    this.#row = turnErrorRow(msgId, message, at);
  }

  /** A new assistant message streams: omp went on past the error. */
  resumed(): void {
    this.#row = undefined;
  }

  /** omp sends the failed request again. */
  retryStarted(): void {
    this.#retrying = true;
  }

  /**
   * The retry worked, or was given up: then its error is final. When the last
   * message carried none (the model kept sending empty replies), omp's
   * `finalError` is the only word of why the run stopped.
   */
  retryEnded(success: boolean, finalError?: string): void {
    this.#retrying = false;
    if (success) {
      this.#row = undefined;
      return;
    }
    const text = finalError?.trim() ?? "";
    if (
      this.#row !== undefined ||
      this.#last === undefined ||
      text === "" ||
      /^retry cancelled$/i.test(text) ||
      STOPPED_ON_PURPOSE.test(text)
    )
      return;
    this.#row = turnErrorRow(
      this.#last.msgId,
      { stopReason: "error", errorMessage: text },
      this.#last.at,
    );
  }

  /** The row to show now, once; undefined when there is none, or omp is
   *  retrying. */
  take(): TurnErrorRow | undefined {
    if (this.#retrying) return undefined;
    const row = this.#row;
    this.#row = undefined;
    return row;
  }

  /** Forget everything: another session, or a transcript sent again. */
  reset(): void {
    this.#row = undefined;
    this.#retrying = false;
    this.#last = undefined;
  }
}

/** What an error text means in a few words, the first match wins. */
const TITLES: readonly (readonly [RegExp, string])[] = [
  [/^refusal\b|content was flagged/i, "Refused"],
  [/^usage preflight blocked/i, "Usage reserve reached"],
  [
    /usage[ _]limit|quota|exceed your account's rate limit|credit balance/i,
    "Usage limit reached",
  ],
  [/rate[ _]limit|too many requests/i, "Rate limit reached"],
  [/overloaded/i, "Provider overloaded"],
  // omp's own time limit (`--max-time`); a provider's names more.
  [/^deadline exceeded\.?$/i, "Time limit reached"],
  [/^previous omp process exited/i, "omp closed during the turn"],
  [/^cost cap reached/i, "Cost cap reached"],
  [
    /^assistant returned (?:an )?(?:empty stop|no final output)/i,
    "The model sent no reply",
  ],
  [
    /unable to connect|couldn't connect|connection (?:error|was closed|refused)|ENOTFOUND|ECONN|stream stalled|timed out|deadline exceeded/i,
    "Connection to the provider failed",
  ],
];

/** What a bare HTTP status means where the text says no more. */
function statusTitle(status: number): string {
  if (status === 401) return "Provider sign-in failed";
  if (status === 402) return "Provider needs payment";
  if (status === 429) return "Rate limit reached";
  return status >= 500 ? "Provider error" : "Provider rejected the request";
}

/**
 * An error text's headline: what went wrong in a few words, with the refusal's
 * category or the HTTP status when the text names one ("Usage limit reached
 * (429)", "Refused (bio)"). "Turn failed" when the text matches nothing known.
 */
export function turnErrorTitle(error: string): string {
  // omp puts this before the error its retries ended on.
  const text = error.replace(
    /^retry budget exhausted after \d+ retr(?:y|ies): /i,
    "",
  );
  const category = /^refusal \(([^)]+)\)/i.exec(text)?.[1];
  if (category !== undefined) return `Refused (${category})`;
  const code = /^([45]\d\d)\b|\berror \(([45]\d\d)\)/i.exec(text);
  const status = code?.[1] ?? code?.[2];
  const known = TITLES.find(([pattern]) => pattern.test(text))?.[1];
  if (status === undefined) return known ?? "Turn failed";
  return `${known ?? statusTitle(Number(status))} (${status})`;
}
