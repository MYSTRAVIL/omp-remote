import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync } from "svelte";
import { PUSH_OFFERED_KEY, shouldOfferPush } from "../src/core/push-offer";
import { PushPreferences } from "../src/core/push-preferences";
import type { PushState } from "../src/core/push-subscribe";
import {
  PushOfferState,
  type PushOfferTarget,
} from "../src/ui/notices/push-offer.svelte";
import { mountMessages } from "./app-messages";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => localStorage.clear());
afterEach(() => {
  for (const page of pages) page.end();
  pages.length = 0;
  document.body.replaceChildren();
});

/** Each page load's toast and notice dock, for `end`. */
const pages: { end(): void }[] = [];

/** The offer as main.ts shows it: in the notice dock on the body. */
function offerFor(target: PushOfferTarget): PushOfferState {
  const pushOffer = new PushOfferState(target, localStorage);
  pages.push(mountMessages({ pushOffer }));
  return pushOffer;
}

const PREFERENCES_KEY = "omp-remote.push.preferences";

const FAILED: PushState = {
  status: "failed",
  problem: "notifications weren't allowed",
};

test("a device with no saved push choice is undecided, and the default stays on", () => {
  const fresh = new PushPreferences();
  expect(fresh.decided).toBe(false);
  expect(fresh.enabled).toBe(true);
});

test("a saved choice, either way, counts as decided and keeps its value", () => {
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ enabled: true }));
  const on = new PushPreferences();
  expect(on.decided).toBe(true);
  expect(on.enabled).toBe(true);

  localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ enabled: false }));
  const off = new PushPreferences();
  expect(off.decided).toBe(true);
  expect(off.enabled).toBe(false);

  localStorage.clear();
  const prefs = new PushPreferences();
  prefs.setEnabled(false);
  expect(new PushPreferences().decided).toBe(true);
});

test("the offer is for an undecided device whose registration did not take, once", () => {
  const storage = localStorage;
  const offer = (decided: boolean, state: PushState) =>
    shouldOfferPush({ decided, state, storage });
  expect(offer(false, FAILED)).toBe(true);
  expect(offer(false, { status: "off" })).toBe(true);
  // Already registered, still working, blocked or unsupported: nothing to offer.
  expect(offer(false, { status: "on" })).toBe(false);
  expect(offer(false, { status: "turning-on" })).toBe(false);
  expect(offer(false, { status: "blocked" })).toBe(false);
  expect(offer(false, { status: "unsupported" })).toBe(false);
  // A device with a saved choice is never offered anything.
  expect(offer(true, FAILED)).toBe(false);
  // Offered before.
  storage.setItem(PUSH_OFFERED_KEY, "1");
  expect(offer(false, FAILED)).toBe(false);
});

/** A device's push: the real preferences, a state the test sets, and recorded choices. */
function fakePush(state: PushState) {
  const prefs = new PushPreferences();
  const chosen: boolean[] = [];
  /** Each request's promise: the offer's own continuation was queued on it first. */
  const calls: Promise<void>[] = [];
  const target: PushOfferTarget & { state: PushState } = {
    preferences: prefs,
    state,
    setEnabled: (on) => {
      chosen.push(on);
      if (!on) prefs.setEnabled(false);
      else if (target.state.status !== "blocked") {
        prefs.setEnabled(true);
        target.state = { status: "on" };
      }
      const done = Promise.resolve();
      calls.push(done);
      return done;
    },
  };
  return { target, chosen, calls };
}

const visibleOffer = (): HTMLElement | null => {
  flushSync();
  return document.querySelector<HTMLElement>('.notice-dock [role="status"]');
};
const named = (name: string): HTMLButtonElement | undefined =>
  [
    ...(visibleOffer()?.querySelectorAll<HTMLButtonElement>("button") ?? []),
  ].find((node) => node.textContent?.trim() === name);

test("first sign-in on an undecided device offers notifications once, and Turn on registers from the tap", async () => {
  const { target, chosen, calls } = fakePush(FAILED);
  const offer = offerFor(target);
  expect(offer.offerIfNeeded()).toBe(true);
  expect(visibleOffer()?.textContent).toContain("Get a notification");

  named("Turn on")?.click();
  await Promise.all(calls);
  expect(chosen).toEqual([true]);
  expect(visibleOffer()).toBeNull();
  expect(new PushPreferences().decided).toBe(true);

  // Never again on this device, even after a fresh page load.
  const again = offerFor(fakePush(FAILED).target);
  expect(again.offerIfNeeded()).toBe(false);
});

test("Not now saves push as off and is never offered again", async () => {
  const { target, chosen } = fakePush(FAILED);
  const offer = offerFor(target);
  offer.offerIfNeeded();
  named("Not now")?.click();
  expect(chosen).toEqual([false]);
  expect(visibleOffer()).toBeNull();
  expect(new PushPreferences().enabled).toBe(false);
  expect(offer.offerIfNeeded()).toBe(false);
});

test("when Turn on cannot register, the offer says so instead of claiming success", async () => {
  const { target, chosen, calls } = fakePush(FAILED);
  const offer = offerFor(target);
  offer.offerIfNeeded();
  // The browser blocks notifications before the tap's request settles.
  target.state = { status: "blocked" };
  named("Turn on")?.click();
  await Promise.all(calls);
  expect(chosen).toEqual([true]);
  expect(visibleOffer()?.textContent).toContain("could not be turned on");
  expect(named("Turn on")).toBeUndefined();
  // Nothing was saved as on, so Settings still tells the truth.
  expect(new PushPreferences().decided).toBe(false);
  named("Close")?.click();
  expect(visibleOffer()).toBeNull();
});
