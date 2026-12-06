import type { TranscriptEntry } from "./transcript";

/**
 * A long transcript draws only its newest entries; "Show earlier" draws this
 * many more each time. In Chromium a first draw of 2000 entries took 138 ms
 * whole and 23 ms windowed, and a streaming update 3.2 ms and 0.6 ms (run
 * 2026-10-07-tools-ux, desktop CPU).
 */
export const TRANSCRIPT_WINDOW = 300;

/** An entry's identity in the drawn transcript. */
export function entryKey(entry: TranscriptEntry): string {
  return entry.kind === "message"
    ? `message:${entry.msgId}`
    : `tool:${entry.callId}`;
}

/** Tool calls and thinking form the runs that fold under one group line. */
function inRun(entry: TranscriptEntry | undefined): boolean {
  return (
    entry !== undefined && (entry.kind === "tool" || entry.role === "thinking")
  );
}

/** Move `index` back to the start of the run it sits in, so the window never
 *  cuts a group of tool calls in two. */
function runStart(entries: readonly TranscriptEntry[], index: number): number {
  let start = index;
  while (start > 0 && inRun(entries[start]) && inRun(entries[start - 1]))
    start -= 1;
  return start;
}

/**
 * The index the drawn window starts at. While the entry keyed `anchor` (the
 * oldest one drawn last time) still exists, the window keeps starting there,
 * so new entries never push drawn ones out above a reader. It never starts
 * after the newest {@link TRANSCRIPT_WINDOW} entries, which it holds when the
 * anchor is gone: an anchor that moved down (a resent prompt goes last) must
 * not hide what was drawn. `trim` says the view is about to pin to the
 * bottom: a window grown past twice that size then shrinks back to the
 * newest entries. `prepended` says rows older than everything drawn arrived
 * (a "Load earlier messages" page): the window then starts at the new first
 * entry, or the page the reader asked for would sit behind "Show earlier".
 */
export function windowStart(
  entries: readonly TranscriptEntry[],
  anchor: string | undefined,
  trim: boolean,
  prepended = false,
): number {
  const newest = runStart(
    entries,
    Math.max(0, entries.length - TRANSCRIPT_WINDOW),
  );
  const anchored =
    anchor === undefined
      ? -1
      : entries.findIndex((entry) => entryKey(entry) === anchor);
  if (anchored < 0) return newest;
  if (prepended && anchored > 0) return 0;
  if (trim && entries.length - anchored > 2 * TRANSCRIPT_WINDOW) return newest;
  return Math.min(anchored, newest);
}

/** Where the window starts once "Show earlier" draws more above `start`. */
export function earlierStart(
  entries: readonly TranscriptEntry[],
  start: number,
): number {
  return runStart(entries, Math.max(0, start - TRANSCRIPT_WINDOW));
}
