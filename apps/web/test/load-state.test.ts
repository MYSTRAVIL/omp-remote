import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import type { MachineNode } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { ManualClock } from "./fixtures/manual-clock";
import {
  mountWorkspace,
  renderTree,
  unmountApps,
  workspaceContent,
} from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});

function session(id: string, title: string): SessionMeta {
  return {
    id,
    cwd: "/work/app",
    project: "app",
    model: "host/model",
    title,
    pid: 1,
    startedAt: 1,
  };
}

function machine(stale: boolean): MachineNode {
  return {
    machineId: "tower",
    label: "tower",
    projects: [
      {
        project: "app",
        sessions: [session("s1", "Fix the login"), session("s2", "Ship it")],
      },
    ],
    // A cached machine awaits its live list, as the store marks it.
    ...(stale ? { stale: true, syncing: true } : {}),
  };
}

function handlers(
  selected: string[] = [],
  clock?: ManualClock,
): ControlHandlers {
  return {
    ...(clock === undefined
      ? {}
      : { schedule: clock.schedule, now: clock.now }),
    onSelect: (id) => selected.push(id),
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
  };
}

/** A root that each `draw` shows the workspace in, with `tree` as the store's. */
function mount(selected: string[] = []) {
  const clock = new ManualClock();
  const root = document.createElement("div");
  document.body.append(root);
  const draw = (tree: MachineNode[], connecting: boolean) =>
    renderTree(
      root,
      tree,
      handlers(selected, clock),
      () => null,
      () => null,
      connecting,
    );
  return { root, draw, clock };
}

/** The rail's navigation, where the empty and connecting states render. */
function rail(root: HTMLElement): HTMLElement {
  const nav = root.querySelector<HTMLElement>(
    'nav[aria-label="Machines, projects, and sessions"]',
  );
  if (!nav) throw new Error("navigation not rendered");
  return nav;
}

/** The empty state's way to pair a machine, if the rail offers it. */
function pairButton(nav: HTMLElement): HTMLButtonElement | undefined {
  return [...nav.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Pair a machine",
  );
}

test("an empty tree while connecting waits instead of asking to pair, and says so only once the wait lasts 300 ms", () => {
  const { root, draw, clock } = mount();
  draw([], true);
  const nav = rail(root);
  // Neither the wait nor the pair prompt is true yet: nothing is drawn.
  clock.advance(299);
  expect(nav.querySelector('[role="status"]') === null).toBe(true);
  expect(nav.textContent).not.toContain("Your machines belong here.");
  clock.advance(1);
  flushSync();
  expect(nav.querySelector('[role="status"]')?.textContent).toContain(
    "Connecting to your machines…",
  );
  expect(nav.textContent).not.toContain("Your machines belong here.");
  expect(pairButton(nav) === undefined).toBe(true);
});

test("a relay that answers within 300 ms never shows Connecting to your machines…", () => {
  const { root, draw, clock } = mount();
  draw([], true);
  clock.advance(299);
  draw([], false);
  clock.advance(500);
  flushSync();
  const nav = rail(root);
  expect(nav.textContent).not.toContain("Connecting to your machines…");
  expect(nav.textContent).toContain("Your machines belong here.");
});

test("Connecting to your machines… that showed stays 400 ms before the answer replaces it", () => {
  const { root, draw, clock } = mount();
  draw([], true);
  clock.advance(300);
  flushSync();
  // Shown at 300 ms; the answer comes 100 ms later.
  clock.advance(100);
  draw([], false);
  clock.advance(299);
  flushSync();
  expect(rail(root).textContent).toContain("Connecting to your machines…");
  expect(rail(root).textContent).not.toContain("Your machines belong here.");
  clock.advance(1);
  flushSync();
  expect(rail(root).textContent).not.toContain("Connecting to your machines…");
  expect(rail(root).textContent).toContain("Your machines belong here.");
});

test("an empty tree once connected shows the pair empty state", () => {
  const { root, draw } = mount();
  draw([], true);
  draw([], false);
  const nav = rail(root);
  expect(nav.textContent).toContain("Your machines belong here.");
  // The host that ran `omp-remote run` enters its code; `join` is for another computer.
  expect(nav.textContent).toContain(
    `Enter the pairing code omp-remote run shows on the computer. For another computer, run omp-remote join ${location.origin} there.`,
  );
  expect(nav.textContent).not.toContain("It prints a pairing code");
  expect(nav.textContent).not.toContain("Connecting to your machines…");
  expect(pairButton(nav) === undefined).toBe(false);
});

test("a stale machine says it is updating once its list has been on the way 300 ms, holds it 400 ms, and keeps its rows meanwhile", () => {
  const selected: string[] = [];
  const { root, draw, clock } = mount(selected);
  const updating = () =>
    [...root.querySelectorAll(".machine-updating")].filter(
      (node) => node.closest("[hidden]") === null,
    );
  const dimmed = () =>
    root.querySelector(".machine-group")?.hasAttribute("data-syncing");
  const row = () => {
    const node = root.querySelector<HTMLButtonElement>(
      '.session[data-session-id="s1"]',
    );
    if (!node) throw new Error("row s1 not rendered");
    return node;
  };

  draw([machine(true)], true);
  // The cached rows read as current until the wait has lasted.
  clock.advance(299);
  flushSync();
  expect(updating().length).toBe(0);
  expect(dimmed()).toBe(false);
  const cached = row();
  expect(cached.textContent).toContain("Fix the login");
  cached.click();
  expect(selected).toEqual(["s1"]);
  clock.advance(1);
  flushSync();
  expect(updating().map((node) => node.textContent)).toEqual(["Updating…"]);
  expect(dimmed()).toBe(true);

  // The live list lands 100 ms after the label showed: it holds the 400 ms out.
  clock.advance(100);
  draw([machine(false)], false);
  clock.advance(299);
  flushSync();
  expect(updating().length).toBe(1);
  clock.advance(1);
  flushSync();
  expect(updating().length).toBe(0);
  expect(dimmed()).toBe(false);
  expect(row() === cached).toBe(true);
  expect(row().querySelector(".session-row-title")?.textContent).toBe(
    "Fix the login",
  );
});

test("a stale machine whose live list lands within 300 ms never says Updating…", () => {
  const { root, draw, clock } = mount();
  draw([machine(true)], true);
  clock.advance(299);
  draw([machine(false)], false);
  clock.advance(1000);
  flushSync();
  expect(
    [...root.querySelectorAll(".machine-updating")].filter(
      (node) => node.closest("[hidden]") === null,
    ).length,
  ).toBe(0);
});

/** What the node shows: its text without the parts hidden from view. */
function shown(node: Element): string {
  const copy = node.cloneNode(true);
  if (!(copy instanceof Element)) throw new Error("not an element");
  for (const hidden of copy.querySelectorAll("[hidden]")) hidden.remove();
  return copy.textContent ?? "";
}

test("the main view lists only machines with a session: a machine without one shows as syncing while its list is in doubt, never 0, and as no live sessions after", () => {
  const store = new AppStore();
  const clock = new ManualClock();
  const { root } = mountWorkspace(store, handlers([], clock));
  const nav = () => {
    flushSync();
    return rail(root);
  };

  // Listed by the relay, its snapshot not in yet: nothing is said for 300 ms.
  store.setMachineList(["tower", "laptop"]);
  clock.advance(299);
  expect(shown(nav())).not.toContain("Syncing");
  expect(shown(nav())).not.toContain("No live sessions");
  clock.advance(1);
  const syncing = shown(nav());
  expect(syncing).toContain("Syncing sessions…");
  expect(syncing).not.toContain("0");
  expect(syncing).not.toContain("No live sessions");
  expect(nav().querySelector(".machine-group") === null).toBe(true);

  // Only the machine with a session is listed.
  store.applyFrame("tower", { t: "sessions", sessions: [] });
  store.applyFrame("laptop", {
    t: "sessions",
    sessions: [session("s1", "Fix the login")],
  });
  const listed = [...nav().querySelectorAll(".machine-group .machine")].map(
    (node) => node.textContent,
  );
  expect(listed).toEqual(["laptop"]);
  expect(shown(nav())).not.toContain("No live sessions");

  // Its session ends: nothing is left to list.
  clock.advance(1000);
  store.applyFrame("laptop", { t: "sessions", sessions: [] });
  const empty = shown(nav());
  expect(empty).not.toContain("Syncing");
  expect(empty).toContain("No live sessions.");
  expect(nav().querySelector(".machine-group") === null).toBe(true);
  expect(pairButton(nav()) === undefined).toBe(true);
});

test("a machine listed or back online syncs until its list lands: the rail, its heading and the landing never say it has no sessions meanwhile", () => {
  const store = new AppStore();
  const clock = new ManualClock();
  const { root } = mountWorkspace(store, handlers([], clock));
  const nav = () => {
    flushSync();
    return rail(root);
  };
  const landing = (): string => {
    flushSync();
    return workspaceContent(root).querySelector("h1")?.textContent ?? "";
  };
  const updating = () =>
    [...nav().querySelectorAll(".machine-updating")].filter(
      (node) => node.closest("[hidden]") === null,
    ).length;

  store.setMachineList(["tower"]);
  // The landing says nothing yet, then that it syncs.
  expect(landing()).toBe("");
  clock.advance(299);
  expect(landing()).toBe("");
  clock.advance(1);
  expect(landing()).toBe("Syncing sessions…");
  // The snapshot comes with the line shown: it stays the 400 ms hold.
  clock.advance(100);
  store.applyFrame("tower", { t: "sessions", sessions: [] });
  clock.advance(299);
  expect(landing()).toBe("Syncing sessions…");
  expect(shown(nav())).toContain("Syncing sessions…");
  clock.advance(1);
  expect(shown(nav())).toContain("No live sessions.");
  expect(landing()).toBe("No live sessions on 1 machine.");

  // Its agent drops and comes back: the list it had is not its list now.
  store.setMachineList([]);
  store.setMachineList(["tower"]);
  nav();
  clock.advance(299);
  const quick = shown(nav());
  expect(quick).not.toContain("No live sessions");
  expect(landing()).toBe("");
  clock.advance(1);
  const back = shown(nav());
  expect(back).toContain("Syncing sessions…");
  expect(back).not.toContain("No live sessions");
  expect(landing()).toBe("Syncing sessions…");
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [session("s1", "Fix the login")],
  });
  clock.advance(1000);
  expect(shown(nav())).not.toContain("Syncing");
  expect(updating()).toBe(0);

  // Back by a frame of its own, with rows: its heading says it is updating
  // once that has lasted 300 ms, until its list lands.
  store.setMachineList([]);
  store.applyFrame("tower", { t: "replayStart" });
  expect(updating()).toBe(0);
  clock.advance(300);
  expect(updating()).toBe(1);
  clock.advance(1000);
  store.applyFrame("tower", { t: "sessions", sessions: [] });
  expect(updating()).toBe(0);
  expect(shown(nav())).toContain("No live sessions.");
});

test("a list that lands within 300 ms never shows Syncing sessions… or the landing's wait", () => {
  const store = new AppStore();
  const clock = new ManualClock();
  const { root } = mountWorkspace(store, handlers([], clock));
  store.setMachineList(["tower"]);
  flushSync();
  clock.advance(299);
  store.applyFrame("tower", { t: "sessions", sessions: [] });
  flushSync();
  expect(shown(rail(root))).toContain("No live sessions.");
  expect(workspaceContent(root).querySelector("h1")?.textContent).toBe(
    "No live sessions on 1 machine.",
  );
  clock.advance(1000);
  flushSync();
  expect(shown(rail(root))).not.toContain("Syncing");
  expect(workspaceContent(root).textContent).not.toContain("Syncing");
});

test("an unreachable headless session is not listed; an unreachable interactive one says so", () => {
  const store = new AppStore();
  store.setMachineList(["tower", "laptop"]);
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [
      { ...session("tui", "At the desk"), reachable: false },
      { ...session("run", "Coral run"), reachable: false, headless: true },
    ],
  });
  store.applyFrame("laptop", {
    t: "sessions",
    sessions: [
      { ...session("print", "Print run"), reachable: false, headless: true },
    ],
  });
  const { root } = mountWorkspace(store, handlers());
  const rows = [...rail(root).querySelectorAll<HTMLElement>(".session")];
  expect(rows.map((row) => row.dataset.sessionId)).toEqual(["tui"]);
  expect(rows[0]?.textContent).toContain("Unreachable");
  // A machine whose only session is hidden is not listed either.
  expect(
    [...rail(root).querySelectorAll(".machine-group .machine")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["tower"]);

  // A headless run its host reaches is listed like any other.
  store.applyFrame("laptop", {
    t: "sessions",
    sessions: [{ ...session("print", "Print run"), headless: true }],
  });
  flushSync();
  expect(
    [...rail(root).querySelectorAll<HTMLElement>(".session")].map(
      (row) => row.dataset.sessionId,
    ),
  ).toEqual(["print", "tui"]);
});

test("tapping a machine's heading folds its sessions away, through redraws and a reload, and opens them again", () => {
  const toggle = (root: HTMLElement) => {
    const button = rail(root).querySelector<HTMLButtonElement>(
      "h2 > button[aria-expanded]",
    );
    if (!button) throw new Error("machine heading not rendered");
    return button;
  };
  const visibleRows = (root: HTMLElement) =>
    [...rail(root).querySelectorAll<HTMLElement>(".session")].filter(
      (row) => row.closest("[hidden]") === null,
    ).length;
  try {
    const first = mount();
    first.draw([machine(false)], false);
    expect(toggle(first.root).getAttribute("aria-expanded")).toBe("true");
    expect(visibleRows(first.root)).toBe(2);

    toggle(first.root).click();
    first.draw([machine(false)], false);
    expect(toggle(first.root).getAttribute("aria-expanded")).toBe("false");
    expect(visibleRows(first.root)).toBe(0);
    // The count still says what the folded machine holds.
    expect(rail(first.root).querySelector(".machine-count")?.textContent).toBe(
      "2",
    );

    // A reload (a new workspace on a new root) keeps it folded.
    const reloaded = mount();
    reloaded.draw([machine(false)], false);
    expect(visibleRows(reloaded.root)).toBe(0);
    toggle(reloaded.root).click();
    flushSync();
    expect(visibleRows(reloaded.root)).toBe(2);
  } finally {
    localStorage.clear();
  }
});

test("a machine this phone has to pair with again says so with a way to re-pair instead of syncing forever, until an exchange opens here", () => {
  const store = new AppStore();
  const { root } = mountWorkspace(store, handlers());
  const nav = () => {
    flushSync();
    return rail(root);
  };
  store.setMachineList(["tower", "laptop"]);
  store.setMachineLabels(new Map([["tower", "Desk"]]));
  store.applyFrame("laptop", {
    t: "sessions",
    sessions: [session("s1", "Fix the login")],
  });
  store.markUnpaired("tower");

  const notice = nav().querySelector(".tree-repair");
  expect(notice?.textContent).toContain(
    "This device is no longer paired with Desk",
  );
  expect(notice?.querySelector("button")?.textContent).toContain("Re-pair");
  expect(shown(nav())).not.toContain("Syncing");
  // The badge counts again: no list from that machine is awaited.
  expect(store.waitingCount()).toBe(0);

  // Its ack, or any frame, opened under this phone's keys: paired after all,
  // and its list is awaited again.
  store.markPaired("tower");
  expect(nav().querySelector(".tree-repair") === null).toBe(true);
  expect(store.waitingCount()).toBeUndefined();
});
