/** How many session views besides the open one stay mounted for a switch back. */
export const KEPT_VIEWS = 3;

/**
 * The session views to keep mounted, in `views` order, so no kept view moves
 * in the document (a moved scroller loses its place): the open session's;
 * the `KEPT_VIEWS` others shown most recently; and any other holding input
 * that lives only in it (`held`: attachments, an upload, text this device
 * could not save, a typed answer), which is read only for the views past
 * that limit. A view whose session left the tree goes, unless it is open.
 * The open session's view joins at the end when it is new.
 */
export function keptViews(input: {
  readonly views: readonly string[];
  readonly open: string | undefined;
  /** When each view was last shown: larger is later. */
  readonly shownAt: ReadonlyMap<string, number>;
  readonly listed: (id: string) => boolean;
  readonly held: (id: string) => boolean;
}): string[] {
  const { views, open, shownAt, listed, held } = input;
  const recent = new Set(
    views
      .filter((id) => id !== open && listed(id))
      .sort((a, b) => (shownAt.get(b) ?? 0) - (shownAt.get(a) ?? 0))
      .slice(0, KEPT_VIEWS),
  );
  const next = views.filter(
    (id) => id === open || (listed(id) && (recent.has(id) || held(id))),
  );
  if (open !== undefined && !next.includes(open)) next.push(open);
  return next;
}
