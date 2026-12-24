import type { UserWaits } from "./omp-session";

/** omp does not tell an extension what a dialog asks. */
const DESK_DIALOG = "A dialog at the desk";
/** How long a dialog must be open before the phone hears of it: one answered
 *  at once is no news, and one the phone is asked about too gets there first. */
const SETTLE_MS = 2_000;

export interface DeskWaitHost {
  waits: UserWaits;
  /** The questions the phone was asked: how many are open, and how many there
   *  were in all. */
  asked: () => { open: number; raised: number };
  /** Runs `run` after `ms`; returns the cancel. */
  schedule: (ms: number, run: () => void) => () => void;
  /** omp waits in the dialog named, or no longer waits (undefined). */
  tell: (dialog: string | undefined) => void;
}

/**
 * Tells of the dialogs omp waits for the user in that only the desk shows: an
 * extension's confirm or input, a sign-in, a settings question. One the phone
 * was asked about while it was open (a question, a tool approval, a plan
 * review) is none of these; in Collab the host-agent also knows the room's.
 */
export class DeskWaitWatch {
  readonly #host: DeskWaitHost;
  readonly #unsubscribe: () => void;
  /** The open dialog: the phone's questions when it opened. */
  #open: { asked: boolean; raised: number } | undefined;
  #told = false;
  #cancel: (() => void) | undefined;

  constructor(host: DeskWaitHost) {
    this.#host = host;
    this.#unsubscribe = host.waits.onChange(() => this.#look());
    this.#look();
  }

  stop(): void {
    this.#unsubscribe();
    this.#cancel?.();
    this.#cancel = undefined;
  }

  #look(): void {
    if (!this.#host.waits.waiting()) {
      this.#cancel?.();
      this.#cancel = undefined;
      this.#open = undefined;
      if (this.#told) this.#host.tell(undefined);
      this.#told = false;
      return;
    }
    if (this.#open) return;
    const { open, raised } = this.#host.asked();
    this.#open = { asked: open > 0, raised };
    this.#cancel = this.#host.schedule(SETTLE_MS, () => this.#settled());
  }

  #settled(): void {
    this.#cancel = undefined;
    const { open, raised } = this.#host.asked();
    if (!this.#open || this.#open.asked) return;
    if (open > 0 || raised !== this.#open.raised) return;
    this.#told = true;
    this.#host.tell(DESK_DIALOG);
  }
}
