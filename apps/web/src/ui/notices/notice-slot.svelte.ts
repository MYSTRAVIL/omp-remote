import type { NoticeTone } from "@mystravil/hardpoint";

/** The one button a dock notice may carry. Running it dismisses the notice. */
export interface NoticeAction {
  readonly label: string;
  onclick(): void;
}

export interface NoticeOptions {
  /** Absent: neutral information. */
  tone?: NoticeTone;
  action?: NoticeAction;
}

/** The dock notice on screen. */
export interface ShownNotice {
  readonly id: number;
  readonly title: string;
  readonly tone?: NoticeTone;
  readonly action?: NoticeAction;
}

export interface NoticeHandle {
  /** Removes this notice now, if it is still the one on screen. */
  dismiss(): void;
}

/**
 * The one transient notice the dock shows (`NoticeDock`), in module scope so
 * any code can show one, as Hardpoint's `toast()` does. It stays until the
 * user dismisses it, its action runs, a newer one replaces it or its owner
 * removes it once it no longer applies: a notice has no timer.
 */
class NoticeSlot {
  #current = $state.raw<ShownNotice | null>(null);
  #lastId = 0;

  get current(): ShownNotice | null {
    return this.#current;
  }

  /** Shows a notice in place of the one on screen. */
  show(title: string, { tone, action }: NoticeOptions): NoticeHandle {
    this.#lastId += 1;
    const id = this.#lastId;
    this.#current = { id, title, tone, action };
    return { dismiss: () => this.dismiss(id) };
  }

  /** Removes the notice on screen, or only notice `id` when given. */
  dismiss(id?: number): void {
    if (id === undefined || this.#current?.id === id) this.#current = null;
  }
}

export const noticeSlot = new NoticeSlot();

/**
 * Says something the user should know in a notice over every screen, until it
 * is dismissed or replaced. Confirmations are toasts (Hardpoint `toast()`);
 * this is for what went wrong or could not happen. Needs a `NoticeDock`
 * mounted once in the app.
 */
export function notice(
  title: string,
  options: NoticeOptions = {},
): NoticeHandle {
  return noticeSlot.show(title, options);
}
