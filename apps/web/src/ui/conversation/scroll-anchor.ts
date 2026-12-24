/// <reference lib="dom" />

/**
 * Where a reader who is not following the bottom is: the first transcript
 * entry they see and its neighbours (in case a redraw takes that one away,
 * as when its run folds into a group), each with its distance from the
 * feed's top edge. Empty while nothing is drawn.
 */
export type ScrollAnchor = readonly {
  readonly node: Element;
  readonly top: number;
}[];

/** The transcript's entries in reading order, each one box: a message, a
 *  card, a closed group, and in an open group's place, its own entries. Their
 *  tops and bottoms only grow down the list. Not the button above them: it
 *  stays on top as the page it asked for lands below it, and holding it would
 *  move the reader to that page's first row. */
function leaves(transcript: Element): Element[] {
  return [
    ...transcript.querySelectorAll(
      ".transcript > :not(button), .tool-group[open] > .tool-group-body > *",
    ),
  ].filter(
    (node) =>
      !(
        node instanceof HTMLDetailsElement &&
        node.open &&
        node.classList.contains("tool-group")
      ),
  );
}

/** The reader's place in `feed` now (see `ScrollAnchor`): a binary search
 *  for the first entry whose bottom is below the feed's top edge, or the
 *  last entry when the reader is below them all (the questions). */
export function readAnchor(transcript: Element, feed: Element): ScrollAnchor {
  const nodes = leaves(transcript);
  const edge = feed.getBoundingClientRect().top;
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const bottom = nodes[mid]?.getBoundingClientRect().bottom ?? edge;
    if (bottom > edge) high = mid;
    else low = mid + 1;
  }
  const first = Math.min(low, nodes.length - 1);
  return [first, first + 1, first + 2, first - 1, first - 2].flatMap((at) => {
    const node = nodes[at];
    const box = node?.getBoundingClientRect();
    // An entry with no height (not laid out) cannot say where it moved.
    return node && box && box.height > 0 ? [{ node, top: box.top - edge }] : [];
  });
}

/** How far the content moved under the reader since `anchor` was read: the
 *  first of its entries still drawn, now against then. Undefined when none
 *  is left to tell. */
export function anchorShift(
  anchor: ScrollAnchor,
  feed: Element,
): number | undefined {
  const edge = feed.getBoundingClientRect().top;
  for (const { node, top } of anchor) {
    if (!node.isConnected) continue;
    const box = node.getBoundingClientRect();
    if (box.height > 0) return box.top - edge - top;
  }
  return undefined;
}
