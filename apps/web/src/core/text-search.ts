// Find-in-transcript: the pure half. The view collects the text it shows,
// split into the DOM's text nodes; these helpers find the matches in that text
// and map them back to node offsets, so a match can cross a markdown boundary
// (`**bold**` text, a link) and still be one match.

/** A match in a joined text: `[start, end)` in UTF-16 units. */
export interface TextMatch {
  readonly start: number;
  readonly end: number;
}

/** A spot inside one of the pieces a joined text was built from. */
export interface PiecePoint {
  readonly piece: number;
  readonly offset: number;
}

/** Every non-overlapping, case-insensitive occurrence of `query` in `text`,
 *  in order. The query is literal text, never a pattern. */
export function findMatches(text: string, query: string): TextMatch[] {
  if (query.trim() === "") return [];
  // The pattern runs over `text` itself (no lowercased copy, whose length can
  // differ), so match offsets index the original text.
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "giu",
  );
  const matches: TextMatch[] = [];
  for (const found of text.matchAll(pattern))
    matches.push({ start: found.index, end: found.index + found[0].length });
  return matches;
}

/**
 * Where `offset` in the joined text falls, given each piece's length. A match
 * start at a piece boundary belongs to the next piece (`end: false`); a match
 * end at a boundary stays in the piece it ends (`end: true`), so a range
 * never starts or ends in a piece it does not cover.
 */
export function locate(
  lengths: readonly number[],
  offset: number,
  end: boolean,
): PiecePoint {
  let before = 0;
  for (let piece = 0; piece < lengths.length; piece++) {
    const length = lengths[piece] ?? 0;
    const inside = end ? offset <= before + length : offset < before + length;
    if (inside && offset >= before) return { piece, offset: offset - before };
    before += length;
  }
  const last = Math.max(0, lengths.length - 1);
  return { piece: last, offset: lengths[last] ?? 0 };
}

/** The match after (`step` 1) or before (`step` -1) `current`, wrapping; the
 *  first (or last) when none is current. -1 when there are none. */
export function stepMatch(
  current: number,
  count: number,
  step: 1 | -1,
): number {
  if (count === 0) return -1;
  if (current < 0 || current >= count) return step === 1 ? 0 : count - 1;
  return (current + step + count) % count;
}
