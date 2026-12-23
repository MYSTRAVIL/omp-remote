import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Scheduler, SessionMeta } from "@omp-remote/protocol";
import { connectIpc } from "@omp-remote/protocol/ipc";
import { flushSync, tick } from "svelte";
import { AgentService } from "../../../packages/agent/src/service";
import { installSessionHistory } from "../src/core/history-nav";
import { MachineCatalogs } from "../src/core/machine-catalogs";
import { RecentlyEnded } from "../src/core/recent-ended";
import { AppStore } from "../src/core/store";
import { UPDATE_RELOADED_KEY } from "../src/core/update-policy";
import type { ControlHandlers } from "../src/ui/handlers";
import { UpdateReload } from "../src/ui/notices/update-reload.svelte";
import type { WorkspaceUpdate } from "../src/ui/shell/workspace";
import { mountMessages } from "./app-messages";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import { ManualClock } from "./fixtures/manual-clock";
import { type Played, stubMotion } from "./fixtures/motion-stub";
import { openSettingsPage } from "./fixtures/settings";
import {
  buttonNamed,
  mountWorkspace,
  sessionList,
  unmountApps,
  workspaceContent,
  workspaceRail,
} from "./fixtures/workspace";

// A phone-sized window: below 600px the rail and the session take turns.
beforeAll(() => {
  GlobalRegistrator.register({ width: 400, height: 800 });
  // happy-dom has no FontFaceSet; the composer only awaits it to re-measure.
  if (!Reflect.has(document, "fonts"))
    Object.defineProperty(document, "fonts", {
      value: { ready: Promise.resolve() },
      configurable: true,
    });
});
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  messages?.end();
  messages = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

/** This test's toast and notice dock, when it mounted them. */
let messages: { end(): void } | undefined;

/** A session whose omp-remote bridge is connected (it handles no extra controls). */
function session(id: string): SessionMeta {
  return {
    id,
    cwd: "/work/app",
    project: "app",
    model: "host/model",
    title: `Session ${id}`,
    pid: 1,
    startedAt: 1,
    controls: [],
  };
}

/** Lists twenty sessions, s0 to s19, on the machine "tower". */
function listSessions(store: AppStore): void {
  store.setMachineList(["tower"]);
  store.applyFrame("tower", {
    t: "sessions",
    sessions: Array.from({ length: 20 }, (_, i) => session(`s${i}`)),
  });
}

/**
 * The app as main.ts wires it: selection through a history-backed `nav`.
 * `open` is a session already open when it mounts (a reload); `unlisted`
 * mounts it before any machine is listed; `clock` runs the app's timers;
 * `catalogs` is the device's cache of each machine's model catalog.
 */
function phone(
  update?: WorkspaceUpdate,
  options: {
    open?: string;
    unlisted?: boolean;
    clock?: ManualClock;
    catalogs?: MachineCatalogs;
  } = {},
) {
  const store = new AppStore(
    Date.now,
    options.catalogs,
    undefined,
    undefined,
    undefined,
    undefined,
    new RecentlyEnded(localStorage),
  );
  if (options.unlisted !== true) listSessions(store);
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: (id) => store.select(id),
    onPopState: (handler) => history.onPop(handler),
  });
  if (options.open !== undefined) nav.open(options.open);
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
    onContinue: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...(options.clock === undefined
      ? {}
      : { schedule: options.clock.schedule, now: options.clock.now }),
  };
  const { root, props } = mountWorkspace(store, handlers, { update });
  const pane = (name: "list" | "detail"): HTMLElement => {
    const node = root.querySelector<HTMLElement>(`.hp-list-detail-${name}`);
    if (!node) throw new Error(`no ${name} pane`);
    return node;
  };
  const shows = (node: HTMLElement): boolean =>
    getComputedStyle(node).display !== "none";
  return { root, props, store, history, pane, shows };
}

test("below 600px, opening a session shows only its view, and back returns to the list where it was scrolled", () => {
  const { root, history, pane, shows } = phone();
  const list = pane("list");
  const detail = pane("detail");
  expect(shows(list)).toBe(true);
  expect(shows(detail)).toBe(false);
  // Stacked, the rail has no Sessions button of its own: the session's
  // header carries back.
  expect(() => buttonNamed(list, "Sessions")).toThrow();

  // The user scrolls down the list and opens a session.
  list.scrollTop = 240;
  list.dispatchEvent(new Event("scroll"));
  const row = sessionList(root).querySelector<HTMLButtonElement>(
    '[data-session-id="s12"]',
  );
  if (!row) throw new Error("row s12 not rendered");
  row.click();
  flushSync();
  expect(history.position()).toBe(1);
  expect(shows(list)).toBe(false);
  expect(shows(detail)).toBe(true);
  const view =
    workspaceContent(root).querySelector<HTMLElement>(".session-view");
  expect(view?.hidden).toBe(false);
  expect(view?.textContent).toContain("Session s12");
  // A hidden pane loses its scroll box, and some browsers its offset.
  list.scrollTop = 0;

  // The header's back button: one history entry back, to the list.
  buttonNamed(detail, "Sessions").click();
  history.flush();
  flushSync();
  expect(history.position()).toBe(0);
  expect(shows(list)).toBe(true);
  expect(shows(detail)).toBe(false);
  expect(list.scrollTop).toBe(240);

  // The device's back gesture does the same from a session.
  row.click();
  flushSync();
  expect(shows(detail)).toBe(true);
  pressBack(history);
  flushSync();
  expect(shows(list)).toBe(true);
  expect(history.leftApp).toBe(false);
});

test("the open session stays on screen with its footer and Continue when its omp dies, Back leads to the list, and its row there opens it again", () => {
  const { root, store, history, pane, shows } = phone(undefined, {
    open: "s1",
  });
  const others = Array.from({ length: 18 }, (_, i) => session(`s${i + 2}`));
  store.applyFrame("tower", { t: "sessions", sessions: others });
  flushSync();
  const detail = pane("detail");
  const view = () =>
    detail.querySelector<HTMLElement>(
      '.session-view[data-session-id="s1"]:not([hidden])',
    );
  expect(shows(detail)).toBe(true);
  expect(view()?.textContent).toContain("This session has ended");
  expect(buttonNamed(detail, "Continue session")).toBeDefined();

  pressBack(history);
  flushSync();
  expect(shows(pane("list"))).toBe(true);
  expect(view()).toBeNull();

  pane("list").querySelector<HTMLButtonElement>(".ended-toggle")?.click();
  flushSync();
  const row = sessionList(root).querySelector<HTMLButtonElement>(
    '[data-session-id="s1"]',
  );
  row?.click();
  flushSync();
  expect(shows(detail)).toBe(true);
  expect(view()?.textContent).toContain("This session has ended");

  // It runs again under the same id: the composer takes messages again.
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [{ ...session("s1"), pid: 99 }, ...others],
  });
  flushSync();
  expect(view()).not.toBeNull();
  expect(view()?.textContent).not.toContain("This session has ended");
});

test("an open session draws each streamed frame through the app without an error, keeping its view", () => {
  const { root, store, pane } = phone();
  const row = sessionList(root).querySelector<HTMLButtonElement>(
    '[data-session-id="s3"]',
  );
  if (!row) throw new Error("row s3 not rendered");
  // Opening it draws its view from the store's notice, outside Svelte's
  // effects: SessionView.update flushes its islands.
  row.click();
  flushSync();
  const view = pane("detail").querySelector<HTMLElement>(".session-view");
  if (!view) throw new Error("no session view");
  for (const text of ["Look", "Looking at", "Looking at the tests"]) {
    store.applyFrame("tower", {
      t: "msg",
      sessionId: "s3",
      msgId: "m1",
      role: "assistant",
      phase: "update",
      text,
    });
    flushSync();
  }
  expect(view.textContent).toContain("Looking at the tests");
  expect(pane("detail").querySelector(".session-view") === view).toBe(true);
});

test("an opened session invites a message only once the store knows it is empty: not before its machine's replay ends, but at once for one this device started", () => {
  // The app's timers (here the view's loading line delay and hold), on a
  // clock moved by hand.
  const clock = new ManualClock();
  const { root, store } = phone(undefined, { unlisted: true, clock });
  const empty = (): string => {
    flushSync();
    return (
      workspaceContent(root).querySelector(
        ".session-view:not([hidden]) .empty-title",
      )?.textContent ?? ""
    );
  };
  store.setMachineList(["tower"]);
  // The machine's live list lands before its replay.
  store.applyFrame("tower", { t: "sessions", sessions: [session("s1")] });
  store.select("s1");
  expect(empty()).toBe("");
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", { t: "sessions", sessions: [session("s1")] });
  expect(empty()).toBe("");
  clock.advance(299);
  expect(empty()).toBe("");
  clock.advance(1);
  expect(empty()).toBe("Loading conversation…");
  store.applyFrame("tower", { t: "replayEnd" });
  // The line showed just before: it holds 400 ms, then the invitation shows.
  clock.advance(399);
  expect(empty()).toBe("Loading conversation…");
  clock.advance(1);
  expect(empty()).toBe("Ready when you are.");

  // The link drops, and a session this device starts lands before the next
  // replay: it is empty from its start.
  store.awaitSnapshots();
  store.beginSpawn({ machineId: "tower", cwd: "/work/app", spawnId: "n1" });
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [session("s1"), { ...session("s2"), spawnId: "n1" }],
  });
  store.clearSpawn();
  store.select("s2");
  expect(empty()).toBe("Ready when you are.");
});

test("the model chip and its sheet show no model until the session's catalog is known, keep it while the machine reconnects, and show the session's own model once its machine has none for it", async () => {
  // The app's timers on a clock that never moves: no skeleton timing here.
  const { root, store } = phone(undefined, { clock: new ManualClock() });
  const chip = (): string => {
    flushSync();
    return (
      workspaceContent(root).querySelector(
        ".session-view:not([hidden]) .model-chip .name",
      )?.textContent ?? ""
    );
  };
  // Listed live, its catalog still on its way.
  store.select("s1");
  expect(chip()).toBe("");
  store.applyFrame("tower", {
    t: "modelCatalog",
    sessionId: "s1",
    models: [
      {
        id: "anthropic/opus",
        name: "Opus",
        provider: "anthropic",
        efforts: [],
      },
    ],
    roles: [],
    currentId: "anthropic/opus",
    configured: true,
  });
  expect(chip()).toBe("Opus");
  // The machine drops off the relay and comes back: its last catalog stays.
  store.setMachineList([]);
  store.setMachineList(["tower"]);
  expect(chip()).toBe("Opus");

  // Its replay sends no catalog for another session, only its footer: that
  // one has none.
  const listed = Array.from({ length: 20 }, (_, i) => session(`s${i}`));
  store.select("s2");
  expect(chip()).toBe("");
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", { t: "sessions", sessions: listed });
  store.applyFrame("tower", {
    t: "state",
    sessionId: "s2",
    model: "host/model",
    streaming: false,
    title: "Session s2",
  });
  store.applyFrame("tower", { t: "replayEnd" });
  expect(chip()).toBe("host/model");

  // A session listed after it waits for its own; its sheet says no list is empty.
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [...listed, session("s20")],
  });
  store.select("s20");
  expect(chip()).toBe("");
  workspaceContent(root)
    .querySelector<HTMLButtonElement>(".session-view:not([hidden]) .model-chip")
    ?.click();
  await tick();
  await tick();
  flushSync();
  const sheet = [...document.querySelectorAll('[role="dialog"]')].find((node) =>
    node.textContent?.includes("Model and effort"),
  );
  if (sheet === undefined) throw new Error("the model sheet is closed");
  expect(sheet.textContent).not.toContain("0 configured");
  expect(sheet.textContent).not.toContain("—");
});

test("the model chip names the session's model by its machine's last catalog, so a catalog that lands after the replay or after the bridge keeps that name, and a session whose catalog never comes keeps a usable chip", () => {
  const clock = new ManualClock();
  // An earlier load heard the machine's catalog.
  const qwen = {
    id: "litellm-local/qwen38-27b-w8a16",
    name: "Qwen3.8 27B",
    provider: "litellm-local",
    efforts: ["low", "medium", "high"],
  };
  const catalogs = new MachineCatalogs(localStorage);
  catalogs.observe("tower", { models: [qwen], roles: [], configured: true });
  const { root, store } = phone(undefined, { unlisted: true, clock, catalogs });
  const shown: string[] = [];
  const chip = (): string => {
    flushSync();
    const text =
      workspaceContent(root).querySelector(
        ".session-view:not([hidden]) .model-chip .name",
      )?.textContent ?? "";
    shown.push(text);
    return text;
  };
  const named = "Qwen3.8 27B · medium";
  const onQwen = (id: string): SessionMeta => ({
    ...session(id),
    model: qwen.id,
  });
  const footer = (sessionId: string) => ({
    t: "state" as const,
    sessionId,
    model: qwen.id,
    thinkingLevel: "medium",
    streaming: false,
    title: `Session ${sessionId}`,
  });
  const late = (sessionId: string) => ({
    t: "modelCatalog" as const,
    sessionId,
    models: [qwen],
    roles: [],
    currentId: qwen.id,
    currentEffort: "medium",
    configured: true,
  });

  // The replay lists the session and its footer and ends before its catalog.
  store.setMachineList(["tower"]);
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [onQwen("s1"), session("s3")],
  });
  store.applyFrame("tower", footer("s1"));
  // A model without an effort.
  store.applyFrame("tower", {
    t: "state",
    sessionId: "s3",
    model: "host/model",
    streaming: false,
    title: "Session s3",
  });
  store.select("s1");
  store.applyFrame("tower", { t: "replayEnd" });
  expect(chip()).toBe(named);
  // Nothing waits on it: no skeleton past the delay or the hold.
  clock.advance(300);
  expect(chip()).toBe(named);
  clock.advance(400);
  expect(chip()).toBe(named);
  store.applyFrame("tower", late("s1"));
  expect(chip()).toBe(named);

  // A room listed before its bridge connects (a restarted host-agent finds
  // rooms first): the bridge's listing names its controls, then its catalog.
  const { controls: _, ...room } = onQwen("s2");
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [onQwen("s1"), room, session("s3")],
  });
  store.applyFrame("tower", footer("s2"));
  store.select("s2");
  expect(chip()).toBe(named);
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [onQwen("s1"), onQwen("s2"), session("s3")],
  });
  expect(chip()).toBe(named);
  store.applyFrame("tower", late("s2"));
  expect(chip()).toBe(named);
  expect(shown.filter((text) => text !== named)).toEqual([]);

  // A model the machine's catalog does not list keeps its own id.
  store.select("s3");
  expect(chip()).toBe("host/model");
  clock.advance(700);
  expect(chip()).toBe("host/model");
});

/** The open session's model chip: its text, its tooltip, and whether it
 *  holds a skeleton. */
function modelChip(root: HTMLElement): {
  text: string;
  title: string;
  skeleton: boolean;
} {
  flushSync();
  const chip = workspaceContent(root).querySelector(
    ".session-view:not([hidden]) .model-chip",
  );
  return {
    text: chip?.querySelector(".name")?.textContent ?? "",
    title: chip?.getAttribute("title") ?? "",
    skeleton: chip?.querySelector(".hp-skeleton") !== null,
  };
}

/** A Collab room as a host-agent lists it before the room's footer and its
 *  bridge are back: by its model's ids, and by its name once heard. */
function room(id: string, modelName?: string): SessionMeta {
  const { controls: _, ...meta } = session(id);
  return {
    ...meta,
    model: "qwen38-27b-w8a16",
    modelId: "litellm-local/qwen38-27b-w8a16",
    ...(modelName === undefined ? {} : { modelName }),
  };
}

/** The room's footer as the host-agent's Collab guest reports it; an
 *  `effort` of undefined is a model without one. */
function roomFooter(sessionId: string, effort: string | undefined) {
  return {
    t: "state" as const,
    sessionId,
    model: "Qwen3.8 27B",
    modelId: "litellm-local/qwen38-27b-w8a16",
    modelName: "Qwen3.8 27B",
    ...(effort === undefined ? {} : { thinkingLevel: effort }),
    streaming: false,
    title: `Session ${sessionId}`,
  };
}

test("the model chip's first label is its whole label, on a device with no cached catalog: never the raw id, nor the name before its effort; with no catalog of its own the chip waits for the footer that says the effort, and a model without one ends on its name", () => {
  const clock = new ManualClock();
  const { root, store } = phone(undefined, { unlisted: true, clock });
  const shown: string[] = [];
  const chip = (): string => {
    const { text } = modelChip(root);
    shown.push(text);
    return text;
  };
  const name = "Qwen3.8 27B";
  const whole = `${name} · medium`;

  // A restarted host-agent lists a room by the name it kept, before the
  // room's footer and its bridge are back.
  store.setMachineList(["tower"]);
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", { t: "sessions", sessions: [room("s1", name)] });
  store.applyFrame("tower", { t: "replayEnd" });
  store.select("s1");
  expect(chip()).toBe("");
  clock.advance(300);
  expect(modelChip(root).skeleton).toBe(true);
  store.applyFrame("tower", roomFooter("s1", "medium"));
  clock.advance(400);
  expect(chip()).toBe(whole);
  // Its bridge is back: its listing names its controls, then its catalog.
  const back = { ...room("s1", name), controls: [] };
  store.applyFrame("tower", { t: "sessions", sessions: [back] });
  expect(chip()).toBe(whole);
  const modelId = "litellm-local/qwen38-27b-w8a16";
  store.applyFrame("tower", {
    t: "modelCatalog",
    sessionId: "s1",
    models: [{ id: modelId, name, provider: "litellm-local", efforts: [] }],
    roles: [],
    currentId: modelId,
    currentEffort: "medium",
    configured: true,
  });
  expect(chip()).toBe(whole);

  // A room whose model's name its host-agent has not heard: its footer, which
  // lands before the skeleton's delay, names it.
  store.applyFrame("tower", { t: "sessions", sessions: [back, room("s2")] });
  store.select("s2");
  expect(chip()).toBe("");
  store.applyFrame("tower", roomFooter("s2", "medium"));
  expect(chip()).toBe(whole);

  // A model without an effort ends on its name.
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [back, room("s2"), room("s3", name)],
  });
  store.select("s3");
  expect(chip()).toBe("");
  store.applyFrame("tower", roomFooter("s3", undefined));
  expect(chip()).toBe(name);
  expect(shown.filter((text) => text !== "")).toEqual([
    whole,
    whole,
    whole,
    whole,
    name,
  ]);
});

test("the model chip of a session no footer can reach names its model by its host-agent's name at once, and keeps it once the session or its machine is back until the footer says the effort", () => {
  const clock = new ManualClock();
  const { root, store } = phone(undefined, { unlisted: true, clock });
  const name = "Qwen3.8 27B";
  store.setMachineList(["tower"]);
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [{ ...room("gone", name), reachable: false }, room("s1", name)],
  });
  store.applyFrame("tower", { t: "replayEnd" });
  // Unreachable: no footer can come, its name is all there is.
  store.select("gone");
  expect(modelChip(root).text).toBe(name);
  clock.advance(700);
  expect(modelChip(root).text).toBe(name);
  // Its room is back: the name stays until the footer says the effort.
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [room("gone", name), room("s1", name)],
  });
  expect(modelChip(root).text).toBe(name);
  clock.advance(700);
  expect(modelChip(root).text).toBe(name);
  store.applyFrame("tower", roomFooter("gone", "medium"));
  expect(modelChip(root).text).toBe(`${name} · medium`);

  // A session waiting for its footer when its machine drops off the relay
  // shows its name meanwhile, and keeps it once the machine is back.
  store.select("s1");
  expect(modelChip(root).text).toBe("");
  store.setMachineList([]);
  clock.advance(700);
  expect(modelChip(root).text).toBe(name);
  store.setMachineList(["tower"]);
  clock.advance(700);
  expect(modelChip(root).text).toBe(name);
  store.applyFrame("tower", roomFooter("s1", "medium"));
  expect(modelChip(root).text).toBe(`${name} · medium`);
});

test("the model chip names a model two providers serve by the provider its session reports", () => {
  const local = {
    id: "litellm-local/qwen3.8:27b",
    name: "Qwen3.8 27B (local)",
    provider: "litellm-local",
    efforts: [],
  };
  const shared = {
    id: "litellm-shared/qwen3.8:27b",
    name: "Qwen3.8 27B (shared)",
    provider: "litellm-shared",
    efforts: [],
  };
  const catalogs = new MachineCatalogs(localStorage);
  catalogs.observe("tower", {
    models: [shared, local],
    roles: [],
    configured: true,
  });
  const { root, store } = phone(undefined, {
    unlisted: true,
    clock: new ManualClock(),
    catalogs,
  });
  /** A Collab room listed by its model's id, which both serve, and its
   *  catalog id; its host-agent has not heard the name. */
  const served = (id: string, modelId: string): SessionMeta => {
    const { controls: _, ...meta } = session(id);
    return { ...meta, model: "qwen3.8:27b", modelId };
  };
  store.setMachineList(["tower"]);
  store.applyFrame("tower", { t: "replayStart" });
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [
      // No footer can come: the listing is all there is.
      { ...served("s1", local.id), reachable: false },
      served("s2", shared.id),
    ],
  });
  // A footer that gives the catalog id but no name.
  store.applyFrame("tower", {
    t: "state",
    sessionId: "s2",
    model: "qwen3.8:27b",
    modelId: shared.id,
    thinkingLevel: "high",
    streaming: false,
    title: "Session s2",
  });
  store.applyFrame("tower", { t: "replayEnd" });
  store.select("s1");
  expect(modelChip(root)).toEqual({
    text: "Qwen3.8 27B (local)",
    title: "Qwen3.8 27B (local) · litellm-local",
    skeleton: false,
  });
  store.select("s2");
  expect(modelChip(root)).toEqual({
    text: "Qwen3.8 27B (shared) · high",
    title: "Qwen3.8 27B (shared) · high · litellm-shared",
    skeleton: false,
  });
});

test("the model chip of a session listed live whose bridge never sends a catalog stops waiting once its host-agent says the session has none", async () => {
  const clock = new ManualClock();
  const catalogs = new MachineCatalogs(localStorage);
  catalogs.observe("tower", {
    models: [
      {
        id: "litellm-local/qwen38-27b-w8a16",
        name: "Qwen3.8 27B",
        provider: "litellm-local",
        efforts: [],
      },
    ],
    roles: [],
    configured: true,
  });
  const { root, store } = phone(undefined, { unlisted: true, clock, catalogs });
  // The host-agent, its timers run by the test.
  const timers = new Set<() => void>();
  const scheduler: Scheduler = {
    setTimer: (fn) => {
      timers.add(fn);
      return () => timers.delete(fn);
    },
    setInterval: () => () => {},
  };
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-chip-${Math.random().toString(36).slice(2)}`
      : join(
          tmpdir(),
          `omp-remote-chip-${Math.random().toString(36).slice(2)}.sock`,
        );
  const agent = new AgentService({ token: "tok", ipcPath: path, scheduler });
  await agent.start();
  const bridge = await connectIpc(path, "tok");
  try {
    store.setMachineList(["tower"]);
    for (const frame of agent.replay()) store.applyFrame("tower", frame);
    const listed = Promise.withResolvers<void>();
    const footer = Promise.withResolvers<void>();
    agent.subscribe((frame) => {
      store.applyFrame("tower", frame);
      if (frame.t === "sessions" && frame.sessions.length > 0) listed.resolve();
      if (frame.t === "state") footer.resolve();
    });
    // A session starts whose bridge predates catalogs: listed live, with
    // the controls its bridge handles, then its footer as every bridge
    // sends it.
    const { controls: _, ...started } = session("old");
    bridge.send({
      t: "hello",
      token: "tok",
      session: { ...started, model: "qwen38-27b-w8a16" },
    });
    bridge.send({
      t: "state",
      sessionId: "old",
      model: "qwen38-27b-w8a16",
      thinkingLevel: "medium",
      streaming: false,
      title: "Session old",
    });
    await listed.promise;
    await footer.promise;
    store.select("old");
    expect(modelChip(root).text).toBe("");
    clock.advance(300);
    expect(modelChip(root).skeleton).toBe(true);

    // Its catalog does not come in the host-agent's grace: it has none.
    for (const fire of [...timers]) fire();
    clock.advance(400);
    expect(modelChip(root)).toEqual({
      text: "Qwen3.8 27B · medium",
      title: "Qwen3.8 27B · medium · litellm-local",
      skeleton: false,
    });
  } finally {
    bridge.close();
    await agent.stop();
  }
});

test("on a phone a held update is offered only by the rail's Update now, first in the footer before New session, on the list and no toast or notice says Update ready", () => {
  let reloads = 0;
  const update = new UpdateReload({
    storage: sessionStorage,
    history: localStorage,
    reload: () => {
      reloads += 1;
    },
  });
  messages = mountMessages();
  const { root, history, pane } = phone(update);
  const list = pane("list");
  const detail = pane("detail");
  const footer = (): string[] =>
    [...list.querySelectorAll(".rail-footer button")].map(
      (node) => node.textContent?.trim() ?? "",
    );
  // Nothing waits yet.
  expect(footer()).toEqual(["New session", "Usage", "Settings"]);

  for (const action of ["defer", "prompt"] as const) {
    update.apply(action);
    flushSync();
    expect(footer().slice(0, 2)).toEqual(["Update now", "New session"]);
    expect(document.body.textContent).not.toContain("Update ready");

    // Into a session and back: the same, on every showing of the list.
    const row = sessionList(root).querySelector<HTMLButtonElement>(
      '[data-session-id="s4"]',
    );
    if (!row) throw new Error("row s4 not rendered");
    row.click();
    flushSync();
    buttonNamed(detail, "Sessions").click();
    history.flush();
    flushSync();
    expect(footer().slice(0, 2)).toEqual(["Update now", "New session"]);
    expect(document.body.textContent).not.toContain("Update ready");
  }
  expect(reloads).toBe(0);

  // The rail's button reloads into the new build, which the next load announces.
  buttonNamed(list, "Update now").click();
  expect(reloads).toBe(1);
  expect(sessionStorage.getItem(UPDATE_RELOADED_KEY)).toBe("1");
});

// ---- Motion: opening and leaving a session, and the first load's tier ----

/**
 * Answers the ListDetail's `min-width: 900px` as a window that wide would:
 * the panes sit side by side. Installed before `stubMotion`, which wraps it,
 * and restored after. Returns the restore.
 */
function wide(): () => void {
  const real = window.matchMedia;
  window.matchMedia = (query: string): MediaQueryList => {
    const list = real.call(window, query);
    if (query.includes("min-width: 900px"))
      Object.defineProperty(list, "matches", { value: true });
    return list;
  };
  return () => {
    window.matchMedia = real;
  };
}

/** Opens session `id` from its row, and waits for its view to show. */
async function openRow(root: HTMLElement, id: string): Promise<void> {
  const row = sessionList(root).querySelector<HTMLButtonElement>(
    `[data-session-id="${id}"]`,
  );
  if (!row) throw new Error(`row ${id} not rendered`);
  row.click();
  flushSync();
  await tick();
}

/** Session `id`'s view in the workspace's content. */
function viewOf(root: HTMLElement, id: string): HTMLElement {
  const view = [
    ...workspaceContent(root).querySelectorAll<HTMLElement>(".session-view"),
  ].find((node) => node.dataset.sessionId === id);
  if (!view) throw new Error(`no view for ${id}`);
  return view;
}

/** Whether the `index`th move played on `node`, from the first frame `from`. */
function playedOn(
  played: readonly Played[],
  index: number,
  node: Element | null,
  from: Keyframe,
): void {
  expect(played[index]?.node === node).toBe(true);
  expect(played[index]?.keyframes[0]).toEqual(from);
}

test("side by side, opening a session or switching to another fades its view in, and leaving it fades the landing in", async () => {
  const narrow = wide();
  const motion = stubMotion();
  try {
    const { root, history } = phone();
    expect(
      root.querySelector(".hp-list-detail")?.hasAttribute("data-stacked"),
    ).toBe(false);
    expect(motion.played).toHaveLength(0);

    await openRow(root, "s3");
    expect(motion.played).toHaveLength(1);
    playedOn(motion.played, 0, viewOf(root, "s3"), { opacity: 0 });

    await openRow(root, "s5");
    expect(motion.played).toHaveLength(2);
    playedOn(motion.played, 1, viewOf(root, "s5"), { opacity: 0 });

    pressBack(history);
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(3);
    const landing = workspaceContent(root).querySelector(".workspace-start");
    expect(landing).not.toBeNull();
    playedOn(motion.played, 2, landing, { opacity: 0 });
  } finally {
    motion.restore();
    narrow();
  }
});

test("one pane at a time, the detail comes in from the right and the list, on the way back, from the left; the view inside moves no second time", async () => {
  const motion = stubMotion();
  try {
    const { root, history, pane } = phone();
    await openRow(root, "s3");
    expect(motion.played).toHaveLength(1);
    playedOn(motion.played, 0, pane("detail"), {
      opacity: 0,
      transform: "translateX(16px)",
    });

    buttonNamed(pane("detail"), "Sessions").click();
    history.flush();
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(2);
    playedOn(motion.played, 1, pane("list"), {
      opacity: 0,
      transform: "translateX(-16px)",
    });
  } finally {
    motion.restore();
  }
});

test("Alt+Down opens the next session at once: a step repeats with each press, so it never moves", async () => {
  const motion = stubMotion();
  try {
    const { root, store } = phone();
    await openRow(root, "s3");
    expect(motion.played).toHaveLength(1);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        altKey: true,
        bubbles: true,
      }),
    );
    flushSync();
    await tick();
    const next = store.selectedSession()?.id;
    if (next === undefined || next === "s3")
      throw new Error("Alt+Down opened no other session");
    expect(viewOf(root, next).hidden).toBe(false);
    expect(motion.played).toHaveLength(1);

    // Only the step cuts: the next switch inside the open detail fades.
    await openRow(root, "s3");
    expect(motion.played).toHaveLength(2);
    playedOn(motion.played, 1, viewOf(root, "s3"), { opacity: 0 });
  } finally {
    motion.restore();
  }
});

test("a step taken while a start shows does not cut the session the start then opens", async () => {
  const motion = stubMotion();
  try {
    const { store } = phone();
    store.beginSpawn({ machineId: "tower", cwd: "/work/app", spawnId: "new" });
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(1);

    // Alt+Down selects a row, but the start keeps the pane: nothing changes on screen.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        altKey: true,
        bubbles: true,
      }),
    );
    flushSync();
    await tick();
    const stepped = store.selectedSession()?.id;
    if (stepped === undefined) throw new Error("Alt+Down selected no session");
    expect(motion.played).toHaveLength(1);

    // The start resolves into another session: it comes in as an open does.
    const opened = stepped === "s4" ? "s5" : "s4";
    store.clearSpawn();
    store.select(opened);
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(2);
  } finally {
    motion.restore();
  }
});

test("a load with a session already open draws it at once", async () => {
  const motion = stubMotion();
  try {
    const { root } = phone(undefined, { open: "s3" });
    await tick();
    expect(viewOf(root, "s3").hidden).toBe(false);
    expect(motion.played).toHaveLength(0);
  } finally {
    motion.restore();
  }
});

test("one pane at a time, a new session's start comes in from the right, holds still while it waits, and its session fades in over it", async () => {
  const motion = stubMotion();
  try {
    const { root, pane, store } = phone();
    store.beginSpawn({ machineId: "tower", cwd: "/work/app", spawnId: "new" });
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(1);
    playedOn(motion.played, 0, pane("detail"), {
      opacity: 0,
      transform: "translateX(16px)",
    });

    store.failSpawn();
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(1);

    // The start resolves into its session.
    store.clearSpawn();
    store.select("s4");
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(2);
    playedOn(motion.played, 1, viewOf(root, "s4"), { opacity: 0 });
  } finally {
    motion.restore();
  }
});

test("the workspace's first load in a tab brings the rail's rows in one after another; a later load in the tab draws them at once", () => {
  const first = phone();
  expect(workspaceRail(first.root).querySelector(".hp-enter")).not.toBeNull();
  // Signing out and in again: the same tab, so no first load.
  first.props.workspace = undefined;
  flushSync();
  const later = phone();
  expect(
    sessionList(later.root).querySelector("[data-session-id]"),
  ).not.toBeNull();
  expect(workspaceRail(later.root).querySelector(".hp-enter")).toBeNull();
});

test("a press or a key before the rail lists its machines ends the first load's motion: the rows then draw at once", () => {
  const presses: (() => Event)[] = [
    () => new PointerEvent("pointerdown", { bubbles: true }),
    () => new KeyboardEvent("keydown", { key: "Shift", bubbles: true }),
  ];
  // Untouched, rows listed after the first draw still come in one by one.
  for (const press of [undefined, ...presses]) {
    sessionStorage.clear();
    const { root, store, props } = phone(undefined, { unlisted: true });
    if (press) document.body.dispatchEvent(press());
    listSessions(store);
    flushSync();
    expect(sessionList(root).querySelector("[data-session-id]")).not.toBeNull();
    expect(workspaceRail(root).querySelector(".hp-enter") !== null).toBe(
      press === undefined,
    );
    props.workspace = undefined;
    flushSync();
  }
});

test("once the rail's rows are in, a dialog opened on the first load shows without its motion", async () => {
  const { root } = phone();
  const rail = workspaceRail(root);
  expect(rail.querySelector(".hp-enter")).not.toBeNull();
  // happy-dom runs no CSS animation: the rows' entrance ends a few
  // microtasks in, and the rail says so.
  for (let i = 0; i < 10 && rail.querySelector(".hp-enter"); i += 1)
    await tick();
  expect(rail.querySelector(".hp-enter")).toBeNull();

  // A click with no pointerdown (as a screen reader's): only the rail's
  // signal has ended the first load's tier.
  buttonNamed(rail, "Settings").click();
  flushSync();
  await tick();
  flushSync();
  const settings = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!settings) throw new Error("Settings did not open");
  const about = openSettingsPage(settings, "About");
  expect(about.querySelector("dl")).not.toBeNull();
  expect(about.querySelector("dl .hp-enter")).toBeNull();
});
