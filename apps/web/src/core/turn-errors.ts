import { TURN_ERROR_KIND, normalizePromptText } from "@omp-remote/protocol";
import { commandToken } from "./commands";
import {
  type MessageEntry,
  type TranscriptEntry,
  hostRowKey,
} from "./transcript";

/** The row of a model turn that failed; its text is omp's error message. */
export type TurnErrorEntry = MessageEntry & { msgKind: typeof TURN_ERROR_KIND };

export function isTurnError(entry: TranscriptEntry): entry is TurnErrorEntry {
  return entry.kind === "message" && entry.msgKind === TURN_ERROR_KIND;
}

/**
 * What the user typed for `prompt`. omp's message of a prompt command carries
 * the text the command expanded to, so that one reads as `/name args` again.
 */
export function typedText(prompt: MessageEntry): string {
  const { text, promptCommand: command } = prompt;
  if (command === undefined || commandToken(text)?.name === command.name)
    return text;
  return command.args === ""
    ? `/${command.name}`
    : `/${command.name} ${command.args}`;
}

/** omp's message `text` ends in the host's notes of the files it saved for it. */
export function namesFiles(text: string): boolean {
  const whole = text.replace(/\r\n?/g, "\n").normalize("NFC").trim();
  return normalizePromptText(text) !== whole;
}

/**
 * What tells one prompt from another: its words, for a command as typed and
 * as expanded (its waiting echo has only the first, another phone's row only
 * the second). One with no words is told by its photos and attached files.
 */
function marks(prompt: MessageEntry): readonly string[] {
  const words = normalizePromptText(prompt.text);
  if (words === "")
    return [
      `\0${prompt.text}\0${(prompt.media ?? []).map((m) => m.size).join()}`,
    ];
  const typed = typedText(prompt);
  return typed === prompt.text ? [words] : [words, normalizePromptText(typed)];
}

/** The turn did something: a tool ran, or the model wrote to the user. */
function isWork(entry: TranscriptEntry): boolean {
  if (entry.kind === "tool") return true;
  return (
    entry.role === "assistant" &&
    (entry.text.trim() !== "" || (entry.media?.length ?? 0) > 0)
  );
}

/**
 * The failed turns whose prompt can be sent again: each error row's `msgId`
 * with the user message it answers, the nearest one above it that omp took
 * in. Only a turn that did nothing counts, since a second run would repeat
 * what the first one did; so work right below the row (omp ran the prompt
 * again itself) takes it away too, and of several rows for one prompt only
 * the newest has it. Never a `/btw` request, and no prompt whose words were
 * sent again since, whatever became of that message: one not delivered has
 * its own Resend. One pass over `entries`; words are compared only while a
 * failed turn is open.
 */
export function failedTurnPrompts(
  entries: readonly TranscriptEntry[],
): ReadonlyMap<string, MessageEntry> {
  const open = new Map<string, MessageEntry>();
  /** The words of each open turn's prompt (`marks`). */
  const sent = new Map<string, readonly string[]>();
  /** The newest user message, while nothing was done for it. */
  let prompt: MessageEntry | undefined;
  /** That message's error row, once it has one. */
  let row: string | undefined;
  for (const entry of entries) {
    if (isWork(entry)) {
      if (row !== undefined) open.delete(row);
      prompt = undefined;
      row = undefined;
    } else if (isTurnError(entry)) {
      if (prompt === undefined) continue;
      if (row !== undefined) open.delete(row);
      row = entry.msgId;
      open.set(row, prompt);
      sent.set(row, marks(prompt));
    } else if (entry.kind === "message" && entry.role === "user") {
      const own = entry.msgKind === undefined;
      if (own && open.size > 0) {
        const words = marks(entry);
        for (const id of open.keys())
          if (sent.get(id)?.some((mark) => words.includes(mark)))
            open.delete(id);
      }
      if (hostRowKey(entry) !== undefined) {
        prompt = own ? entry : undefined;
        row = undefined;
      } else if (prompt !== undefined && row === undefined) {
        // An echo omp never took in starts no turn, but it may be this
        // prompt sent again.
        const words = marks(entry);
        if (marks(prompt).some((mark) => words.includes(mark)))
          prompt = undefined;
      }
    }
  }
  return open;
}
