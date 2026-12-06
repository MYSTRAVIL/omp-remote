import { normalizePromptText } from "@omp-remote/protocol";
import type { TranscriptRow } from "./session-view";

/**
 * Which rows of one drawn transcript just arrived, draw by draw, so each
 * fades in where it lands (Entry.svelte) while nothing else moves.
 *
 * A row arrives when none of its identities was drawn before and it lands
 * below a row that was: rows drawn above every row seen before are an
 * earlier page ("Show earlier", "Load earlier messages"). A draw with no row
 * seen before (the first rows after an empty first draw, or after omp's
 * `/clear`) brings every row in. Nothing arrives at the first draw, while
 * the machine still sends history (`TranscriptLocks.loading`), nor at the
 * draw that shows a hidden view again (`TranscriptProps.returning`): what
 * came meanwhile is history to the reader.
 *
 * A row's identities: its key; the `clientId` of a prompt this phone sent;
 * and the words of a prompt with no `clientId`. A confirmed echo takes the
 * host's id (a new key) and keeps its `clientId`; a subagent's echo gives
 * way to the fetched row with its words and no `clientId`. Either is on
 * screen already. A prompt sent again with the same words is a new echo,
 * with its own `clientId`: it arrives.
 */
export class Arrivals {
  /** Rows taken in: a row kept from the last draw (`TranscriptRows`) reads as it did then. */
  readonly #taken = new WeakSet<TranscriptRow>();
  readonly #keys = new Set<string>();
  readonly #clients = new Set<string>();
  /** The words of every prompt drawn, echo or not (`normalizePromptText`). */
  readonly #prompts = new Set<string>();
  #drawn = false;

  /** The keys of the rows that arrived in this draw of `rows`, which are all taken in. */
  next(rows: readonly TranscriptRow[], loading: boolean): ReadonlySet<string> {
    const arrived = new Set<string>();
    if (this.#drawn && !loading) {
      const first = rows.findIndex((row) => this.#seen(row));
      for (const [at, row] of rows.entries())
        if (at > first && !this.#seen(row)) arrived.add(row.key);
    }
    this.#drawn = true;
    for (const row of rows) this.#take(row);
    return arrived;
  }

  #seen({ key, entry }: TranscriptRow): boolean {
    if (this.#keys.has(key)) return true;
    if (entry.kind !== "message") return false;
    if (entry.clientId !== undefined) return this.#clients.has(entry.clientId);
    return (
      entry.role === "user" &&
      this.#prompts.has(normalizePromptText(entry.text))
    );
  }

  #take(row: TranscriptRow): void {
    if (this.#taken.has(row)) return;
    this.#taken.add(row);
    const { key, entry } = row;
    this.#keys.add(key);
    if (entry.kind !== "message") return;
    if (entry.clientId !== undefined) this.#clients.add(entry.clientId);
    if (entry.role === "user")
      this.#prompts.add(normalizePromptText(entry.text));
  }
}
