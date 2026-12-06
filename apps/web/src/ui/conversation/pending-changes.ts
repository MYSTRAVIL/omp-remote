/// <reference lib="dom" />

/** What the composer can ask the host to change on a running session. */
export type ChangeKind = "model" | "effort" | "fast" | "compact";

/** How long a change may wait for the session to show it before the composer says so. */
export const CHANGE_EXPIRES_MS = 20_000;

interface OpenChange {
  /** What the control shows while the change is out ("Switching to Opus…"). */
  readonly label: string;
  /** True once the session's own state shows the change. */
  readonly settled: () => boolean;
  readonly timer: number;
}

/**
 * The composer's changes the host has not shown yet. A tap on the model chip,
 * the fast toggle or Compact only asks; the answer is the session's own state
 * changing (or a refusal), so each stays pending until `check` finds its state
 * or `clear` is told it will not come. A change nothing answers expires, so
 * a control is never stuck busy.
 */
export class PendingChanges {
  readonly #open = new Map<ChangeKind, OpenChange>();
  readonly #redraw: () => void;
  readonly #expired: (kind: ChangeKind, label: string) => void;

  constructor(
    redraw: () => void,
    expired: (kind: ChangeKind, label: string) => void,
  ) {
    this.#redraw = redraw;
    this.#expired = expired;
  }

  /**
   * Begin waiting for `kind`; an earlier change of the same kind is replaced.
   * A change the session already shows is not waited for.
   */
  start(kind: ChangeKind, label: string, settled: () => boolean): void {
    this.#drop(kind);
    if (settled()) {
      this.#redraw();
      return;
    }
    const timer = window.setTimeout(() => {
      const open = this.#open.get(kind);
      if (open === undefined) return;
      this.#open.delete(kind);
      this.#expired(kind, open.label);
      this.#redraw();
    }, CHANGE_EXPIRES_MS);
    this.#open.set(kind, { label, settled, timer });
    this.#redraw();
  }

  /** What `kind` shows while it waits; undefined when nothing is out. */
  label(kind: ChangeKind): string | undefined {
    return this.#open.get(kind)?.label;
  }

  /** Whether any change is out. */
  get busy(): boolean {
    return this.#open.size > 0;
  }

  /** Settle every change whose state the session now shows. */
  check(): void {
    let changed = false;
    for (const [kind, open] of this.#open)
      if (open.settled()) {
        this.#drop(kind);
        changed = true;
      }
    if (changed) this.#redraw();
  }

  /** Stop waiting for `kind` (a refusal or a failed send), or for all. */
  clear(kind?: ChangeKind): void {
    const kinds = kind === undefined ? [...this.#open.keys()] : [kind];
    let changed = false;
    for (const each of kinds) changed = this.#drop(each) || changed;
    if (changed) this.#redraw();
  }

  /** Stop every wait without a redraw or an expiry notice: the composer is gone. */
  dispose(): void {
    for (const kind of [...this.#open.keys()]) this.#drop(kind);
  }

  #drop(kind: ChangeKind): boolean {
    const open = this.#open.get(kind);
    if (open === undefined) return false;
    window.clearTimeout(open.timer);
    this.#open.delete(kind);
    return true;
  }
}
