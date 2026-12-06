import type { ToolEntry } from "../../core/transcript";
import type { TranscriptRow } from "./session-view";

/** A run of tool calls folded under one group line, keyed by its first entry. */
export interface ToolRun {
  readonly key: string;
  readonly rows: readonly TranscriptRow[];
  readonly tools: readonly ToolEntry[];
}

/** A row drawn on its own, or a run of them under a group line. */
export type TranscriptItem = TranscriptRow | ToolRun;

/** What `groupOpens` reads of `CardStates`. */
export interface CardOpenState {
  isOpen(key: string): boolean;
  touched(key: string): boolean;
}

/**
 * The drawn rows as the transcript lays them out. A run of tool calls, with
 * any thinking between them, folds under one group line once a message ends
 * it and it holds at least `min` calls (0: never). The run at the end still
 * streams: its cards stay where the reader sees them, never folded away as a
 * call joins them. A group keeps its object while its rows do (`last`, the
 * runs drawn before, by key), so a redraw skips it; `runs` is this draw's.
 */
export function transcriptItems(
  rows: readonly TranscriptRow[],
  min: number,
  last: ReadonlyMap<string, ToolRun>,
): { items: TranscriptItem[]; runs: Map<string, ToolRun> } {
  const items: TranscriptItem[] = [];
  const runs = new Map<string, ToolRun>();
  let run: TranscriptRow[] = [];
  const flush = (ended: boolean): void => {
    const tools = run.flatMap((row) =>
      row.entry.kind === "tool" ? [row.entry] : [],
    );
    const first = run[0];
    if (ended && min > 0 && tools.length >= min && first) {
      const was = last.get(first.key);
      const kept =
        was !== undefined &&
        was.rows.length === run.length &&
        was.rows.every((row, i) => row === run[i]);
      const group = kept ? was : { key: first.key, rows: run, tools };
      runs.set(group.key, group);
      items.push(group);
    } else items.push(...run);
    run = [];
  };
  for (const row of rows) {
    if (row.entry.kind === "tool" || row.entry.role === "thinking")
      run.push(row);
    else {
      flush(true);
      items.push(row);
    }
  }
  flush(false);
  return { items, runs };
}

/** A group the reader has not opened or closed yet opens when it holds a
 *  card they opened themselves: folding it would hide what they chose to
 *  read. */
export function groupOpens(run: ToolRun, cards: CardOpenState): boolean {
  return run.rows.some(
    (row) => cards.touched(row.key) && cards.isOpen(row.key),
  );
}
