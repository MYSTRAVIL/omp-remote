import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { UsageFrame } from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import {
  type SessionHistory,
  installSessionHistory,
} from "../src/core/history-nav";
import type { UsageAccount, UsageOverview } from "../src/core/machine-usage";
import type { MachineNode } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import { mountWorkspace, renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
  setSystemTime();
});
beforeEach(() => localStorage.clear());

const NOW = 1_791_507_141_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;

function machine(machineId: string, label = machineId): MachineNode {
  return { machineId, label, projects: [] };
}

function account(overrides: Partial<UsageAccount> = {}): UsageAccount {
  return {
    key: "anthropic",
    name: "Claude",
    machineId: "desk",
    fetchedAt: NOW,
    stale: false,
    limits: [{ id: "anthropic:5h", label: "5 Hour", usedFraction: 0.5 }],
    ...overrides,
  };
}

/** Selection and overlays through the real session history, over a fake browser history. */
function sessionHistory(): { history: FakeHistory; nav: SessionHistory } {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  return { history, nav };
}

/** The handlers every workspace needs. */
function baseHandlers(nav: SessionHistory): ControlHandlers {
  return {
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
  };
}

/** The workspace drawn with the usage the test serves, on a new handler set each draw. */
function workspace(
  state: { overview: UsageOverview },
  options: { tree?: MachineNode[]; paired?: ReadonlyMap<string, string> } = {},
) {
  setSystemTime(NOW);
  const { history, nav } = sessionHistory();
  const handlers = (): ControlHandlers => ({
    ...baseHandlers(nav),
    usage: () => ({ state: "ready", value: state.overview }),
    pairedMachines:
      options.paired === undefined
        ? undefined
        : () => options.paired ?? new Map(),
  });
  const root = document.createElement("div");
  document.body.append(root);
  const draw = () =>
    renderTree(root, options.tree ?? [machine("desk")], handlers());
  draw();
  return { root, history, draw };
}

/** One machine's `usage` frame: a Claude account's 5-hour limit, read at `fetchedAt`. */
function usageFrame(fetchedAt: number, usedFraction: number): UsageFrame {
  return {
    t: "usage",
    checkedAt: fetchedAt,
    reports: [
      {
        provider: "anthropic",
        fetchedAt,
        limits: [{ id: "anthropic:5h", label: "5 Hour", usedFraction }],
      },
    ],
  };
}

/**
 * The workspace as main.ts wires it: a real store that frames reach through
 * `applyFrame`, and one handler set for the page's life, so nothing but the
 * store's own changes can tell the dialog that usage moved. "laptop" is
 * paired but not in the rail, so its name comes from `pairedMachines`.
 */
function liveWorkspace() {
  setSystemTime(NOW);
  const store = new AppStore();
  const names = new Map([["laptop", "Laptop"]]);
  const { history, nav } = sessionHistory();
  const handlers: ControlHandlers = {
    ...baseHandlers(nav),
    usage: (now) => store.usage(now),
    pairedMachines: () => new Map(names),
  };
  const { root } = mountWorkspace(store, handlers);
  return { root, store, names, history };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find(
    (node) =>
      visible(node) &&
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
  if (!match) throw new Error(`no visible button named "${name}"`);
  return match;
}

function openDialog(title: string): HTMLElement | undefined {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === title,
  );
}

function usageDialog(): HTMLElement {
  const match = openDialog("Usage");
  if (!match) throw new Error('no open dialog titled "Usage"');
  return match;
}

/** A meter by the name its label gives it. */
function meterNamed(scope: ParentNode, name: string): HTMLElement {
  const match = [...scope.querySelectorAll<HTMLElement>('[role="meter"]')].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === name,
  );
  if (!match) throw new Error(`no meter named "${name}"`);
  return match;
}

/** Opens Usage and waits out the Dialog's first open: its layers mount, then open one update later. */
async function open(state: { overview: UsageOverview }, options = {}) {
  const view = workspace(state, options);
  buttonNamed(view.root, "Usage").click();
  await tick();
  await tick();
  return { ...view, dialog: usageDialog() };
}

test("the Usage button opens a dialog with a meter per limit, the percent floored, reset countdown and pace", async () => {
  const { dialog } = await open({
    overview: {
      accounts: [
        account({
          limits: [
            {
              id: "anthropic:5h",
              label: "5 Hour",
              usedFraction: 0.589,
              resetsAt: NOW + 3 * HOUR + 12 * 60_000,
              windowMs: 5 * HOUR,
            },
            {
              id: "anthropic:7d",
              label: "7 Day",
              usedFraction: 0.1,
            },
          ],
        }),
      ],
      failures: [],
    },
  });
  expect(dialog.textContent).toContain("Plan limits");
  expect(dialog.textContent).toContain("Claude");
  expect(dialog.textContent).toContain("From desk, updated just now");
  const fiveHour = meterNamed(dialog, "5 Hour");
  expect(fiveHour.getAttribute("aria-valuenow")).toBe("58.9");
  expect(fiveHour.getAttribute("aria-valuetext")).toBe("58%");
  // 3h 12m of 5h left: 36% in, 59% used: 23% over pace.
  expect(fiveHour.textContent).toContain("Resets in 3h 12m");
  expect(fiveHour.textContent).toContain("23% over pace");
  expect(fiveHour.querySelector(".hp-meter-marker")).not.toBeNull();
  // No reset time or window: no countdown, no pace, no marker.
  const sevenDay = meterNamed(dialog, "7 Day");
  expect(sevenDay.getAttribute("aria-valuetext")).toBe("10%");
  expect(sevenDay.textContent).not.toContain("Resets");
  expect(sevenDay.querySelector(".hp-meter-marker")).toBeNull();
});

test("a limit at 80% warns, and one at its cap or exhausted is red", async () => {
  const { dialog } = await open({
    overview: {
      accounts: [
        account({
          limits: [
            { id: "a", label: "Fine", usedFraction: 0.5 },
            { id: "b", label: "Warm", usedFraction: 0.8 },
            { id: "c", label: "Capped", usedFraction: 1 },
            {
              id: "d",
              label: "Blocked",
              usedFraction: 0.4,
              status: "exhausted",
            },
          ],
        }),
      ],
      failures: [],
    },
  });
  const tone = (name: string) => meterNamed(dialog, name).dataset.tone;
  expect(tone("Fine")).toBeUndefined();
  expect(tone("Warm")).toBe("warn");
  expect(tone("Capped")).toBe("danger");
  expect(tone("Blocked")).toBe("danger");
});

test("with no usage the dialog says how a machine reports it", async () => {
  const { dialog } = await open({ overview: { accounts: [], failures: [] } });
  expect(dialog.textContent).toContain(
    "No usage yet. A paired machine reports its plan limits a few seconds after its host-agent starts, if omp is signed in to a provider there.",
  );
  expect(dialog.querySelector('[role="meter"]')).toBeNull();
});

test("an old reading is marked out of date, and an account without limits says so", async () => {
  const { dialog } = await open({
    overview: {
      accounts: [account({ stale: true, limits: [] })],
      failures: [],
    },
  });
  expect(dialog.textContent).toContain("Out of date");
  expect(dialog.textContent).toContain(
    "omp reports no limits for this account.",
  );
});

test("a source machine shows its rail label, then its paired name, then its id", async () => {
  const overview: UsageOverview = {
    accounts: [
      account({ key: "anthropic", machineId: "m1" }),
      account({ key: "openai", name: "OpenAI", machineId: "m2" }),
      account({ key: "google", name: "Gemini", machineId: "m3" }),
    ],
    failures: [],
  };
  const { dialog } = await open(
    { overview },
    {
      tree: [machine("m1", "Workstation")],
      paired: new Map([["m2", "Laptop"]]),
    },
  );
  expect(dialog.textContent).toContain("From Workstation, updated");
  expect(dialog.textContent).toContain("From Laptop, updated");
  expect(dialog.textContent).toContain("From m3, updated");
});

test("a machine whose last check failed is named with the reason", async () => {
  const { dialog } = await open({
    overview: {
      accounts: [account()],
      failures: [
        { machineId: "desk", error: "omp usage exited with 1", checkedAt: NOW },
      ],
    },
  });
  expect(dialog.textContent).toContain(
    "desk could not read usage (just now): omp usage exited with 1",
  );
  // The last good reading still shows beside the failure.
  meterNamed(dialog, "5 Hour");
});

/** Opens Usage from the rail and waits out the Dialog's open. */
async function openUsage(root: HTMLElement): Promise<HTMLElement> {
  buttonNamed(root, "Usage").click();
  await tick();
  await tick();
  return usageDialog();
}

const percent = (dialog: HTMLElement): string | null =>
  meterNamed(dialog, "5 Hour").getAttribute("aria-valuetext");

test("a usage frame reaches the open dialog, and its Out of date flag follows", async () => {
  const { root, store } = liveWorkspace();
  store.applyFrame("laptop", usageFrame(NOW - 20 * MINUTE, 0.5));
  const dialog = await openUsage(root);
  expect(percent(dialog)).toBe("50%");
  expect(dialog.textContent).toContain("Out of date");

  store.applyFrame("laptop", usageFrame(NOW, 0.75));
  flushSync();
  expect(percent(dialog)).toBe("75%");
  expect(dialog.textContent).not.toContain("Out of date");
});

test("a reading turns Out of date on the minute tick while the dialog stays open", async () => {
  const set = spyOn(globalThis, "setInterval");
  try {
    const { root, store } = liveWorkspace();
    store.applyFrame("laptop", usageFrame(NOW, 0.5));
    const dialog = await openUsage(root);
    expect(dialog.textContent).not.toContain("Out of date");
    const minute = set.mock.calls.find((call) => call[1] === 60_000);
    if (minute === undefined) throw new Error("no one-minute timer was set");
    const [redraw] = minute;
    if (typeof redraw !== "function")
      throw new Error("the timer has no callback");

    setSystemTime(NOW + 16 * MINUTE);
    redraw();
    flushSync();
    expect(dialog.textContent).toContain("Out of date");
  } finally {
    set.mockRestore();
  }
});

test("Usage opened again shows the reading that arrived while it was closed", async () => {
  const { root, store, history } = liveWorkspace();
  store.applyFrame("laptop", usageFrame(NOW, 0.5));
  expect(percent(await openUsage(root))).toBe("50%");
  buttonNamed(usageDialog(), "Close usage").click();
  history.flush();
  await tick();
  expect(openDialog("Usage")).toBeUndefined();

  store.applyFrame("laptop", usageFrame(NOW, 0.9));
  expect(percent(await openUsage(root))).toBe("90%");
});

test("a machine renamed on this device shows its new name in the open dialog", async () => {
  const { root, store, names } = liveWorkspace();
  store.applyFrame("laptop", usageFrame(NOW, 0.5));
  const dialog = await openUsage(root);
  expect(dialog.textContent).toContain("From Laptop, updated");

  // As main.ts renames: the labels change, then the store hears of it.
  names.set("laptop", "Travel");
  store.setMachineLabels(names);
  flushSync();
  expect(dialog.textContent).toContain("From Travel, updated");
});

test("countdowns move each minute while open, and the timer stops when it closes", async () => {
  const set = spyOn(globalThis, "setInterval");
  const clear = spyOn(globalThis, "clearInterval");
  const { dialog } = await open({
    overview: {
      accounts: [
        account({
          limits: [
            {
              id: "anthropic:5h",
              label: "5 Hour",
              usedFraction: 0.2,
              resetsAt: NOW + 2 * HOUR,
              windowMs: 5 * HOUR,
            },
          ],
        }),
      ],
      failures: [],
    },
  });
  expect(dialog.textContent).toContain("Resets in 2h");
  const minute = set.mock.calls.find((call) => call[1] === 60_000);
  if (minute === undefined) throw new Error("no one-minute timer was set");
  const [redraw] = minute;
  if (typeof redraw !== "function")
    throw new Error("the timer has no callback");
  setSystemTime(NOW + 10 * 60_000);
  redraw();
  flushSync();
  expect(dialog.textContent).toContain("Resets in 1h 50m");
  buttonNamed(dialog, "Close usage").click();
  flushSync();
  expect(clear).toHaveBeenCalled();
  set.mockRestore();
  clear.mockRestore();
});

test("Close and back both close Usage and leave history balanced", async () => {
  const { root, history } = await open({
    overview: { accounts: [account()], failures: [] },
  });
  expect(history.position()).toBe(1);
  buttonNamed(usageDialog(), "Close usage").click();
  history.flush();
  expect(openDialog("Usage")).toBeUndefined();
  expect(history.position()).toBe(0);
  buttonNamed(root, "Usage").click();
  expect(history.position()).toBe(1);
  expect(usageDialog()).toBeDefined();
  pressBack(history);
  expect(openDialog("Usage")).toBeUndefined();
  expect(history.position()).toBe(0);
});

test("Usage waits for each machine online instead of saying No usage yet, and says it once every one reported none", async () => {
  const { root, store } = liveWorkspace();
  store.setMachineList(["desk", "laptop"]);
  const dialog = await openUsage(root);
  const loading = (): boolean => {
    flushSync();
    return dialog.querySelector('[aria-busy="true"]') !== null;
  };
  expect(loading()).toBe(true);
  expect(dialog.textContent).not.toContain("No usage yet");

  // The desk has no account; the laptop may still have one.
  store.applyFrame("desk", { t: "usage", checkedAt: NOW, reports: [] });
  expect(loading()).toBe(true);
  expect(dialog.textContent).not.toContain("No usage yet");

  store.applyFrame("laptop", { t: "usage", checkedAt: NOW, reports: [] });
  expect(loading()).toBe(false);
  expect(dialog.textContent).toContain("No usage yet");
});
