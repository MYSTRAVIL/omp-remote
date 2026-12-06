import type { OverlayEntry } from "../../core/history-nav";

/** Gives an opened overlay its history entry (`ControlHandlers.onOverlay`). */
export type OverlayOpener = (close: () => void) => OverlayEntry;

/**
 * Whether one dialog is open, kept in step with its history entry. `show`
 * gives the dialog an entry, so Android back closes it. Closing it any other
 * way (Close, Escape, Cancel, an action, `close()`) pops that entry. Bind a
 * Hardpoint `Dialog` to `open`: the dialog's own close goes through `close()`.
 */
export class DialogState {
  #open = $state(false);
  #entry: OverlayEntry | undefined;
  readonly #onOverlay: OverlayOpener;
  readonly #onClosed: (() => void) | undefined;

  /** `onClosed` runs once per close, however the dialog closed. */
  constructor(onOverlay: OverlayOpener, onClosed?: () => void) {
    this.#onOverlay = onOverlay;
    this.#onClosed = onClosed;
  }

  get open(): boolean {
    return this.#open;
  }

  /** For `bind:open`: the dialog opened or closed itself. */
  set open(value: boolean) {
    if (value) this.show();
    else this.close();
  }

  show(): void {
    if (this.#open) return;
    this.#open = true;
    // Back, or a navigation away, closes it; its entry is already gone.
    this.#entry = this.#onOverlay(() => this.#closed());
  }

  close(): void {
    if (!this.#open) return;
    const entry = this.#entry;
    this.#closed();
    entry?.dismiss();
  }

  #closed(): void {
    this.#entry = undefined;
    if (!this.#open) return;
    this.#open = false;
    this.#onClosed?.();
  }
}
