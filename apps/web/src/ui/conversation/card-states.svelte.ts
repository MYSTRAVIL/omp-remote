import { SvelteMap } from "svelte/reactivity";

const GROUP = "group:";

/** A group's key in `CardStates`: apart from its first entry's own key. */
export function groupKey(firstKey: string): string {
  return `${GROUP}${firstKey}`;
}

/**
 * Whether each card (a tool call or a thinking row, by its entry's key) and
 * each group line (by `groupKey`) is open, kept beside the transcript rather
 * than in its components: a card the transcript draws again (moved into a
 * group as a run grows) opens as it was. A card the reader toggled is theirs:
 * the chat preferences no longer decide it.
 */
export class CardStates {
  readonly #open = new SvelteMap<string, boolean>();
  readonly #touched = new Set<string>();
  /** Each drawn card's key, by its `details` element (search knows nodes). */
  readonly #keys = new WeakMap<Element, string>();
  readonly #onToggled: (node: HTMLElement | undefined) => void;

  /** `onToggled` hears each of the reader's own toggles, with the card's node. */
  constructor(onToggled: (node: HTMLElement | undefined) => void) {
    this.#onToggled = onToggled;
  }

  isOpen(key: string): boolean {
    return this.#open.get(key) ?? false;
  }

  setOpen(key: string, open: boolean): void {
    if (this.#open.get(key) !== open) this.#open.set(key, open);
  }

  /** The card had an open state before: one drawn again keeps it. */
  known(key: string): boolean {
    return this.#open.has(key);
  }

  /** The reader opened or closed it themselves. */
  touched(key: string): boolean {
    return this.#touched.has(key);
  }

  /** `node` is the card keyed `key`, as drawn now. */
  place(key: string, node: Element): void {
    this.#keys.set(node, key);
  }

  /** The reader toggled the card keyed `key` (its summary). */
  toggled(key: string, node: HTMLElement | undefined): void {
    this.#touched.add(key);
    this.#onToggled(node);
  }

  /** The card drawn as `node` is the reader's from now on. */
  keep(node: Element): void {
    const key = this.#keys.get(node);
    if (key !== undefined) this.#touched.add(key);
  }

  /** Forget the cards and groups of entries no longer drawn. */
  prune(drawn: ReadonlySet<string>): void {
    const gone = (key: string): boolean =>
      !drawn.has(key.startsWith(GROUP) ? key.slice(GROUP.length) : key);
    for (const key of this.#open.keys()) if (gone(key)) this.#open.delete(key);
    for (const key of this.#touched) if (gone(key)) this.#touched.delete(key);
  }
}
