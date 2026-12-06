/** The workspace's own keys: find in the conversation, the composer, and
 *  the previous or next session in the list. */
export type Shortcut = "search" | "composer" | "previous" | "next";

/** The keys and modifiers of a key press. */
export type ShortcutKey = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
>;

/**
 * The shortcut `event` asks for: Ctrl+F and Ctrl+K (Cmd on an `apple`
 * keyboard) find in the conversation and focus the composer; Alt+Up and
 * Alt+Down (Option on an Apple keyboard) move to the previous or next
 * session. Any other modifier with them is someone else's key.
 */
export function shortcutFor(
  event: ShortcutKey,
  apple: boolean,
): Shortcut | undefined {
  const command = apple
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (command && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "f") return "search";
    if (key === "k") return "composer";
    return undefined;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return undefined;
  if (event.key === "ArrowUp") return "previous";
  if (event.key === "ArrowDown") return "next";
  return undefined;
}

/**
 * The session one row above (`-1`) or below (`1`) `current` in `order`, the
 * list's rows from the top. With none open, Down opens the first row and Up
 * the last; past either end there is none.
 */
export function stepSession(
  order: readonly string[],
  current: string | undefined,
  step: 1 | -1,
): string | undefined {
  const at = current === undefined ? -1 : order.indexOf(current);
  if (at < 0) return step === 1 ? order[0] : order.at(-1);
  return order[at + step];
}
