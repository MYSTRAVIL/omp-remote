import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, mount, unmount } from "svelte";
import type { ConnectionStatus as Status } from "../src/core/connection-state";
import { islandProps } from "../src/ui/island-props.svelte";
import ConnectionStatus from "../src/ui/shell/ConnectionStatus.svelte";
import { ManualClock } from "./fixtures/manual-clock";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const mounted: Record<string, unknown>[] = [];
afterEach(() => {
  for (const dot of mounted.splice(0)) void unmount(dot);
  document.body.replaceChildren();
});

/** A dot showing `status`, on `clock`; `set()` changes the status as the app
 *  does (the change is drawn before the clock moves on), `shown()` reads the
 *  state the dot draws. */
function dot(status: Status, clock: ManualClock) {
  const props = islandProps<{
    status: Status | undefined;
    onRetry: () => void;
    schedule: ManualClock["schedule"];
    now: ManualClock["now"];
  }>({ status, onRetry: () => {}, schedule: clock.schedule, now: clock.now });
  const target = document.createElement("div");
  document.body.append(target);
  mounted.push(mount(ConnectionStatus, { target, props }));
  flushSync();
  const set = (next: Status): void => {
    props.status = next;
    flushSync();
  };
  const shown = (): string | undefined => {
    flushSync();
    return target.querySelector("button")?.dataset.state;
  };
  return { set, shown };
}

test("the dot says Checking connection only once a send's wait on the link lasts 300 ms, and holds it 400 ms", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connected", clock);
  expect(shown()).toBe("connected");

  // A send waits on the link: no flicker while it may answer at once.
  set("checking");
  clock.advance(299);
  expect(shown()).toBe("connected");
  clock.advance(1);
  expect(shown()).toBe("checking");

  // The answer comes 100 ms after the dot said so: it holds the 400 ms out.
  clock.advance(100);
  set("connected");
  clock.advance(299);
  expect(shown()).toBe("checking");
  clock.advance(1);
  expect(shown()).toBe("connected");
});

test("a lost link says Reconnecting… only once it lasts 300 ms, holds it 400 ms, and a redial within 300 ms never shows it", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connected", clock);

  // A phone back from the background finds its socket dead and redials at once.
  set("reconnecting");
  clock.advance(299);
  expect(shown()).toBe("connected");
  set("connected");
  clock.advance(1_000);
  expect(shown()).toBe("connected");

  // A redial that lasts: Reconnecting… at 300 ms, held 400 ms once it shows.
  set("reconnecting");
  clock.advance(299);
  expect(shown()).toBe("connected");
  clock.advance(1);
  expect(shown()).toBe("reconnecting");
  clock.advance(100);
  set("connected");
  clock.advance(299);
  expect(shown()).toBe("reconnecting");
  clock.advance(1);
  expect(shown()).toBe("connected");
});

test("a link that comes back with a held message still in doubt says Checking connection once the doubt lasts 300 ms", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connected", clock);
  set("reconnecting");
  clock.advance(200);
  // Back, but a message held while it was down waits for the link to prove itself.
  set("checking");
  clock.advance(99);
  expect(shown()).toBe("connected");
  clock.advance(1);
  expect(shown()).toBe("checking");
});

test("a device with no network says Offline at once, and coming back from it says Reconnecting… at once", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connected", clock);
  set("offline");
  expect(shown()).toBe("offline");
  set("reconnecting");
  expect(shown()).toBe("reconnecting");
});

test("coming back from a down link, or drawn while the link is in doubt, the dot says Checking connection at once, never Connected", () => {
  const clock = new ManualClock();
  const rail = dot("reconnecting", clock);
  // A message held while the link was down waits for the reconnected link.
  rail.set("checking");
  expect(rail.shown()).toBe("checking");
  // A session header opens meanwhile.
  const header = dot("checking", clock);
  expect(header.shown()).toBe("checking");
});

test("the first dial of a sign-in says Connecting… only once it lasts 300 ms, holds it 400 ms, and keeps its box and says nothing meanwhile", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connecting", clock);
  // Held in place but not drawn, not announced and not a button to press.
  const quiet = document.querySelector("button");
  expect(quiet?.classList.contains("is-quiet")).toBe(true);
  expect(quiet?.getAttribute("aria-hidden")).toBe("true");
  expect(quiet?.disabled).toBe(true);
  clock.advance(299);
  expect(shown()).toBe("quiet");
  clock.advance(1);
  expect(shown()).toBe("connecting");
  expect(document.querySelector("button")?.classList.contains("is-quiet")).toBe(
    false,
  );

  // It connects 100 ms after the dot said so: Connecting holds the 400 ms out.
  clock.advance(100);
  set("connected");
  clock.advance(299);
  expect(shown()).toBe("connecting");
  clock.advance(1);
  expect(shown()).toBe("connected");
});

test("a first dial that connects within 300 ms never shows Connecting…", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connecting", clock);
  clock.advance(299);
  set("connected");
  expect(shown()).toBe("connected");
  clock.advance(1000);
  expect(shown()).toBe("connected");
});

test("a device with no network says Offline at once, even on the first dial", () => {
  const clock = new ManualClock();
  const { set, shown } = dot("connecting", clock);
  set("offline");
  expect(shown()).toBe("offline");
});
