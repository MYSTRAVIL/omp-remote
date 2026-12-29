import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  InteractionFrame,
  SessionMeta,
  SessionsFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync } from "svelte";
import {
  OPEN_SESSION_KEY,
  OpenSessionMemory,
  decideRestore,
} from "../src/core/open-session";
import { sessionOrb, sessionPulseFor } from "../src/core/session-activity";
import { SessionListCache } from "../src/core/session-list-cache";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import {
  buttonNamed,
  mountWorkspace,
  sessionList,
  unmountApps,
  workspaceContent,
  workspaceRail,
} from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => {
  GlobalRegistrator.register();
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
  document.body.replaceChildren();
});

function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    cwd: "/work/app",
    project: "app",
    model: "host/model",
    title: `Session ${id}`,
    pid: 1,
    startedAt: 1,
    ...over,
  };
}
const sessions = (...ids: string[]): SessionsFrame => ({
  t: "sessions",
  sessions: ids.map((id) => meta(id)),
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

/** The app signed in on `store`, as main.ts mounts it. */
function mount(store: AppStore) {
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss() {} }),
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
    machineLastSeen: () => undefined,
  };
  return mountWorkspace(store, handlers, {
    sessionPulse: (id) =>
      sessionPulseFor(
        store.transcriptFor(id),
        store.needsAttention(id),
        store.pendingInteractions(id).length > 0,
      ),
    orbState: (id) =>
      sessionOrb(store.transcriptFor(id), store.pendingInteractions(id)),
  });
}

const STREAMING: UplinkFrame = {
  t: "state",
  sessionId: "s1",
  model: "m",
  streaming: true,
  title: "T",
};
const APPROVAL: InteractionFrame = {
  t: "interaction",
  sessionId: "s1",
  id: "i1",
  payload: { kind: "approval", tool: "bash", choices: ["allow", "deny"] },
};

/** What a drawn orb says to a screen reader; "" when the row says it, and
 *  undefined for none drawn. */
function orbSays(scope: ParentNode, orb: string): string | undefined {
  const canvas = scope.querySelector<HTMLElement>(orb);
  if (!canvas || canvas.style.display === "none") return undefined;
  if (canvas.getAttribute("aria-hidden") === "true") return "";
  return canvas.getAttribute("aria-label") ?? undefined;
}

test("a session waiting on an approval pulses in the list while it is still streaming", () => {
  const store = new AppStore();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions("s1"));
  store.applyFrame("tower", STREAMING);

  // Streaming alone: the orb carries it, no pulse.
  const { root } = mount(store);
  expect(orbSays(root, ".session-row-orb")).toBe("Thinking…");
  expect(
    root.querySelector<HTMLElement>('.session[data-session-id="s1"]')?.dataset
      .pulse,
  ).toBeUndefined();

  // The run blocks on an approval: the row pulses amber although it streams.
  store.applyFrame("tower", APPROVAL);
  expect(store.transcriptFor("s1")?.footer?.streaming).toBe(true);
  flushSync();
  expect(
    root.querySelector<HTMLElement>('.session[data-session-id="s1"]')?.dataset
      .pulse,
  ).toBe("question");
  // The row's words say it, so the orb is not read out as well.
  expect(orbSays(root, ".session-row-orb")).toBe("");
});

test("the orb behind a conversation shows the work, and leaves a request to its card", () => {
  const open = (...frames: UplinkFrame[]): HTMLElement => {
    const store = new AppStore();
    store.setMachineList(["tower"]);
    store.applyFrame("tower", sessions("s1"));
    for (const frame of frames) store.applyFrame("tower", frame);
    store.select("s1");
    return mount(store).root;
  };
  const orb = ".session-wallpaper-orb";
  expect(orbSays(open(STREAMING), orb)).toBe("Thinking…");
  expect(orbSays(open(STREAMING, APPROVAL), orb)).toBeUndefined();
  expect(
    orbSays(open({ ...STREAMING, deskWait: "sign in" }), orb),
  ).toBeUndefined();
});

/** A visit that saw machine "tower" with one session, kept in the device cache. */
function cachedVisit() {
  const storage = memoryStorage();
  new SessionListCache(storage).save([
    { machineId: "tower", sessions: [meta("s1")] },
  ]);
  return () => {
    const store = new AppStore(
      Date.now,
      undefined,
      new SessionListCache(storage),
    );
    store.restoreCachedList();
    return store;
  };
}

test("a paired machine the relay does not list stays in the tree as offline, and the app never asks to pair it", () => {
  const store = new AppStore();
  store.setPairedMachines(["tower"]);
  store.setMachineList([]);

  const [tower] = store.tree();
  expect(tower?.machineId).toBe("tower");
  expect(tower?.offline).toBe(true);

  const { root } = mount(store);
  const rail = sessionList(root).textContent ?? "";
  expect(rail).toContain("tower");
  expect(rail).toContain("Offline");
  expect(rail).not.toContain("Your machines belong here.");
  expect(rail).not.toContain("Pair a machine");
  // The landing says so too, and New session is offered, not disabled.
  const landing = workspaceContent(root);
  expect(landing.querySelector("h1")?.textContent).toBe("tower is offline.");
  expect(landing.textContent).not.toContain("Pair a machine");
  expect(buttonNamed(workspaceRail(root), "New session").disabled).toBe(false);
});

test("a machine just paired reads as connecting, not offline, until it reports in or the wait is given up", () => {
  const store = new AppStore();
  store.setConnecting("tower", true);
  store.setPairedMachines(["tower"]);
  store.setMachineList([]);
  const { root } = mount(store);
  const rail = () => sessionList(root);
  const offline = () =>
    rail().querySelector<HTMLElement>(".machine-offline")?.hidden === false;
  expect(rail().querySelector(".machine-updating")?.textContent).toBe(
    "Connecting…",
  );
  expect(offline()).toBe(false);
  expect(rail().textContent).not.toContain("It reconnects on its own");
  expect(workspaceContent(root).textContent).not.toContain("offline");

  // It never came: the plain truth again.
  store.setConnecting("tower", false);
  flushSync();
  expect(offline()).toBe(true);

  // One that reports in and drops later is offline, not connecting.
  store.setConnecting("tower", true);
  store.setMachineList(["tower"]);
  store.setMachineList([]);
  flushSync();
  expect(offline()).toBe(true);
});

test("nothing paired still asks to pair, once the relay has answered", () => {
  const store = new AppStore();
  store.setPairedMachines([]);
  store.setMachineList([]);
  expect(store.tree()).toEqual([]);

  const { root } = mount(store);
  expect(sessionList(root).textContent).toContain("Your machines belong here.");
  expect(buttonNamed(workspaceRail(root), "New session").disabled).toBe(true);
});

test("a paired machine's cached rows go when the first machine list leaves it out: it shows offline with no sessions", () => {
  const load = cachedVisit();
  const store = load();
  store.setPairedMachines(["tower"]);
  expect(store.connecting()).toBe(true);
  // Until the relay answers, the cached rows still show: it may come online.
  expect(
    store.tree()[0]?.projects.flatMap((p) => p.sessions.map((s) => s.id)),
  ).toEqual(["s1"]);
  store.setMachineList([]);

  const [tower] = store.tree();
  expect(tower?.machineId).toBe("tower");
  expect(tower?.offline).toBe(true);
  expect(tower?.stale).toBeUndefined();
  expect(tower?.projects).toEqual([]);

  const { root } = mount(store);
  expect(root.querySelector('.session[data-session-id="s1"]')).toBeNull();
  expect(root.querySelector(".machine-offline")?.textContent).toContain(
    "Offline",
  );

  // A machine this browser no longer pairs with is dropped outright.
  const unpaired = load();
  unpaired.setMachineList([]);
  expect(unpaired.tree()).toEqual([]);
});

test("a paired machine seen online this load keeps its rows, offline, when it drops", () => {
  const store = cachedVisit()();
  store.setPairedMachines(["tower"]);
  store.setMachineList(["tower"]);
  store.setMachineList([]);

  const [tower] = store.tree();
  expect(tower?.offline).toBe(true);
  expect(tower?.projects.flatMap((p) => p.sessions.map((s) => s.id))).toEqual([
    "s1",
  ]);
});

test("a paired machine that comes online replaces its placeholder and waits for its snapshot", () => {
  const store = new AppStore();
  store.setPairedMachines(["tower"]);
  store.setMachineList([]);
  expect(store.tree()[0]?.offline).toBe(true);

  store.setMachineList(["tower"]);
  expect(store.tree()[0]?.offline).toBeUndefined();
  expect(store.tree()[0]?.syncing).toBe(true);
  store.applyFrame("tower", sessions("s1"));
  expect(store.tree()[0]?.syncing).toBeUndefined();

  // Forgetting it removes the pairing too: it does not come back offline.
  store.forgetMachine("tower");
  store.setMachineList([]);
  expect(store.tree()).toEqual([]);
});

test("the session open at a reload reopens once its machine lists it, and not when it is gone", () => {
  const storage = memoryStorage();
  const opened: string[] = [];
  const memory = (store: AppStore) =>
    new OpenSessionMemory({
      storage,
      tree: () => store.tree(),
      connecting: () => store.connecting(),
      open: (id) => opened.push(id),
    });

  // The first load: the user opens s2.
  memory(new AppStore()).remember({ machineId: "tower", sessionId: "s2" });
  expect(storage.getItem(OPEN_SESSION_KEY)).not.toBeNull();

  // The reload: nothing is listed yet, so it waits; the snapshot opens it.
  const store = new AppStore();
  const reloaded = memory(store);
  expect(reloaded.settle(false)).toBe(true);
  store.setMachineList(["tower"]);
  expect(reloaded.settle(false)).toBe(true);
  store.applyFrame("tower", sessions("s1", "s2"));
  expect(reloaded.settle(false)).toBe(false);
  expect(opened).toEqual(["s2"]);

  // Backing out to the list forgets it: the next reload starts there.
  reloaded.remember(undefined);
  const next = memory(new AppStore());
  expect(next.settle(false)).toBe(false);
  expect(opened).toEqual(["s2"]);

  // A session that ended meanwhile is dropped, silently.
  memory(new AppStore()).remember({ machineId: "tower", sessionId: "gone" });
  const later = new AppStore();
  later.setMachineList(["tower"]);
  later.applyFrame("tower", sessions("s1"));
  expect(memory(later).settle(false)).toBe(false);
  expect(opened).toEqual(["s2"]);
  expect(storage.getItem(OPEN_SESSION_KEY)).toBeNull();
});

test("a reload reopens from the device's cached rows before the relay answers, and yields to a session already open", () => {
  const load = cachedVisit();
  const store = load();
  store.setPairedMachines(["tower"]);
  const target = { machineId: "tower", sessionId: "s1" };

  // Cached rows list it at once: the same rows a tap in the list opens.
  expect(decideRestore(target, store.tree(), store.connecting())).toBe("open");
  // The first list leaves its machine out: the cached rows are gone, so there
  // is nothing to reopen.
  store.setMachineList([]);
  expect(decideRestore(target, store.tree(), store.connecting())).toBe("drop");

  // A machine that dropped after being seen online keeps its rows, so a
  // restore still finds the session.
  const seen = cachedVisit()();
  seen.setPairedMachines(["tower"]);
  seen.setMachineList(["tower"]);
  seen.setMachineList([]);
  expect(decideRestore(target, seen.tree(), seen.connecting())).toBe("open");

  // Another session is open already (a tapped notification's): left alone.
  const storage = memoryStorage();
  storage.setItem(OPEN_SESSION_KEY, JSON.stringify(target));
  const opened: string[] = [];
  const memory = new OpenSessionMemory({
    storage,
    tree: () => store.tree(),
    connecting: () => store.connecting(),
    open: (id) => opened.push(id),
  });
  expect(memory.settle(true)).toBe(false);
  expect(opened).toEqual([]);
});
