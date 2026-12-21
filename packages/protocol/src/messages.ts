/**
 * Row ids and prompt text for omp messages, shared by every host emitter (the
 * bridge's IPC feed, its history re-send, the Collab translator) and the phone.
 */

/**
 * The transcript row id of an omp message. omp gives a message no id, but every
 * event for one message carries the same `timestamp`, so role + timestamp name
 * its row, the same live and from stored history. `occurrence` counts distinct
 * messages of that role with that very millisecond, oldest first: a second one
 * gets its own row rather than overwriting the first.
 */
export function feedMsgId(
  role: string,
  timestamp: number,
  occurrence = 1,
): string {
  return occurrence > 1
    ? `${role}-${timestamp}-${occurrence}`
    : `${role}-${timestamp}`;
}

/**
 * omp's custom message type (19.8.2+) for a request a `/btw` side answer
 * passed to the main session: its Inject, "Steer with this", and what a side
 * answer to a message sent mid-turn forwards. omp attributes it to the user and
 * draws it as a `btw → main` row. Every host emitter sends it as a user
 * message with this `kind` (`MsgFrame.kind`), and the phone labels the bubble
 * so. It is never a phone prompt.
 */
export const BTW_INJECT_KIND = "btw-inject";

/**
 * Hands out {@link feedMsgId}s to a live, ordered event stream. A message's
 * events all get the row its first event opened; once it ends, a later message
 * with the same role and millisecond (it can only start after the earlier one
 * ended) takes the next occurrence. Only the last ended message per role is
 * remembered: timestamps only grow, so an older one never comes back.
 *
 * omp fires one more update after an assistant `message_end`, carrying the
 * ended text again (its final snapshot). {@link repeatsEnded} tells that echo
 * from a second message in the same millisecond, which starts from other text.
 */
export class FeedMsgIds {
  /** The occurrence open (streaming) per role + timestamp. */
  readonly #open = new Map<string, number>();
  /** Per role, the timestamp, occurrence and text of the message that ended last. */
  readonly #ended = new Map<
    string,
    { timestamp: number; occurrence: number; text: string }
  >();

  /** The row of an event of the message with this role and timestamp. */
  id(role: string, timestamp: number): string {
    return feedMsgId(role, timestamp, this.#occurrence(role, timestamp));
  }

  /** The row of the message's last event, with its final text: it ends here. */
  end(role: string, timestamp: number, text: string): string {
    const occurrence = this.#occurrence(role, timestamp);
    this.#open.delete(feedMsgId(role, timestamp));
    this.#ended.set(role, { timestamp, occurrence, text });
    return feedMsgId(role, timestamp, occurrence);
  }

  /**
   * The event repeats the message that just ended (same role, millisecond and
   * text) and opens nothing: omp's trailing snapshot, to be dropped.
   */
  repeatsEnded(role: string, timestamp: number, text: string): boolean {
    if (this.#open.has(feedMsgId(role, timestamp))) return false;
    const last = this.#ended.get(role);
    return last?.timestamp === timestamp && last.text === text;
  }

  #occurrence(role: string, timestamp: number): number {
    const base = feedMsgId(role, timestamp);
    const open = this.#open.get(base);
    if (open !== undefined) return open;
    const last = this.#ended.get(role);
    const occurrence = last?.timestamp === timestamp ? last.occurrence + 1 : 1;
    this.#open.set(base, occurrence);
    return occurrence;
  }
}

/**
 * A file the host saved for a prompt, as its note names it: a video, or any
 * other file that is not an image. Models take only text and images, so the
 * host saves the file and the agent opens it by this path with its own tools.
 */
export interface AttachedFile {
  kind: "video" | "file";
  /** Absolute path of the saved file on the host. */
  path: string;
  mimeType: string;
  /** Bytes. */
  size: number;
}

/** How each kind's note line starts. */
const NOTE_PREFIX: Record<AttachedFile["kind"], string> = {
  video: "[Attached video: ",
  file: "[Attached file: ",
};
const NOTE_PREFIXES = Object.values(NOTE_PREFIX);

function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The line a prompt gets for a file the phone attached:
 * `[Attached video: <path> (<mime>, <size>)]` or
 * `[Attached file: <path> (<mime>, <size>)]`. One line, so
 * {@link normalizePromptText} can drop it.
 */
export function attachedFileNote(file: AttachedFile): string {
  return `${NOTE_PREFIX[file.kind]}${file.path} (${file.mimeType}, ${byteSize(file.size)})]`;
}

/** `text` with a note line per file after it; the text alone without files. */
export function withAttachedFiles(
  text: string,
  files: readonly AttachedFile[],
): string {
  if (files.length === 0) return text;
  const notes = files.map(attachedFileNote).join("\n");
  return text.trim() === "" ? notes : `${text}\n\n${notes}`;
}

function isAttachedFileNote(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.endsWith("]") &&
    NOTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
  );
}

/**
 * A prompt's text as the phone's copy and omp's user message are compared:
 * line endings unified, the host's trailing attached-file notes (videos and
 * other files, in any order) dropped (the phone's copy never has them),
 * Unicode composed, outer whitespace dropped.
 */
export function normalizePromptText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1] ?? "";
    if (line.trim() !== "" && !isAttachedFileNote(line)) break;
    end -= 1;
  }
  return lines.slice(0, end).join("\n").normalize("NFC").trim();
}
