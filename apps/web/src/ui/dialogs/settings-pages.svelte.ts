import type { OverlayEntry } from "../../core/history-nav";
import type { OverlayOpener } from "./dialog-state.svelte";
import type { SettingsPage } from "./workspace-context";

/**
 * Which Settings page is open, for Hardpoint `SettingsLayout`'s bindable
 * `value` and `stacked`. While the layout is stacked (the category list and
 * one page take turns), an open page holds a history entry above Settings'
 * own, so Android back returns to the list, as the page's Back control does.
 * Side by side the list stays in view, so no page holds an entry and back
 * closes Settings.
 */
export class SettingsPages {
  #value = $state("");
  #stacked = $state(true);
  #entry: OverlayEntry | undefined;
  /**
   * A pair started from Machines is running; its prompt stacks on Settings.
   * It stays true until the pair settles, also while back has hidden the
   * prompt during its last step, so a page opened then gets its entry only
   * once the pair settles (a short window; back closes Settings meanwhile).
   */
  #pairing = false;
  readonly #onOverlay: OverlayOpener;
  readonly #covered: () => boolean;

  /**
   * `covered` is true while a dialog stacked on Settings (About) holds the
   * entry above Settings'; a page's entry waits for it to close (`sync`), so
   * back always closes the top dialog first. A running pair (`pairing`)
   * covers Settings the same way.
   */
  constructor(onOverlay: OverlayOpener, covered: () => boolean) {
    this.#onOverlay = onOverlay;
    this.#covered = covered;
  }

  /** The open page; `""` for none: the list, or side by side the first page. */
  get value(): string {
    return this.#value;
  }

  /** For `bind:value`: a row opened its page, or Back returned to the list. */
  set value(next: string) {
    this.#value = next;
    this.#sync();
  }

  get stacked(): boolean {
    return this.#stacked;
  }

  /** For `bind:stacked`: the layout changed form. */
  set stacked(next: boolean) {
    this.#stacked = next;
    this.#sync();
  }

  /**
   * Settings opened, at `page` or at the list; or it closed, which drops the
   * open page and its entry. Call it after Settings' own entry exists, so the
   * page's entry sits above it.
   */
  reset(page: SettingsPage | "" = ""): void {
    this.#value = page;
    this.#sync();
  }

  /** The dialog stacked on Settings closed: give a page waiting for its entry one. */
  sync(): void {
    this.#sync();
  }

  /** A pair from Settings > Machines started (`true`) or settled (`false`). */
  pairing(running: boolean): void {
    this.#pairing = running;
    this.#sync();
  }

  /** Keep one entry while a page shows stacked, and none otherwise. */
  #sync(): void {
    const wanted = this.#stacked && this.#value !== "";
    if (wanted && this.#entry === undefined) {
      if (this.#pairing || this.#covered()) return;
      // Back pops the entry: the list shows again.
      this.#entry = this.#onOverlay(() => {
        this.#entry = undefined;
        this.#value = "";
      });
    } else if (!wanted && this.#entry !== undefined) {
      const entry = this.#entry;
      this.#entry = undefined;
      entry.dismiss();
    }
  }
}
