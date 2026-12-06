import {
  type PushOfferStorage,
  markPushOffered,
  shouldOfferPush,
} from "../../core/push-offer";
import type { PushState } from "../../core/push-subscribe";

/** What the offer needs of the device's push registration (`PushEnrolment`). */
export interface PushOfferTarget {
  readonly preferences: { readonly decided: boolean };
  readonly state: PushState;
  setEnabled(on: boolean): Promise<void>;
}

/**
 * The one-time "Get a notification when a session needs you?" offer, made
 * after sign-in on a device with no saved push choice (see `shouldOfferPush`);
 * `NoticeDock` shows it. Turn on asks for permission within the tap, as
 * Settings' switch does, and says so when it could not; Not now saves push as
 * off, which Settings can undo. Either way the device is never offered again.
 */
export class PushOfferState {
  readonly #push: PushOfferTarget;
  readonly #storage: PushOfferStorage;
  #shown = $state(false);
  #failed = $state(false);
  #busy = $state(false);

  constructor(push: PushOfferTarget, storage: PushOfferStorage) {
    this.#push = push;
    this.#storage = storage;
  }

  /** The offer is on screen. */
  get shown(): boolean {
    return this.#shown;
  }

  /** Turn on did not take: the offer says so and only closes. */
  get failed(): boolean {
    return this.#failed;
  }

  /** Turn on's request runs. */
  get busy(): boolean {
    return this.#busy;
  }

  /** Show the offer when this device should get it; true when it was shown. */
  offerIfNeeded(): boolean {
    if (
      !shouldOfferPush({
        decided: this.#push.preferences.decided,
        state: this.#push.state,
        storage: this.#storage,
      })
    )
      return false;
    markPushOffered(this.#storage);
    this.#failed = false;
    this.#shown = true;
    return true;
  }

  hide(): void {
    this.#shown = false;
  }

  /** Not now: push is saved as off. */
  later(): void {
    void this.#push.setEnabled(false);
    this.hide();
  }

  async turnOn(): Promise<void> {
    this.#busy = true;
    await this.#push.setEnabled(true);
    this.#busy = false;
    if (this.#push.state.status === "on") {
      this.hide();
      return;
    }
    // A real outcome, not a guess: say it could not be turned on.
    this.#failed = true;
  }
}
