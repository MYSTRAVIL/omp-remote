import { DialogState, type OverlayOpener } from "./dialog-state.svelte";

/**
 * A question for `ConfirmDialog.svelte`: pass `dialog`, `detail` and
 * `confirm` as its `dialog`, `detail` and `onconfirm`.
 */
export class ConfirmQuestion {
  readonly dialog: DialogState;
  /** The dialog's description: what the action does. */
  detail = $state("");
  #answer: ((confirmed: boolean) => void) | undefined;

  constructor(onOverlay: OverlayOpener) {
    this.dialog = new DialogState(onOverlay, () => this.#settle(false));
  }

  /**
   * Opens the dialog with `detail`. Resolves true when the action is
   * pressed, false on every other way out: Cancel, Close, Escape, back, a
   * newer question or `close()`.
   */
  ask(detail: string): Promise<boolean> {
    this.#settle(false);
    this.detail = detail;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.#answer = resolve;
    this.dialog.show();
    return promise;
  }

  /** The action was pressed. */
  readonly confirm = (): void => {
    this.#settle(true);
    this.dialog.close();
  };

  close(): void {
    this.dialog.close();
    this.#settle(false);
  }

  #settle(confirmed: boolean): void {
    const pending = this.#answer;
    this.#answer = undefined;
    pending?.(confirmed);
  }
}
