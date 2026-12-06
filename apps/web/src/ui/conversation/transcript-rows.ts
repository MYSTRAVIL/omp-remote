import type { TranscriptEntry } from "../../core/transcript";
import { entryKey } from "../../core/transcript-window";
import type { TranscriptRow } from "./session-view";

/** Marks in a `record`: never one of an entry's own values. */
const OBJECT = Symbol("object");
const ARRAY = Symbol("array");
const END = Symbol("end");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Appends `value` to `out` as a flat list: plain objects and arrays opened up
 * (their keys, lengths and items), anything else (text, a number, a byte
 * array) as itself.
 */
function record(value: unknown, out: unknown[]): void {
  if (Array.isArray(value)) {
    out.push(ARRAY, value.length);
    for (const item of value) record(item, out);
  } else if (isPlainObject(value)) {
    out.push(OBJECT);
    for (const key in value) {
      out.push(key);
      record(value[key], out);
    }
    out.push(END);
  } else out.push(value);
}

/**
 * Whether `value` still reads as `seen` did from `at` on (as `record` wrote
 * it): the index past it, or -1 at the first difference. Allocates nothing.
 */
function match(value: unknown, seen: readonly unknown[], at: number): number {
  if (Array.isArray(value)) {
    if (seen[at] !== ARRAY || seen[at + 1] !== value.length) return -1;
    let next = at + 2;
    for (const item of value) {
      next = match(item, seen, next);
      if (next < 0) return -1;
    }
    return next;
  }
  if (isPlainObject(value)) {
    if (seen[at] !== OBJECT) return -1;
    let next = at + 1;
    for (const key in value) {
      if (seen[next] !== key) return -1;
      next = match(value[key], seen, next + 1);
      if (next < 0) return -1;
    }
    return seen[next] === END ? next + 1 : -1;
  }
  return at < seen.length && Object.is(seen[at], value) ? at + 1 : -1;
}

interface Drawn {
  row: TranscriptRow;
  /** The entry as it was when `row` was made (`record`). */
  seen: unknown[];
}

/**
 * The rows a session view draws, one per entry. The store changes entries in
 * place (streamed text, a tool's status and output, image bytes landing, a
 * resend's state), so a row holds a copy of its entry, and a component given
 * a new copy reads it all again. A row is kept, the same object, for as long
 * as its entry reads exactly as when the row was made, down through every
 * nested object and array: Svelte then skips that entry entirely. Any change
 * anywhere in it makes a new row.
 */
export class TranscriptRows {
  #drawn = new Map<string, Drawn>();

  /** The rows for `entries`, in their order; only those are kept. */
  rows(entries: readonly TranscriptEntry[]): TranscriptRow[] {
    const drawn = new Map<string, Drawn>();
    const rows: TranscriptRow[] = [];
    for (const entry of entries) {
      const key = entryKey(entry);
      const last = this.#drawn.get(key);
      const next =
        last && match(entry, last.seen, 0) === last.seen.length
          ? last
          : fresh(key, entry);
      drawn.set(key, next);
      rows.push(next.row);
    }
    this.#drawn = drawn;
    return rows;
  }
}

function fresh(key: string, entry: TranscriptEntry): Drawn {
  const seen: unknown[] = [];
  record(entry, seen);
  // The store changes images in place too: each is copied with the entry.
  const copy = { ...entry, media: entry.media?.map((m) => ({ ...m })) };
  return { row: { key, entry: copy }, seen };
}
