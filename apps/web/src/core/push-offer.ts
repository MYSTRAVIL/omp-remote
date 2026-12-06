import type { PushState } from "./push-subscribe";

/** `localStorage` key: this device was offered notifications once. */
export const PUSH_OFFERED_KEY = "omp-remote.push.offered";

/** The slice of `Storage` the offer's "asked once" mark lives in. */
export interface PushOfferStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Whether to offer notifications now: once per device, after sign-in, to a
 * device with no saved push choice whose automatic registration did not
 * take. A device with a saved choice (on or off) is left as it is, and one
 * already registered, blocked, unsupported or still working has nothing to
 * offer. Storage that can't be read counts as already offered.
 */
export function shouldOfferPush(input: {
  decided: boolean;
  state: PushState;
  storage: PushOfferStorage;
}): boolean {
  if (input.decided) return false;
  if (input.state.status !== "off" && input.state.status !== "failed")
    return false;
  try {
    return input.storage.getItem(PUSH_OFFERED_KEY) === null;
  } catch {
    return false;
  }
}

/** Remember the offer was made, so it is never made again on this device. */
export function markPushOffered(storage: PushOfferStorage): void {
  try {
    storage.setItem(PUSH_OFFERED_KEY, "1");
  } catch {
    // Unwritable storage: the next sign-in checks and finds it unreadable too.
  }
}
