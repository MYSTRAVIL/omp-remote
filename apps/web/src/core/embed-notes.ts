/**
 * The notes and picks the reader makes on the files replies embed. They wait
 * on this device until a message of the session takes them along, one line
 * each, in the form omp-manager's tabs use: the agent is told only that one.
 */
import type { EmbedOriginal } from "@omp-remote/protocol";
import { z } from "zod";
import { DRAFT_MAX_AGE_MS, type DraftStorage } from "./composer-drafts";
import { randomId } from "./ids";

export const EMBED_NOTES_KEY = "omp-remote.embed.notes";

/** How many notes and picks of one session wait at most. */
const NOTES_MAX = 200;
export const NOTES_FULL = `${NOTES_MAX} notes wait already. Send or delete some first.`;
const LINE_MAX = 2000;

const EmbedNote = z.object({
  id: z.string(),
  /** `pick`: a picture chosen from a set; `where` is its name. */
  kind: z.enum(["note", "pick"]),
  /** File, time and place. */
  where: z.string(),
  text: z.string(),
});
export type EmbedNote = z.infer<typeof EmbedNote>;

const StoredNotes = z.record(
  z.string(),
  z.object({ notes: z.array(EmbedNote), at: z.number() }),
);

// ---- What a note says -------------------------------------------------------

/** One line without control characters. */
const noteLine = (text: string): string =>
  text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what goes.
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
    .trim()
    .slice(0, LINE_MAX);

/** A file's name in a note: in quotes when it has a space. */
export const quoted = (name: string): string =>
  /\s/.test(name) ? `"${name}"` : name;

/** The lines the agent gets. */
export function notesText(notes: readonly EmbedNote[]): string {
  return notes
    .map(({ kind, where, text }) =>
      kind === "pick"
        ? `Pick: ${quoted(where)}`
        : text
          ? `${where}: ${text}`
          : where,
    )
    .join("\n");
}

/** `1:06.20` */
function timecode(seconds: number): string {
  const hundredths = Math.round(seconds * 100);
  const two = (n: number): string => String(n).padStart(2, "0");
  const minutes = Math.floor(hundredths / 6000);
  const lead =
    minutes >= 60
      ? `${Math.floor(minutes / 60)}:${two(minutes % 60)}`
      : `${minutes}`;
  return `${lead}:${two(Math.floor(hundredths / 100) % 60)}.${two(hundredths % 100)}`;
}

/** The time and frame of the original that a copy shows at `seconds`. */
export function moment(
  seconds: number,
  { from = 0, fps }: EmbedOriginal,
): string {
  const at = from + seconds;
  return `at ${timecode(at)}${fps ? ` (frame ${Math.round(at * fps)})` : ""}`;
}

export interface Size {
  width: number;
  height: number;
}

/** Two corners of an area, or twice the same spot, in the pixels of the picture shown. */
export interface Mark {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** What a note says of a mark on a picture `shown` at a size, in pixels of the `original`. */
export function markText(
  mark: Mark,
  area: boolean,
  shown: Size,
  original: Size,
): string {
  const x = (v: number): number =>
    Math.round((v * original.width) / shown.width);
  const y = (v: number): number =>
    Math.round((v * original.height) / shown.height);
  const { min, max } = Math;
  const { x1, y1, x2, y2 } = mark;
  const size = `in ${original.width}x${original.height}`;
  return area
    ? `, area ${x(min(x1, x2))},${y(min(y1, y2))} to ${x(max(x1, x2))},${y(max(y1, y2))} ${size}`
    : `, spot ${x(x1)},${y(y1)} ${size}`;
}

/** Where a stage puts the notes of its session. */
export interface NoteTaker {
  /** Keeps a note; false when no more fit. */
  add(where: string, text: string): boolean;
  /** A note is being written until the returned call: a reload would lose it. */
  writing(): () => void;
}

// ---- The notes that wait ----------------------------------------------------

/**
 * Each session's waiting notes, kept in one `localStorage` key as
 * `ComposerDrafts` keeps its text: a change reads storage again, so two tabs
 * keep each other's. Storage that is denied or full leaves them in memory.
 */
export class EmbedNotes {
  readonly #storage: DraftStorage;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  #notes = new Map<string, { notes: readonly EmbedNote[]; at: number }>();
  /** How many notes are being written, by session. */
  readonly #writing = new Map<string, number>();
  /** Storage holds what `#notes` does. */
  #saved = true;

  constructor(storage: DraftStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
    this.#load();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  list(sessionId: string): readonly EmbedNote[] {
    return this.#notes.get(sessionId)?.notes ?? NONE;
  }

  /** A reload would lose a note: one is being written, or they are only in
   *  memory. */
  unsaved(sessionId: string): boolean {
    return (
      this.#writing.has(sessionId) ||
      (!this.#saved && this.list(sessionId).length > 0)
    );
  }

  taker(sessionId: string): NoteTaker {
    return {
      add: (where, text) => this.add(sessionId, where, text),
      writing: () => {
        const count = (by: number): void => {
          const open = (this.#writing.get(sessionId) ?? 0) + by;
          if (open > 0) this.#writing.set(sessionId, open);
          else this.#writing.delete(sessionId);
        };
        count(1);
        return () => count(-1);
      },
    };
  }

  /** False when no more fit. */
  add(sessionId: string, where: string, text: string): boolean {
    return this.#change(sessionId, (notes) => [
      ...notes,
      {
        id: randomId(),
        kind: "note",
        where: noteLine(where),
        text: noteLine(text),
      },
    ]);
  }

  picked(sessionId: string, name: string): boolean {
    return this.list(sessionId).some((note) => isPick(note, noteLine(name)));
  }

  /** Picks a picture, or takes the pick back; false when no more fit. */
  pick(sessionId: string, name: string, on: boolean): boolean {
    const where = noteLine(name);
    return this.#change(sessionId, (notes) => {
      const others = notes.filter((note) => !isPick(note, where));
      return on
        ? [...others, { id: randomId(), kind: "pick", where, text: "" }]
        : others;
    });
  }

  edit(sessionId: string, id: string, text: string): void {
    this.#change(sessionId, (notes) =>
      notes.map((note) =>
        note.id === id ? { ...note, text: noteLine(text) } : note,
      ),
    );
  }

  /** These were deleted, or a message took them along. */
  remove(sessionId: string, gone: readonly EmbedNote[]): void {
    const ids = new Set(gone.map((note) => note.id));
    this.#change(sessionId, (notes) =>
      notes.filter((note) => !ids.has(note.id)),
    );
  }

  /** Another tab wrote storage. */
  reload(): void {
    if (!this.#saved) return;
    this.#load();
    this.#tell();
  }

  #change(
    sessionId: string,
    how: (notes: readonly EmbedNote[]) => readonly EmbedNote[],
  ): boolean {
    if (this.#saved) this.#load();
    const notes = how(this.list(sessionId));
    if (notes.length > NOTES_MAX) return false;
    if (notes.length > 0)
      this.#notes.set(sessionId, { notes, at: this.#now() });
    else this.#notes.delete(sessionId);
    this.#write();
    this.#tell();
    return true;
  }

  #tell(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  #load(): void {
    this.#notes = new Map();
    try {
      const stored = StoredNotes.safeParse(
        JSON.parse(this.#storage.getItem(EMBED_NOTES_KEY) ?? "{}"),
      );
      if (!stored.success) return;
      const oldest = this.#now() - DRAFT_MAX_AGE_MS;
      for (const [id, kept] of Object.entries(stored.data))
        if (kept.at >= oldest) this.#notes.set(id, kept);
    } catch {
      // Denied or malformed storage holds no notes.
    }
  }

  #write(): void {
    try {
      if (this.#notes.size === 0) this.#storage.removeItem(EMBED_NOTES_KEY);
      else
        this.#storage.setItem(
          EMBED_NOTES_KEY,
          JSON.stringify(Object.fromEntries(this.#notes)),
        );
      this.#saved = true;
    } catch {
      this.#saved = false;
    }
  }
}

const NONE: readonly EmbedNote[] = [];

const isPick = (note: EmbedNote, where: string): boolean =>
  note.kind === "pick" && note.where === where;
