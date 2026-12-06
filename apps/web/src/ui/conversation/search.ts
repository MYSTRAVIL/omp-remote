/// <reference lib="dom" />
import { findMatches, locate, stepMatch } from "../../core/text-search";

/** The CSS Custom Highlight names `::highlight()` styles. */
const SEARCH_HIGHLIGHT = "transcript-search";
const SEARCH_CURRENT = "transcript-search-current";

export function canHighlight(): boolean {
  return (
    typeof Highlight === "function" &&
    typeof CSS !== "undefined" &&
    "highlights" in CSS
  );
}

/** A search match: one range of the text an entry shows. */
export interface SearchMatch {
  /** The entry's root (a message, a notice or a tool card), and the match's
   *  place among that entry's matches. Entries keep their nodes across
   *  redraws, so the node names the entry. */
  readonly entry: HTMLElement;
  readonly ordinal: number;
  readonly range: Range;
}

/** The text an entry shows the reader, in order: a message's body; a tool
 *  card's diff lines (each on its own, so no match runs across lines) and its
 *  preview or whole output while shown. Never labels, summaries or times. */
function searchRoots(entry: HTMLElement): HTMLElement[] {
  if (
    entry.classList.contains("tool-card") &&
    !entry.classList.contains("notice-card")
  ) {
    const roots = [...entry.querySelectorAll<HTMLElement>(".tool-diff-text")];
    const preview = entry.querySelector<HTMLElement>(".tool-preview");
    if (preview && !preview.hidden) roots.push(preview);
    return roots;
  }
  const text = entry.querySelector<HTMLElement>(":scope > .text");
  return text ? [text] : [];
}

/** Every match of `query` in the text under `root`, joined across its text
 *  nodes so a match through `**bold**` stays one range. A control's own label
 *  (a code block's Copy) is not the reader's text. */
export function findRanges(root: HTMLElement, query: string): Range[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("button")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (node instanceof Text) nodes.push(node);
  const lengths = nodes.map((node) => node.data.length);
  const text = nodes.map((node) => node.data).join("");
  return findMatches(text, query).flatMap((match) => {
    const start = locate(lengths, match.start, false);
    const end = locate(lengths, match.end, true);
    const startNode = nodes[start.piece];
    const endNode = nodes[end.piece];
    if (!startNode || !endNode) return [];
    // Each new boundary is compared with the other one. A new range sits at
    // the document's start, and a DOM without a native Range (happy-dom)
    // walks the whole document to compare against it: start inside the
    // match's own text node instead.
    const range = document.createRange();
    range.selectNodeContents(startNode);
    range.setStart(startNode, start.offset);
    range.setEnd(endNode, end.offset);
    return [range];
  });
}

/**
 * Scroll `range` into view inside each scroller between it and `stop`: a tool
 * card's preview and diff cap their height and scroll themselves, so a match
 * deep in their text is clipped even when its card is open and on screen.
 */
export function revealInScrollers(range: Range, stop: HTMLElement): void {
  for (
    let node = range.startContainer.parentElement;
    node && node !== stop;
    node = node.parentElement
  ) {
    if (node.scrollHeight <= node.clientHeight) continue;
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const box = node.getBoundingClientRect();
    if (rect.top >= box.top && rect.bottom <= box.bottom) continue;
    node.scrollTop += rect.top - box.top - (box.height - rect.height) / 2;
  }
}

/** The roots of the drawn entries: a message, a notice, a tool card. */
const ENTRY = ".message, .tool-card";

/**
 * Find in the conversation: the text the reader sees in the drawn transcript
 * (literal, any case), highlighted with the CSS Custom Highlight API. The text
 * itself is never touched: the transcript's components own its nodes. Cards
 * the current match sits in open; ones opened only for it fold again once it
 * leaves them, and a reader's own toggle makes a card theirs (`forget`).
 * While a query is set, a MutationObserver notes the entries whose text
 * changed, so the search after a streamed redraw reads only those again.
 */
export class TranscriptSearch {
  /** The query; blank while the search bar is closed. */
  #query = "";
  /** Every match of the query, in document order, and the current one's
   *  index (-1 when there is none). */
  #matches: SearchMatch[] = [];
  #current = -1;
  /** Each drawn entry's matches, as last found, while no change touched it. */
  #found = new Map<HTMLElement, SearchMatch[]>();
  /** Watches the transcript for changed text while a query is set. */
  #observer: MutationObserver | undefined;
  /** The entry marked as holding the current match. */
  #marked: HTMLElement | undefined;
  /** Cards opened only to show the current match. */
  readonly #opened = new Set<HTMLDetailsElement>();

  /** The current match's index (-1 for none) and how many there are. */
  get count(): { current: number; count: number } {
    return { current: this.#current, count: this.#matches.length };
  }

  /** The reader toggled `node` (a card or a group): search no longer folds it. */
  forget(node: HTMLElement | undefined): void {
    if (node instanceof HTMLDetailsElement) this.#opened.delete(node);
  }

  /** Search `transcript` for `query`: the newest match becomes current and
   *  its cards open; it is returned for the caller to scroll to. The caller
   *  draws the whole transcript first. */
  search(transcript: HTMLElement, query: string): SearchMatch | undefined {
    this.#query = query;
    this.#found.clear();
    this.#observer?.disconnect();
    this.#observer = undefined;
    if (query.trim() !== "") this.#watch(transcript);
    this.#matches = this.#findAll(transcript);
    this.#current = this.#matches.length - 1;
    return this.#show(transcript);
  }

  /** Make the older (-1) or newer (1) match current, wrapping, and open it. */
  step(transcript: HTMLElement, step: 1 | -1): SearchMatch | undefined {
    this.#current = stepMatch(this.#current, this.#matches.length, step);
    return this.#show(transcript);
  }

  /** Search is off: no matches, no highlights, no mark. Returns the cards
   *  opened to show the last current match and still open: they stay open,
   *  as the reader's own choice. */
  clear(): HTMLDetailsElement[] {
    this.#query = "";
    this.#matches = [];
    this.#current = -1;
    this.#found.clear();
    this.#observer?.disconnect();
    this.#observer = undefined;
    const kept = [...this.#opened].filter((node) => node.open);
    this.#opened.clear();
    this.#paint();
    return kept;
  }

  /** After a redraw, the same query over the new text: entries whose text
   *  did not change keep their matches. The current match stays on its entry
   *  and its place there while that still exists, else the nearest one left.
   *  Nothing opens and nothing scrolls. */
  refresh(transcript: HTMLElement): void {
    if (this.#query === "") return;
    const was = this.#matches[this.#current];
    const matches = this.#findAll(transcript);
    let current = was
      ? matches.findIndex(
          (m) => m.entry === was.entry && m.ordinal === was.ordinal,
        )
      : -1;
    if (current < 0)
      current = was
        ? Math.min(this.#current, matches.length - 1)
        : matches.length - 1;
    this.#matches = matches;
    this.#current = current;
    this.#paint();
  }

  /** Note the entries whose text changes from now on (see `#findAll`). */
  #watch(transcript: HTMLElement): void {
    this.#observer = new MutationObserver((records) => this.#changed(records));
    this.#observer.observe(transcript, {
      subtree: true,
      childList: true,
      characterData: true,
      // A tool card's preview shows or hides with its diff.
      attributes: true,
      attributeFilter: ["hidden"],
    });
  }

  /** Forget what was found in the entries `records` touched. */
  #changed(records: readonly MutationRecord[]): void {
    for (const record of records) {
      const node =
        record.target instanceof Element
          ? record.target
          : record.target.parentElement;
      const entry = node?.closest<HTMLElement>(ENTRY);
      if (entry) this.#found.delete(entry);
    }
  }

  #findAll(transcript: HTMLElement): SearchMatch[] {
    // Changes since the last look, before the observer would report them.
    if (this.#observer) this.#changed(this.#observer.takeRecords());
    const matches: SearchMatch[] = [];
    const found = new Map<HTMLElement, SearchMatch[]>();
    if (this.#query.trim() !== "")
      // Every drawn entry's root, in order: one that came or changed since
      // the last look is read again.
      for (const entry of transcript.querySelectorAll<HTMLElement>(ENTRY)) {
        let own = this.#found.get(entry);
        if (own === undefined) {
          own = [];
          for (const root of searchRoots(entry))
            for (const range of findRanges(root, this.#query))
              own.push({ entry, ordinal: own.length, range });
        }
        found.set(entry, own);
        matches.push(...own);
      }
    this.#found = found;
    return matches;
  }

  /** Open every card the current match sits in, fold again the ones opened
   *  only for an earlier match (typing a query moves through many), then
   *  highlight it. */
  #show(transcript: HTMLElement): SearchMatch | undefined {
    const match = this.#matches[this.#current];
    const chain = new Set<HTMLDetailsElement>();
    for (
      let node = match?.range.startContainer.parentElement ?? null;
      node && node !== transcript;
      node = node.parentElement
    )
      if (node instanceof HTMLDetailsElement) chain.add(node);
    for (const node of this.#opened) {
      if (chain.has(node)) continue;
      node.open = false;
      this.#opened.delete(node);
    }
    for (const node of chain) {
      if (node.open) continue;
      node.open = true;
      this.#opened.add(node);
    }
    this.#paint();
    return match;
  }

  /** Highlight every match and, stronger, the current one; mark the current
   *  one's entry too, which shows without the Custom Highlight API. */
  #paint(): void {
    const current = this.#matches[this.#current];
    if (this.#marked !== current?.entry)
      this.#marked?.classList.remove("search-current");
    // A redraw can reset an entry's classes: mark it again every time.
    current?.entry.classList.add("search-current");
    this.#marked = current?.entry;
    if (!canHighlight()) return;
    if (this.#matches.length > 0)
      CSS.highlights.set(
        SEARCH_HIGHLIGHT,
        new Highlight(...this.#matches.map((m) => m.range)),
      );
    else CSS.highlights.delete(SEARCH_HIGHLIGHT);
    if (current)
      CSS.highlights.set(SEARCH_CURRENT, new Highlight(current.range));
    else CSS.highlights.delete(SEARCH_CURRENT);
  }
}
