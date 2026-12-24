import { flushSync } from "svelte";
import type { ResendOutcome } from "../../core/resend";
import { RESEND_NOTES } from "./session-view";

/** A row's Resend: one attempt at a time, and what became of the last one. */
export class ResendAttempt {
  /** A resend is on its way. */
  sending = $state(false);
  /** Why the last one sent nothing; empty when there is nothing to say. */
  note = $state("");

  /**
   * Run `resend` unless one is on its way; it returns undefined where nothing
   * can resend. The outcome is said once the app reports it, if `wanted`
   * still holds then: a prompt delivered meanwhile needs no word. For event
   * handlers only: it flushes.
   */
  run(
    resend: () => Promise<ResendOutcome> | undefined,
    wanted: () => boolean,
  ): void {
    if (this.sending) return;
    const attempt = resend();
    if (attempt === undefined) return;
    this.sending = true;
    this.note = "";
    flushSync();
    void attempt
      .then(
        (outcome) => RESEND_NOTES[outcome],
        () => RESEND_NOTES["not-taken"],
      )
      .then((said) => {
        this.sending = false;
        if (wanted()) this.note = said;
        flushSync();
      });
  }
}
