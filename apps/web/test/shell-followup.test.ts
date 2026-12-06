import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta, SessionsFrame } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { NotificationTaps } from "../src/core/notification-tap";
import {
  RECENT_ENDED_KEY,
  RECENT_ENDED_MAX,
  RECENT_ENDED_MS,
  RecentlyEnded,
} from "../src/core/recent-ended";
import { sessionPulseFor } from "../src/core/session-activity";
import { SessionListCache } from "../src/core/session-list-cache";
import { assembleTree, filterTree } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { TAP_ENDED_NOTICE, TapNotices } from "../src/ui/notices/tap-notices";
import { FILTER_MIN_SESSIONS } from "../src/ui/shell/tree-view";
import { mountMessages } from "./app-messages";
import { unregisterDom } from "./fixtures/dom";
import { mountWorkspace, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
beforeEach(() => localStorage.clear());
afterEach(() => {
  unmountApps();
  for (const page of pages) page.end();
  pages.length = 0;
  document.body.replaceChildren();
});

/** The toast and notice docks mounted by the test, for `end`. */
const pages: { end(): void }[] = [];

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
const sessions = (...list: SessionMeta[]): SessionsFrame => ({
  t: "sessions",
  sessions: list,
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

/** A device's storage and a clock the test moves, with a store that keeps recently ended sessions on them. */
function device(startAt = 1_000_000) {
  const storage = memoryStorage();
  const clock = { now: startAt };
  const load = () => {
    const recent = new RecentlyEnded(storage, () => clock.now);
    const store = new AppStore(
      () => clock.now,
      undefined,
      new SessionListCache(storage),
      undefined,
      undefined,
      undefined,
      recent,
    );
    store.restoreCachedList();
    return { store, recent };
  };
  return { storage, clock, load };
}

function handlers(onSelect: (id: string) => void = () => {}): ControlHandlers {
  return {
    onSelect,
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
}

/** The app signed in on `store`, as main.ts mounts it. */
function mount(store: AppStore, onSelect?: (id: string) => void) {
  return mountWorkspace(store, handlers(onSelect), {
    sessionPulse: (id) =>
      sessionPulseFor(
        store.transcriptFor(id),
        store.needsAttention(id),
        store.pendingInteractions(id).length > 0,
      ),
  });
}

const text = (root: ParentNode, selector: string): string =>
  root.querySelector(selector)?.textContent ?? "";

// ---- 1. Recently ended ----

test("a session that says bye is listed as recently ended, opens its ended view, and leaves the list once it runs again", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1")));
  store.applyFrame("tower", { t: "bye", sessionId: "s1" });
  // The host drops it from its snapshot at once.
  store.applyFrame("tower", sessions());

  expect(
    store.recentlyEnded().map((item) => [item.machineId, item.session.id]),
  ).toEqual([["tower", "s1"]]);
  const [tower] = store.tree();
  expect(tower?.projects).toEqual([]);
  expect(tower?.ended?.map((node) => node.session.title)).toEqual([
    "Session s1",
  ]);

  // It opens as an ended session, with Continue's machine and directory.
  store.select("s1");
  expect(store.selectedSession()?.id).toBe("s1");
  expect(store.transcriptFor("s1")?.ended).toBe(true);
  expect(store.endedSession("s1")?.machineId).toBe("tower");
  expect(store.endedSession("s1")?.meta.cwd).toBe("/work/app");

  // Continued: the same id in a new process is live again and not "ended".
  store.applyFrame("tower", sessions(meta("s1", { pid: 2 })));
  expect(store.recentlyEnded()).toEqual([]);
  expect(store.tree()[0]?.ended).toBeUndefined();
  expect(store.transcriptFor("s1")?.ended).toBe(false);
});

test("a session that ended while the page was closed is found again after the reload", () => {
  const { storage, load } = device();
  // First visit: the device saw s1 and s2 running.
  const first = load().store;
  first.setMachineList(["tower"]);
  first.applyFrame("tower", sessions(meta("s1"), meta("s2")));

  // The reload paints the cached rows; the live snapshot lacks s1.
  const second = load().store;
  second.setPairedMachines(["tower"]);
  second.setMachineList(["tower"]);
  second.applyFrame("tower", sessions(meta("s2")));
  expect(second.recentlyEnded().map((item) => item.session.id)).toEqual(["s1"]);
  expect(storage.items.has(RECENT_ENDED_KEY)).toBe(true);

  // And once more: even with no list for the machine yet, it opens ended.
  const third = load().store;
  expect(third.recentlyEnded().map((item) => item.session.id)).toEqual(["s1"]);
  third.select("s1");
  expect(third.selectedSession()?.title).toBe("Session s1");
  expect(third.transcriptFor("s1")?.ended).toBe(true);
  expect(third.endedSession("s1")?.machineId).toBe("tower");
});

test("a session omp moved to a new id is not listed as ended, and a title given on the way is kept", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1"), meta("s2")));
  store.applyFrame(
    "tower",
    sessions(meta("s1b", { movedFrom: "s1" }), meta("s2")),
  );
  expect(store.recentlyEnded()).toEqual([]);

  store.applyFrame("tower", {
    t: "state",
    sessionId: "s2",
    model: "m",
    streaming: false,
    title: "Fresh title",
  });
  store.applyFrame("tower", { t: "bye", sessionId: "s2" });
  store.applyFrame("tower", sessions(meta("s1b", { movedFrom: "s1" })));
  expect(store.recentlyEnded()[0]?.session.title).toBe("Fresh title");
});

/** A finished transcript row of `sessionId`, as the host sends it. */
const row = (sessionId: string, msgId: string, role: string, text: string) => ({
  t: "msg" as const,
  sessionId,
  phase: "end" as const,
  msgId,
  role,
  text,
  at: 1,
});

/** The open session's rows as `role:text`, in order. */
function shownRows(store: AppStore): string[] {
  const id = store.selectedSession()?.id;
  return (id === undefined ? [] : (store.transcriptFor(id)?.entries ?? [])).map(
    (entry) =>
      entry.kind === "message" ? `${entry.role}:${entry.text}` : entry.kind,
  );
}

/** Follow the open session where omp moved it, as main.ts does. */
function follow(store: AppStore): void {
  store.subscribe(() => {
    const id = store.getState().selectedSessionId;
    const moved = id && store.movedTo(id);
    if (moved) store.select(moved);
  });
}

/** omp 19.2+ desk rewind to before turn B, as the host-agent relays it in each
 *  order it can: Collab ends the old room (its `bye`) and lists the new one
 *  while the old one is still listed; a feed bridge lists the new id before
 *  its old one says goodbye (which reaches no phone); a missed listing drops
 *  the old id before the new one shows. */
const REWIND_ORDERS: Record<
  string,
  (
    old: SessionMeta,
    moved: SessionMeta,
  ) => (SessionsFrame | { t: "bye"; sessionId: string })[]
> = {
  collab: (old, moved) => [
    { t: "bye", sessionId: old.id },
    sessions(old, moved),
    sessions(moved),
  ],
  feed: (old, moved) => [sessions(old, moved), sessions(moved)],
  "old id gone first": (_old, moved) => [sessions(), sessions(moved)],
};

test.each(Object.keys(REWIND_ORDERS))(
  "a desk rewind moves the open view to the new id with only the turns it kept, and lists no ended session (%s)",
  (order) => {
    const { load } = device();
    const { store } = load();
    follow(store);
    store.setMachineList(["tower"]);
    const old = meta("x");
    store.applyFrame("tower", sessions(old));
    store.select("x");
    for (const turn of ["A", "B", "C"]) {
      store.applyFrame("tower", row("x", `${turn}-user`, "user", turn));
      store.applyFrame(
        "tower",
        row("x", `${turn}-reply`, "assistant", `${turn} done`),
      );
    }
    expect(shownRows(store)).toHaveLength(6);

    const moved = meta("y", { movedFrom: "x" });
    for (const frame of REWIND_ORDERS[order]?.(old, moved) ?? [])
      store.applyFrame("tower", frame);
    // The new session's history (the IPC backfill or the Collab welcome
    // snapshot) holds the turns up to the cut, under omp's entry ids.
    store.applyFrame("tower", row("y", "A-user", "user", "A"));
    store.applyFrame("tower", row("y", "A-reply", "assistant", "A done"));

    expect(store.selectedSession()?.id).toBe("y");
    expect(shownRows(store)).toEqual(["user:A", "assistant:A done"]);
    expect(store.recentlyEnded()).toEqual([]);
    expect(store.tree().flatMap((machine) => machine.ended ?? [])).toEqual([]);
    expect(
      store
        .tree()
        .flatMap((machine) =>
          machine.projects.flatMap((p) => p.sessions.map((s) => s.id)),
        ),
    ).toEqual(["y"]);
  },
);

test("a reload keeps the moves its cached list showed: the old id reopened stays open, and a move made meanwhile is followed", () => {
  const { load } = device();
  const first = load().store;
  first.setMachineList(["tower"]);
  // b was resumed from Past sessions while c, the id it moved to, still runs.
  const resumed = meta("b", { pid: 2 });
  const moved = meta("c", { movedFrom: "b" });
  first.applyFrame("tower", sessions(resumed, moved));

  // The reload reopens b from the cached rows, which carry no `movedFrom`.
  const second = load().store;
  follow(second);
  second.setMachineList(["tower"]);
  second.select("b");
  second.applyFrame("tower", sessions(resumed, moved));
  expect(second.getState().selectedSessionId).toBe("b");

  // b is rewound at the desk while the page reloads: that move is new.
  const third = load().store;
  follow(third);
  third.setMachineList(["tower"]);
  third.select("b");
  third.applyFrame(
    "tower",
    sessions(moved, meta("d", { movedFrom: "b", pid: 2 })),
  );
  expect(third.getState().selectedSessionId).toBe("d");
});

test("after two desk rewinds while the phone was away, the open view moves to the last id only when it runs in the same process", () => {
  /** a is open in process 7; a → b → c at the desk, and the phone hears only c. */
  const away = (pid: number) => {
    const { store } = device().load();
    follow(store);
    store.setMachineList(["tower"]);
    store.applyFrame("tower", sessions(meta("a", { pid: 7 })));
    store.select("a");
    store.applyFrame("tower", sessions(meta("c", { movedFrom: "b", pid })));
    return store;
  };
  const same = away(7);
  expect(same.getState().selectedSessionId).toBe("c");
  expect(same.recentlyEnded()).toEqual([]);
  expect(same.tree().flatMap((machine) => machine.ended ?? [])).toEqual([]);
  // Followed once: opened again, a stays open.
  same.select("a");
  same.applyFrame("tower", sessions(meta("c", { movedFrom: "b", pid: 7 })));
  expect(same.getState().selectedSessionId).toBe("a");

  // Another process's session moved from an id this phone never saw: a ended.
  const other = away(8);
  expect(other.getState().selectedSessionId).toBe("a");
  expect(other.recentlyEnded().map((item) => item.session.id)).toEqual(["a"]);

  // After a reload a's process is unknown (a cached row's pid is 0), and an
  // unknown process is never the same one.
  const { load } = device();
  load().store.applyFrame("tower", sessions(meta("a", { pid: 7 })));
  const reloaded = load().store;
  follow(reloaded);
  reloaded.setMachineList(["tower"]);
  reloaded.select("a");
  reloaded.applyFrame("tower", sessions(meta("c", { movedFrom: "b", pid: 0 })));
  expect(reloaded.getState().selectedSessionId).toBe("a");
});

test.each([
  [
    "b first",
    [meta("b", { movedFrom: "a" }), meta("c", { movedFrom: "b" })],
    "c",
  ],
  [
    "c first",
    [meta("c", { movedFrom: "b" }), meta("b", { movedFrom: "a" })],
    "c",
  ],
  // c resumed b in another omp process, which moved it to a new id.
  [
    "c in another process",
    [meta("b", { movedFrom: "a" }), meta("c", { movedFrom: "b", pid: 2 })],
    "b",
  ],
] as const)(
  "two desk rewinds listed at once move the open view along both, in one process (%s)",
  (_order, both, shown) => {
    const { store } = device().load();
    follow(store);
    store.setMachineList(["tower"]);
    store.applyFrame("tower", sessions(meta("a")));
    store.select("a");
    store.applyFrame("tower", sessions(...both));
    expect(store.getState().selectedSessionId).toBe(shown);
    expect(store.recentlyEnded()).toEqual([]);
  },
);

test("two desk rewinds within one Collab poll move the open view past the old room still listed", () => {
  const { store } = device().load();
  follow(store);
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("x")));
  store.select("x");
  // x → y → z: x's room says goodbye, then discovery lists z beside x's old
  // registration, in the same process. y was never listed.
  store.applyFrame("tower", { t: "bye", sessionId: "x" });
  store.applyFrame("tower", sessions(meta("x"), meta("z", { movedFrom: "y" })));
  store.applyFrame("tower", sessions(meta("z", { movedFrom: "y" })));
  expect(store.getState().selectedSessionId).toBe("z");
  expect(store.recentlyEnded()).toEqual([]);
  expect(store.tree().flatMap((machine) => machine.ended ?? [])).toEqual([]);

  // x listed in a process of its own was resumed there: it stays open.
  const resumed = device().load().store;
  follow(resumed);
  resumed.setMachineList(["tower"]);
  resumed.applyFrame("tower", sessions(meta("x")));
  resumed.select("x");
  resumed.applyFrame(
    "tower",
    sessions(meta("x", { pid: 2 }), meta("z", { movedFrom: "y" })),
  );
  expect(resumed.getState().selectedSessionId).toBe("x");
});

test("recently ended keeps the newest ten for a day, and forgets a machine, sign-out and a session that is not remembered", () => {
  const { storage, clock, load } = device();
  const { store, recent } = load();
  store.setMachineList(["tower"]);
  const ids = Array.from({ length: RECENT_ENDED_MAX + 2 }, (_, i) => `s${i}`);
  store.applyFrame("tower", sessions(...ids.map((id) => meta(id))));
  for (const id of ids) {
    clock.now += 1000;
    store.applyFrame("tower", { t: "bye", sessionId: id });
    // Each goodbye removes it from the snapshot, as the host does.
    store.applyFrame(
      "tower",
      sessions(...ids.slice(ids.indexOf(id) + 1).map((other) => meta(other))),
    );
  }
  expect(recent.list().map((item) => item.id)).toEqual(ids.slice(2).reverse());

  // A day later none is offered, and the stored copy goes too.
  clock.now += RECENT_ENDED_MS;
  expect(recent.list()).toEqual([]);
  expect(JSON.parse(storage.items.get(RECENT_ENDED_KEY) ?? "null")).toEqual([]);

  recent.record("tower", meta("a"));
  recent.record("other", meta("b"));
  recent.forgetMachine("tower");
  expect(recent.list().map((item) => item.id)).toEqual(["b"]);

  // Not remembered (Keep me signed in off): in memory only, nothing stored.
  recent.persist(false);
  expect(storage.items.has(RECENT_ENDED_KEY)).toBe(false);
  recent.record("other", meta("c"));
  expect(storage.items.has(RECENT_ENDED_KEY)).toBe(false);
  expect(recent.list().map((item) => item.id)).toEqual(["c", "b"]);

  recent.persist(true);
  expect(storage.items.has(RECENT_ENDED_KEY)).toBe(true);
  recent.clear();
  expect(storage.items.has(RECENT_ENDED_KEY)).toBe(false);
  expect(recent.list()).toEqual([]);
});

test("damaged or expired stored records are dropped one by one", () => {
  const storage = memoryStorage();
  const now = 5_000_000;
  const good = {
    machineId: "tower",
    id: "ok",
    title: "T",
    project: "app",
    cwd: "/work/app",
    model: "m",
    startedAt: 1,
    endedAt: now - 1000,
  };
  storage.setItem(
    RECENT_ENDED_KEY,
    JSON.stringify([
      good,
      { id: "no-machine" },
      { ...good, id: "old", endedAt: now - RECENT_ENDED_MS - 1 },
    ]),
  );
  expect(
    new RecentlyEnded(storage, () => now).list().map((item) => item.id),
  ).toEqual(["ok"]);
  storage.setItem(RECENT_ENDED_KEY, "not json");
  expect(new RecentlyEnded(storage, () => now).list()).toEqual([]);
});

test("the rail folds Recently ended under its machine, opens it on a tap, and a row opens the session", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1"), meta("s2")));
  store.applyFrame("tower", { t: "bye", sessionId: "s1" });
  store.applyFrame("tower", sessions(meta("s2")));

  const opened: string[] = [];
  const { root } = mount(store, (id) => opened.push(id));
  const toggle = [
    ...root.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
  ].find((button) => button.textContent?.includes("Recently ended"));
  expect(toggle?.textContent).toContain("Recently ended");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  const list = document.getElementById(
    toggle?.getAttribute("aria-controls") ?? "",
  );
  expect(list?.hidden).toBe(true);
  // The live session stays where it was.
  expect(
    root.querySelector('.project-group:not(.is-ended) [data-session-id="s2"]'),
  ).not.toBeNull();

  toggle?.click();
  flushSync();
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(list?.hidden).toBe(false);
  expect(list?.querySelector('[data-session-id="s1"]')).not.toBeNull();
  const row = root.querySelector<HTMLButtonElement>(
    '.is-ended [data-session-id="s1"]',
  );
  expect(row?.querySelector(".session-row-title")?.textContent).toBe(
    "Session s1",
  );
  expect(row?.querySelector(".session-status-label")?.textContent).toBe(
    "Ended",
  );
  expect(row?.querySelector(".session-row-model")?.textContent).toContain(
    "ended",
  );
  row?.click();
  expect(opened).toEqual(["s1"]);
});

test("a machine with only ended sessions still shows its Recently ended group", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1")));
  store.applyFrame("tower", { t: "bye", sessionId: "s1" });
  store.applyFrame("tower", sessions());
  const { root } = mount(store);
  expect(text(root, ".machine")).toBe("tower");
  expect(root.querySelector(".ended-toggle")).not.toBeNull();
});

/**
 * Notification taps wired to `store` as main.ts wires them: what a tap cannot
 * open is said in the notice dock, and Open opens as a row does.
 */
function tapsFor(store: AppStore): NotificationTaps {
  const items = new Map<string, string>();
  const notices = new TapNotices({
    recentlyEnded: () => store.recentlyEnded(),
    machineLabel: (machineId) =>
      store.tree().find((node) => node.machineId === machineId)?.label,
    open: (id) => store.select(id),
  });
  pages.push(mountMessages());
  return new NotificationTaps({
    storage: {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => {
        items.set(key, value);
      },
      removeItem: (key) => {
        items.delete(key);
      },
    },
    pairedMachineIds: () => ["tower"],
    ready: () => true,
    tree: () => store.tree(),
    connecting: () => store.connecting(),
    hidden: () => false,
    probe: () => {},
    openSession: () => undefined,
    open: (id) => store.select(id),
    back: () => store.select(undefined),
    ended: (target) => notices.ended(target),
    offline: (machineId) => notices.offline(machineId),
    notPaired: () => notices.notPaired(),
    log: () => {},
  });
}

/** The dock's notice as drawn now, or null. */
function dockNotice(): HTMLElement | null {
  flushSync();
  return document.querySelector<HTMLElement>('.notice-dock [role="status"]');
}

/** A button in the dock's notice, by its accessible name. */
function noticeButton(name: string): HTMLButtonElement | undefined {
  return [
    ...(dockNotice()?.querySelectorAll<HTMLButtonElement>("button") ?? []),
  ].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
}

test("a tap on an ended session's notification says so in a notice whose Open shows its ended view", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1")));
  store.applyFrame("tower", { t: "bye", sessionId: "s1" });
  store.applyFrame("tower", sessions());

  tapsFor(store).tapped({ machineId: "tower", sessionId: "s1" });
  expect(dockNotice()?.textContent).toContain(TAP_ENDED_NOTICE);
  noticeButton("Open")?.click();
  expect(store.selectedSession()?.id).toBe("s1");
  expect(store.transcriptFor("s1")?.ended).toBe(true);
  // Its action ran, so the notice is gone.
  expect(dockNotice()).toBeNull();
});

test("the stale-tap notice for an ended session offers Open only when the session is still listed", () => {
  const { clock, load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions(meta("s1")));
  store.applyFrame("tower", { t: "bye", sessionId: "s1" });
  store.applyFrame("tower", sessions());
  const taps = tapsFor(store);

  // Listed under Recently ended: Open.
  taps.tapped({ machineId: "tower", sessionId: "s1" });
  expect(dockNotice()?.textContent).toContain(TAP_ENDED_NOTICE);
  expect(noticeButton("Open")).toBeDefined();
  noticeButton("Dismiss")?.click();
  expect(dockNotice()).toBeNull();

  // Never listed on this device: the same notice, nothing to open.
  taps.tapped({ machineId: "tower", sessionId: "s9" });
  expect(dockNotice()?.textContent).toContain(TAP_ENDED_NOTICE);
  expect(noticeButton("Open")).toBeUndefined();

  // Aged out of Recently ended: nothing to open either.
  clock.now += RECENT_ENDED_MS + 1;
  taps.tapped({ machineId: "tower", sessionId: "s1" });
  expect(dockNotice()?.textContent).toContain(TAP_ENDED_NOTICE);
  expect(noticeButton("Open")).toBeUndefined();
  expect(store.selectedSession()).toBeUndefined();
});

// ---- 4. List triage ----

function manySessions(count: number): SessionMeta[] {
  return Array.from({ length: count }, (_, i) =>
    meta(`n${i}`, {
      title: i === 3 ? "Fix the login flow" : `Task ${i}`,
      project: i === 4 ? "billing" : "app",
      startedAt: i + 1,
    }),
  );
}

function liveStore(list: SessionMeta[], machine = "tower"): AppStore {
  const store = new AppStore();
  store.setMachineList([machine]);
  store.applyFrame(machine, sessions(...list));
  return store;
}

const rows = (root: ParentNode): string[] =>
  [...root.querySelectorAll(".session .session-row-title")].map(
    (node) => node.textContent ?? "",
  );

/** The rail's filter box, found by its name; null while it is not offered. */
function filterBox(root: ParentNode): HTMLInputElement | null {
  return (
    [...root.querySelectorAll<HTMLInputElement>('input[type="search"]')].find(
      (input) => input.getAttribute("aria-label")?.includes("Filter sessions"),
    ) ?? null
  );
}

/** What the rail says in place of rows, as a status. */
const railStatus = (root: ParentNode): string | undefined =>
  root.querySelector('nav [role="status"]')?.textContent?.trim();

function type(root: ParentNode, value: string): void {
  const input = filterBox(root);
  if (!input) throw new Error("no filter box");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

test("the rail offers a filter box only when more than eight sessions are listed", () => {
  const few = mount(liveStore(manySessions(FILTER_MIN_SESSIONS)));
  expect(filterBox(few.root) === null).toBe(true);
  document.body.replaceChildren();

  const many = mount(liveStore(manySessions(FILTER_MIN_SESSIONS + 1)));
  const box = filterBox(many.root);
  expect(box?.getAttribute("aria-label")).toContain("Filter sessions");
  expect(box?.labels?.[0]?.textContent).toBe("Filter sessions");
  expect(rows(many.root)).toHaveLength(FILTER_MIN_SESSIONS + 1);
});

test("filtering narrows the rows by title, project or machine, says when nothing matches, and keeps the box while it holds text", () => {
  const store = liveStore(manySessions(10));
  const { root } = mount(store);

  type(root, "login");
  expect(rows(root)).toEqual(["Fix the login flow"]);

  type(root, "BILLING");
  expect(rows(root)).toEqual(["Task 4"]);

  // Every word must match, in any field.
  type(root, "tower task 7");
  expect(rows(root)).toEqual(["Task 7"]);

  type(root, "nothing like this");
  expect(rows(root)).toEqual([]);
  expect(railStatus(root)).toBe("No sessions match “nothing like this”.");
  // A store change redraws with the filter text kept.
  store.applyFrame("tower", sessions(...manySessions(10)));
  flushSync();
  expect(filterBox(root)?.value).toBe("nothing like this");
  expect(rows(root)).toEqual([]);

  type(root, "");
  expect(rows(root)).toHaveLength(10);
  expect(railStatus(root)).toBeUndefined();

  // Sessions end until few are left: the box goes, unless it holds text.
  type(root, "Task");
  for (let i = 0; i < 8; i += 1)
    store.applyFrame("tower", sessions(...manySessions(10).slice(i + 1)));
  flushSync();
  expect(filterBox(root) === null).toBe(false);
  type(root, "");
  expect(filterBox(root) === null).toBe(true);
});

test("a machine's name in the filter keeps all its sessions and drops the other machines", () => {
  const tree = assembleTree([
    { machineId: "desk", label: "desk", sessions: [meta("a"), meta("b")] },
    { machineId: "laptop", label: "laptop", sessions: [meta("c")] },
  ]);
  const found = filterTree(tree, "desk");
  expect(found.map((machine) => machine.machineId)).toEqual(["desk"]);
  expect(found[0]?.projects[0]?.sessions.map((s) => s.id)).toEqual(["a", "b"]);
  expect(filterTree(tree, "   ")).toHaveLength(2);
});

test("the filter also finds recently ended sessions", () => {
  const { load } = device();
  const { store } = load();
  store.setMachineList(["tower"]);
  store.applyFrame(
    "tower",
    sessions(...manySessions(10), meta("gone", { title: "Old migration" })),
  );
  store.applyFrame("tower", { t: "bye", sessionId: "gone" });
  store.applyFrame("tower", sessions(...manySessions(10)));
  const { root } = mount(store);
  type(root, "migration");
  expect(rows(root)).toEqual(["Old migration"]);
});

// ---- 7. Unreachable hint ----

test("an unreachable row says what it means and what to do; a reachable one has no hint", () => {
  const store = liveStore([
    meta("up"),
    meta("down", { reachable: false, title: "Stuck" }),
  ]);
  const { root } = mount(store);
  const hint = (id: string) =>
    root.querySelector<HTMLElement>(
      `[data-session-id="${id}"] .session-row-hint`,
    );
  expect(hint("down")?.hidden).toBe(false);
  expect(hint("down")?.textContent).toContain("Restart that omp session");
  expect(hint("down")?.textContent).toContain("/collab");
  expect(hint("up")?.hidden).toBe(true);
  expect(
    root.querySelector('[data-session-id="down"] .session-status-label')
      ?.textContent,
  ).toBe("Unreachable");
});

test("the filter box's Clear button empties the applied filter, not just the text", () => {
  const { root } = mount(liveStore(manySessions(10)));
  type(root, "login");
  expect(rows(root)).toEqual(["Fix the login flow"]);

  const clear = root.querySelector<HTMLButtonElement>(
    '.tree-filter button[aria-label="Clear"]',
  );
  if (!clear) throw new Error("no Clear button while the box holds text");
  clear.click();
  flushSync();

  expect(filterBox(root)?.value).toBe("");
  expect(rows(root)).toHaveLength(10);
  expect(railStatus(root)).toBeUndefined();
  // With the text gone there is nothing to clear.
  expect(
    root.querySelector('.tree-filter button[aria-label="Clear"]'),
  ).toBeNull();
});
