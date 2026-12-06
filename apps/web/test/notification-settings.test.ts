import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick } from "svelte";
import { installSessionHistory } from "../src/core/history-nav";
import { PushPreferences } from "../src/core/push-preferences";
import { PushEnrolment, type PushState } from "../src/core/push-subscribe";
import { readQuietWhileOpen } from "../src/core/sw-caches";
import type { ControlHandlers } from "../src/ui/handlers";
import { DEVICE } from "./fixtures/device";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory } from "./fixtures/fake-history";
import {
  RELAY,
  type RelayCall,
  fakeCaches,
  fakePushManager,
  fakeRelay,
} from "./fixtures/fake-push";
import { ManualClock } from "./fixtures/manual-clock";
import { openSettingsPage, settingsCategories } from "./fixtures/settings";
import { renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});
beforeEach(() => localStorage.clear());

/**
 * Mount the workspace with push as main.ts wires it: an enrolment over this
 * browser's push preferences and a relay at `routes`, a redraw on every push
 * state change, and the Cache Storage the service worker reads the quiet
 * choice from. Signed in; Settings open at its Notifications page, and the
 * categories its list showed before that page opened. With `gate`, the
 * sign-in's registration waits for it and Settings opens meanwhile
 * (`signedIn` settles once it is done); `clock` times the section's lines.
 */
async function openNotifications(
  opts: {
    routes?: Record<string, unknown>;
    permission?: PermissionState;
    gate?: Promise<void>;
    clock?: ManualClock;
  } = {},
) {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const fake = fakePushManager({ permission: opts.permission });
  const calls: RelayCall[] = [];
  const worker = fakeCaches();
  const booted = worker.written();
  const preferences = new PushPreferences(worker.caches);
  await booted;
  const push = new PushEnrolment({
    baseUrl: "https://rp.test",
    fetch: fakeRelay(opts.routes ?? RELAY, calls),
    pushManager: async () => {
      await opts.gate;
      return fake.pushManager;
    },
    requestPermission: fake.prompt,
    preferences,
    device: async () => DEVICE,
  });
  const handlers: ControlHandlers = {
    onSelect: (id) => nav.open(id),
    onBack: () => nav.back(),
    onOverlay: (close) => nav.overlay(close),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    push,
    schedule: opts.clock?.schedule,
    now: opts.clock?.now,
  };
  const root = document.createElement("div");
  document.body.append(root);
  const draw = () =>
    renderTree(
      root,
      [{ machineId: "m1", label: "m1", projects: [] }],
      handlers,
    );
  push.subscribe(draw);
  draw();
  const signedIn = push.signedIn("token");
  if (opts.gate === undefined) await signedIn;
  [...root.querySelectorAll("button")]
    .find((node) => node.textContent === "Settings")
    ?.click();
  // Settings is a Hardpoint dialog, portalled to the body, and it mounts its
  // layers one tick after its first open.
  flushSync();
  await tick();
  flushSync();
  const settings = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!settings) throw new Error("Settings did not open");
  const categories = settingsCategories(settings);
  const section = openSettingsPage(settings, "Notifications");

  /** A switch as assistive technology finds it: by its role and label. */
  const toggle = (label: string): HTMLButtonElement => {
    // The section follows push state; let it draw what the state says.
    flushSync();
    const match = [
      ...section.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    ].find((node) => node.labels?.[0]?.textContent === label);
    if (!match) throw new Error(`no "${label}" switch`);
    return match;
  };
  const isOn = (label: string): boolean =>
    toggle(label).getAttribute("aria-checked") === "true";
  const turn = (label: string, on: boolean): void => {
    if (isOn(label) === on) throw new Error(`"${label}" is already ${on}`);
    toggle(label).click();
  };
  /** Resolves at the next push state change that `done` accepts. */
  const settles = (done: (state: PushState) => boolean): Promise<void> => {
    const settled = Promise.withResolvers<void>();
    const stop = push.subscribe(() => {
      if (!done(push.state)) return;
      stop();
      settled.resolve();
    });
    return settled.promise;
  };
  const retry = (): HTMLButtonElement | undefined => {
    flushSync();
    return [...section.querySelectorAll("button")].find(
      (node) =>
        node.textContent?.trim() === "Try again" &&
        node.closest("[hidden]") === null,
    );
  };
  /** The line under the push switch. */
  const line = (): string => {
    flushSync();
    return section.querySelector(".state")?.textContent ?? "";
  };
  return {
    categories,
    section,
    toggle,
    isOn,
    turn,
    settles,
    retry,
    fake,
    push,
    line,
    signedIn,
    worker,
    registrations: () =>
      calls.filter((call) => call.path === "/push/subscription"),
  };
}

test("Notifications follows Chat; the quiet choice there is saved and reaches the service worker", async () => {
  const { categories, turn, worker } = await openNotifications();
  expect(categories.indexOf("Notifications")).toBe(
    categories.indexOf("Chat") + 1,
  );
  expect(categories.indexOf("Notifications")).toBeLessThan(
    categories.indexOf("About"),
  );

  const copied = worker.written();
  turn("Quiet while the app is open", false);
  await copied;
  expect(new PushPreferences().quietWhileOpen).toBe(false);
  expect(await readQuietWhileOpen(worker.caches)).toBe(false);
});

test("turning push off unsubscribes and sets the quiet choice aside; turning it on registers again", async () => {
  const { toggle, turn, settles, fake, registrations } =
    await openNotifications();
  expect(toggle("Quiet while the app is open").disabled).toBe(false);

  const off = settles((state) => state.status === "off");
  turn("Push notifications", false);
  await off;
  expect(fake.subscribed()).toBe(false);
  expect(new PushPreferences().enabled).toBe(false);
  expect(toggle("Quiet while the app is open").disabled).toBe(true);

  const on = settles((state) => state.status === "on");
  turn("Push notifications", true);
  await on;
  expect(fake.subscribed()).toBe(true);
  expect(registrations()).toHaveLength(2);
  expect(new PushPreferences().enabled).toBe(true);
  expect(toggle("Quiet while the app is open").disabled).toBe(false);
});

test("a failed turn-on says why and shows push off", async () => {
  new PushPreferences().setEnabled(false);
  // This relay has no push configured.
  const { section, isOn, turn, settles } = await openNotifications({
    routes: {},
  });

  const failed = settles((state) => state.status === "off");
  turn("Push notifications", true);
  await failed;
  expect(isOn("Push notifications")).toBe(false);
  expect(new PushPreferences().enabled).toBe(false);
  flushSync();
  expect(section.textContent).toContain(
    "the relay doesn't send push notifications",
  );
});

test("blocked notifications offer Try again, which registers once the browser allows them", async () => {
  const { isOn, settles, retry, fake, registrations } = await openNotifications(
    { permission: "denied" },
  );
  expect(registrations()).toEqual([]);
  expect(isOn("Push notifications")).toBe(true);
  const offered = retry();
  if (!offered) throw new Error("blocked push offers no Try again");

  fake.allow();
  const on = settles((state) => state.status === "on");
  offered.click();
  await on;
  expect(registrations()).toHaveLength(1);
  expect(retry()).toBeUndefined();
});

test("a device that saved push on says On while its sign-in registers it again", async () => {
  new PushPreferences().setEnabled(true);
  const gate = Promise.withResolvers<void>();
  const { line, signedIn, registrations } = await openNotifications({
    gate: gate.promise,
    clock: new ManualClock(),
  });
  expect(line()).toStartWith("On. ");
  gate.resolve();
  await signedIn;
  expect(registrations()).toHaveLength(1);
  expect(line()).toStartWith("On. ");
});

test("a device on the default choice says the sign-in turns push on only once that lasts 300 ms, and holds it 400 ms", async () => {
  const clock = new ManualClock();
  const gate = Promise.withResolvers<void>();
  const { line, signedIn } = await openNotifications({
    gate: gate.promise,
    clock,
  });
  expect(line()).toBe("");
  clock.advance(299);
  expect(line()).toBe("");
  clock.advance(1);
  expect(line()).toBe("Turning on push notifications…");

  // Registered 100 ms after the line showed: it holds the 400 ms out.
  clock.advance(100);
  gate.resolve();
  await signedIn;
  clock.advance(299);
  expect(line()).toBe("Turning on push notifications…");
  clock.advance(1);
  expect(line()).toStartWith("On. ");
});

test("a sign-in that turns push on within 300 ms never says it is turning on", async () => {
  const clock = new ManualClock();
  const gate = Promise.withResolvers<void>();
  const { line, signedIn } = await openNotifications({
    gate: gate.promise,
    clock,
  });
  clock.advance(200);
  gate.resolve();
  await signedIn;
  expect(line()).toStartWith("On. ");
  clock.advance(1_000);
  expect(line()).toStartWith("On. ");
});
