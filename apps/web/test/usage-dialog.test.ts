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
import { type AccountFact, formatClock } from "@mystravil/omp-usage";
import type { UsageFrame } from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { AppearancePreferences } from "../src/core/appearance-preferences";
import {
  type SessionHistory,
  installSessionHistory,
} from "../src/core/history-nav";
import type { UsageOverview } from "../src/core/machine-usage";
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

// A whole minute: the dialog shows times as of the last one.
const NOW = 1_791_507_120_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function machine(machineId: string, label = machineId): MachineNode {
  return { machineId, label, projects: [] };
}

/** A Claude account with half of its 5-hour limit used, read now. */
function account(overrides: Partial<AccountFact> = {}): AccountFact {
  return {
    id: "anthropic:69*",
    provider: "anthropic",
    fetchedAt: NOW,
    limits: [{ id: "anthropic:5h", label: "5 hours", used: 0.5 }],
    resets: [],
    ...overrides,
  };
}

/** A weekly limit that resets in `left` ms. */
const week = (used: number, left: number): AccountFact["limits"][number] => ({
  id: "anthropic:7d",
  label: "Week",
  used,
  resetsAt: NOW + left,
  windowMs: 7 * DAY,
});

/** Two Claude accounts that share a weekly limit; the first is in use. */
const pair = (): AccountFact[] => [
  account({
    id: "anthropic:a1*",
    name: "first",
    servedAt: NOW,
    limits: [
      week(0.38, 40 * HOUR),
      {
        ...week(0.88, 40 * HOUR),
        id: "anthropic:7d:fable",
        label: "Fable week",
      },
    ],
    resets: [
      {
        count: 2,
        clears: ["anthropic:7d:fable"],
        expiresAt: NOW + 30 * DAY,
      },
    ],
  }),
  account({
    id: "anthropic:b2*",
    name: "second",
    limits: [week(0.02, 4 * DAY)],
    resets: [{ count: 1, clears: ["anthropic:7d"], expiresAt: NOW + 2 * DAY }],
  }),
];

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
  options: {
    tree?: MachineNode[];
    paired?: ReadonlyMap<string, string>;
    appearance?: AppearancePreferences;
  } = {},
) {
  setSystemTime(NOW);
  const { history, nav } = sessionHistory();
  const handlers = (): ControlHandlers => ({
    ...baseHandlers(nav),
    usage: () => ({ state: "ready", value: state.overview }),
    appearance: options.appearance,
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

/** An older agent's `usage` frame: a Claude account's 5-hour limit, read at `fetchedAt`. */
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
    usage: () => store.usage(),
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

const meterName = (meter: Element): string | null | undefined =>
  document.getElementById(meter.getAttribute("aria-labelledby") ?? "")
    ?.textContent;

/** A meter by the name its label gives it. */
function meterNamed(scope: ParentNode, name: string): HTMLElement {
  const match = [...scope.querySelectorAll<HTMLElement>('[role="meter"]')].find(
    (node) => meterName(node) === name,
  );
  if (!match) throw new Error(`no meter named "${name}"`);
  return match;
}

/** A full meter with the lines above and below it. */
function limitNamed(scope: ParentNode, name: string): HTMLElement {
  const limit = meterNamed(scope, name).closest<HTMLElement>(".usage-meter");
  if (!limit) throw new Error(`"${name}" is not a full meter`);
  return limit;
}

/** The text of an element, its runs of white space as one space. */
const textOf = (node: Element): string =>
  (node.textContent ?? "").replace(/\s+/g, " ").trim();

/** Opens Usage and waits out the Dialog's first open: its layers mount, then open one update later. */
async function open(
  state: { overview: UsageOverview },
  options: Parameters<typeof workspace>[1] = {},
) {
  const view = workspace(state, options);
  buttonNamed(view.root, "Usage").click();
  await tick();
  await tick();
  return { ...view, dialog: usageDialog() };
}

const overviewOf = (...accounts: AccountFact[]): UsageOverview => ({
  accounts,
  failures: [],
});

test("the Usage button opens a dialog with a meter per limit: verdict, percent, pace mark, countdown and clock time", async () => {
  const resetsAt = NOW + 3 * HOUR + 12 * MINUTE;
  const { dialog } = await open({
    overview: overviewOf(
      account({
        limits: [
          {
            id: "anthropic:5h",
            label: "5 hours",
            used: 0.589,
            resetsAt,
            windowMs: 5 * HOUR,
          },
          { id: "anthropic:7d", label: "Credits", used: 0.1 },
        ],
      }),
    ),
  });
  const fiveHours = meterNamed(dialog, "5 hours");
  expect(fiveHours.getAttribute("aria-valuenow")).toBe("58.9");
  // 36% of the window has run and 59% is used.
  const spoken = fiveHours.getAttribute("aria-valuetext") ?? "";
  expect(spoken).toMatch(/^59%, runs out in \d/);
  expect(fiveHours.dataset.tone).toBe("warn");
  expect(fiveHours.querySelector(".hp-meter-marker")).not.toBeNull();
  const shown = textOf(limitNamed(dialog, "5 hours"));
  expect(shown).toContain(`${spoken.slice("59%, ".length)} 59%`);
  expect(shown).toContain("Resets in 3h 12m");
  expect(shown).toContain(formatClock(resetsAt, NOW));
  // No reset time or window: no countdown, no verdict, no mark.
  const credits = limitNamed(dialog, "Credits");
  expect(textOf(credits)).toBe("Credits 10%");
  expect(credits.querySelector(".hp-meter-marker")).toBeNull();
});

test("the meters take the shared tones: warn from 80%, danger only when used up", async () => {
  const { dialog } = await open({
    overview: overviewOf(
      account({
        limits: [
          { id: "a", label: "Fine", used: 0.5 },
          { id: "b", label: "Warm", used: 0.8 },
          { id: "c", label: "Nearly", used: 0.998 },
          { id: "d", label: "Capped", used: 1 },
          { id: "e", label: "Blocked", used: 0.4, exhausted: true },
        ],
      }),
    ),
  });
  const tone = (name: string) => meterNamed(dialog, name).dataset.tone;
  expect(tone("Fine")).toBeUndefined();
  expect(tone("Warm")).toBe("warn");
  expect(tone("Nearly")).toBe("warn");
  expect(tone("Capped")).toBe("danger");
  expect(tone("Blocked")).toBe("danger");
  expect(textOf(limitNamed(dialog, "Blocked"))).toBe("Blocked used up 100%");
});

test("a limit of two accounts shows the total, then a row per account; one of a single account names it", async () => {
  const { dialog } = await open({ overview: overviewOf(...pair()) });
  const total = limitNamed(dialog, "Week");
  expect(textOf(total)).toMatch(/^Week \d+% under pace 20% first/);
  expect(total.textContent).not.toContain("Resets in");

  const first = meterNamed(dialog, "first");
  expect(textOf(first)).toBe(
    `first 38% −38 1d 16h · ${formatClock(NOW + 40 * HOUR, NOW)}`,
  );
  // The dot is for the eye; the words say it too.
  expect(first.getAttribute("aria-valuetext")).toBe(
    "38%, 38% under pace, in use",
  );
  expect(meterNamed(dialog, "second").getAttribute("aria-valuetext")).toBe(
    "2%, 41% under pace",
  );

  // Only the first account has this limit, and a saved reset would empty it.
  const fable = limitNamed(dialog, "Fable week first");
  expect(textOf(fable)).toMatch(/^Fable week first runs out in \S+ \u21ba 88%/);
  expect(
    meterNamed(dialog, "Fable week first").getAttribute("aria-valuetext"),
  ).toContain("a saved reset can empty it");
});

test("saved resets are listed soonest first, with their count and what they clear", async () => {
  const { dialog } = await open({ overview: overviewOf(...pair()) });
  const heading = [...dialog.querySelectorAll("h4")].find(
    (node) => node.textContent === "Saved resets",
  );
  const rows = [...(heading?.parentElement?.querySelectorAll("li") ?? [])];
  expect(rows.map(textOf)).toEqual([
    `\u21ba second Week expires ${formatClock(NOW + 2 * DAY, NOW)}`,
    `\u21ba first 2× Fable week expires ${formatClock(NOW + 30 * DAY, NOW)}`,
  ]);
  expect(rows.map((row) => row.classList.contains("soon"))).toEqual([
    true,
    false,
  ]);
});

test("By account lists the shared total, then each account with its limits and exact pace, and the open dialog follows the setting", async () => {
  const appearance = new AppearancePreferences();
  const { dialog } = await open(
    { overview: overviewOf(...pair()) },
    { appearance },
  );
  const headings = () => [...dialog.querySelectorAll("h3")].map(textOf);
  expect(headings()).toEqual(["Claude"]);

  appearance.setUsageLayout("account");
  flushSync();
  expect(headings()).toEqual([
    "Claude, 2 accounts",
    "Claude first, in use",
    "Claude second",
  ]);
  const weeks = [...dialog.querySelectorAll('[role="meter"]')]
    .filter((meter) => meterName(meter) === "Week")
    .map((meter) => textOf(meter.closest(".usage-meter") ?? meter));
  expect(weeks).toHaveLength(3);
  expect(weeks[0]).toMatch(/^Week \d+% under pace 20% Next reset in 1d 16h/);
  expect(weeks[1]).toMatch(/^Week 38% under pace 38% Resets in 1d 16h/);
  expect(dialog.textContent).toContain("Saved resets");

  appearance.setUsageLayout("limit");
  flushSync();
  expect(headings()).toEqual(["Claude"]);
});

/** The button that folds a limit, by the limit's name. */
function foldButton(scope: ParentNode, name: string): HTMLButtonElement {
  const match = [
    ...scope.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
  ].find((node) => node.textContent?.trim().startsWith(name));
  if (!match) throw new Error(`no fold button for "${name}"`);
  return match;
}

test("a limit folds to its name line with verdict and percent, is remembered on this device, and opens again", async () => {
  const state = { overview: overviewOf(...pair()) };
  const { dialog } = await open(state, {
    appearance: new AppearancePreferences(),
  });
  const meters = (scope: ParentNode) =>
    [...scope.querySelectorAll('[role="meter"]')].map(meterName);
  expect(meters(dialog)).toEqual([
    "Week",
    "first",
    "second",
    "Fable week first",
  ]);

  foldButton(dialog, "Week").click();
  foldButton(dialog, "Fable week").click();
  flushSync();
  expect(meters(dialog)).toEqual([]);
  const fable = foldButton(dialog, "Fable week");
  expect(fable.getAttribute("aria-expanded")).toBe("false");
  // What the eye sees is hidden from a screen reader, which gets the words.
  expect(textOf(fable.querySelector('[aria-hidden="true"]') ?? fable)).toMatch(
    /^runs out in \S+ \u21ba 88%$/,
  );
  expect(textOf(fable)).toMatch(
    /^Fable week first ?, 88%, runs out in \S+, a saved reset can empty it/,
  );
  expect(fable.closest(".usage-meter")?.textContent).not.toContain("Resets in");

  foldButton(dialog, "Week").click();
  flushSync();
  expect(meters(dialog)).toEqual(["Week", "first", "second"]);

  unmountApps();
  document.body.replaceChildren();
  const again = await open(state, { appearance: new AppearancePreferences() });
  expect(meters(again.dialog)).toEqual(["Week", "first", "second"]);
});

test("a folded limit without a verdict says why in its place: the reading's age or a passed reset", async () => {
  const appearance = new AppearancePreferences();
  for (const label of ["5 hours", "Week"])
    appearance.setUsageLimitFolded(`anthropic:${label}`, true);
  const due = (id: string, name: string): AccountFact =>
    account({ id, name, limits: [week(0.6, -HOUR)] });
  const line = async (...accounts: AccountFact[]): Promise<string[]> => {
    const { dialog } = await open(
      { overview: overviewOf(...accounts) },
      { appearance },
    );
    const lines = [
      ...dialog.querySelectorAll("button[aria-expanded] [aria-hidden]"),
    ].map(textOf);
    unmountApps();
    document.body.replaceChildren();
    return lines;
  };
  expect(await line(account({ fetchedAt: NOW - 40 * MINUTE }))).toEqual([
    "40m old 50%",
  ]);
  const old = (id: string, minutes: number): AccountFact =>
    account({
      id,
      limits: [week(0.5, DAY)],
      fetchedAt: NOW - minutes * MINUTE,
    });
  expect(
    await line(old("anthropic:a1*", 60), old("anthropic:b2*", 40)),
  ).toEqual(["40m old 50%"]);
  expect(await line(due("anthropic:a1*", "first"))).toEqual([
    "reset due \u2013",
  ]);
  expect(
    await line(due("anthropic:a1*", "first"), due("anthropic:b2*", "second")),
  ).toEqual(["reset due \u2013"]);
});

test("a folded limit still shows in full in the by-account layout, which folds nothing", async () => {
  const appearance = new AppearancePreferences();
  appearance.setUsageLimitFolded("anthropic:Fable week", true);
  appearance.setUsageLayout("account");
  const { dialog } = await open(
    { overview: overviewOf(...pair()) },
    { appearance },
  );
  meterNamed(dialog, "Fable week");
  expect(dialog.querySelector("button[aria-expanded]")).toBeNull();
});

test("clock times follow Settings > Appearance, also when it changes while Usage is open", async () => {
  const appearance = new AppearancePreferences();
  const { dialog } = await open(
    { overview: overviewOf(...pair()) },
    { appearance },
  );
  const two = (n: number) => String(n).padStart(2, "0");
  const weekday = (at: Date) =>
    at.toLocaleDateString(undefined, { weekday: "short" });
  const reset = new Date(NOW + 40 * HOUR);
  const expiry = new Date(NOW + 30 * DAY);
  const system = formatClock(reset.getTime(), NOW);
  expect(textOf(meterNamed(dialog, "first"))).toContain(system);

  appearance.setTimeFormat("iso");
  flushSync();
  const time = `${weekday(reset)} ${two(reset.getHours())}:${two(reset.getMinutes())}`;
  expect(textOf(meterNamed(dialog, "first"))).toBe(
    `first 38% −38 1d 16h · ${time}`,
  );
  expect(textOf(limitNamed(dialog, "Fable week first"))).toEndWith(
    `Resets in 1d 16h ${time}`,
  );
  expect(dialog.textContent).toContain(
    `expires ${expiry.getFullYear()}-${two(expiry.getMonth() + 1)}-${two(expiry.getDate())}`,
  );

  appearance.setTimeFormat("system");
  flushSync();
  expect(textOf(meterNamed(dialog, "first"))).toContain(system);
});

test("with no usage the dialog says how a machine reports it", async () => {
  const { dialog } = await open({ overview: overviewOf() });
  expect(dialog.textContent).toContain(
    "No usage yet. A paired machine reports its plan limits a few seconds after its host-agent starts, if omp is signed in to a provider there.",
  );
  expect(dialog.querySelector('[role="meter"]')).toBeNull();
});

test("an old reading shows its age and no verdict, a passed reset no percent, and an account without limits says so", async () => {
  const [first, second] = pair();
  if (!first || !second) throw new Error("no accounts");
  const { dialog } = await open({
    overview: overviewOf(
      { ...first, fetchedAt: NOW - 40 * MINUTE },
      { ...second, limits: [week(0.6, -HOUR)] },
      account({ id: "openai-codex:c3*", provider: "openai-codex", limits: [] }),
    ),
  });
  expect(textOf(meterNamed(dialog, "first"))).toBe("first 38% 40m old");
  expect(textOf(limitNamed(dialog, "Fable week first"))).toBe(
    "Fable week first 88% 40m old",
  );
  const due = meterNamed(dialog, "second");
  expect(textOf(due)).toBe("second \u2013 reset due");
  expect(due.getAttribute("aria-valuetext")).toBe("unknown");
  expect(dialog.textContent).toContain(
    "omp reports no limits for this account.",
  );
});

test("the last line says when the newest reading is from and which machine sent it: its rail label, then its paired name, then its id", async () => {
  const from = async (machineId: string): Promise<string> => {
    const { dialog } = await open(
      {
        overview: {
          ...overviewOf(account()),
          newest: { machineId, fetchedAt: NOW - 6 * MINUTE },
        },
      },
      {
        tree: [machine("m1", "Workstation")],
        paired: new Map([["m2", "Laptop"]]),
      },
    );
    const line = [...dialog.querySelectorAll("p")].at(-1);
    const text = line ? textOf(line) : "";
    unmountApps();
    document.body.replaceChildren();
    return text;
  };
  expect(await from("m1")).toBe("Newest reading: Workstation, 6 minutes ago");
  expect(await from("m2")).toBe("Newest reading: Laptop, 6 minutes ago");
  expect(await from("m3")).toBe("Newest reading: m3, 6 minutes ago");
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
  meterNamed(dialog, "5 hours");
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

test("a usage frame reaches the open dialog, and its age follows", async () => {
  const { root, store } = liveWorkspace();
  store.applyFrame("laptop", usageFrame(NOW - 20 * MINUTE, 0.5));
  const dialog = await openUsage(root);
  expect(percent(dialog)).toBe("50%");
  expect(dialog.textContent).toContain("20m old");

  store.applyFrame("laptop", usageFrame(NOW, 0.75));
  flushSync();
  expect(percent(dialog)).toBe("75%");
  expect(dialog.textContent).not.toContain(" old");
});

test("a reading turns old on the minute tick while the dialog stays open", async () => {
  const set = spyOn(globalThis, "setInterval");
  try {
    const { root, store } = liveWorkspace();
    store.applyFrame("laptop", usageFrame(NOW, 0.5));
    const dialog = await openUsage(root);
    expect(dialog.textContent).not.toContain(" old");
    const minute = set.mock.calls.find((call) => call[1] === 60_000);
    if (minute === undefined) throw new Error("no one-minute timer was set");
    const [redraw] = minute;
    if (typeof redraw !== "function")
      throw new Error("the timer has no callback");

    setSystemTime(NOW + 16 * MINUTE);
    redraw();
    flushSync();
    expect(dialog.textContent).toContain("16m old");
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
  expect(dialog.textContent).toContain("Newest reading: Laptop,");

  // As main.ts renames: the labels change, then the store hears of it.
  names.set("laptop", "Travel");
  store.setMachineLabels(names);
  flushSync();
  expect(dialog.textContent).toContain("Newest reading: Travel,");
});

test("countdowns move each minute while open, and the timer stops when it closes", async () => {
  const set = spyOn(globalThis, "setInterval");
  const clear = spyOn(globalThis, "clearInterval");
  const { dialog } = await open({
    overview: overviewOf(
      account({
        limits: [
          {
            id: "anthropic:5h",
            label: "5 hours",
            used: 0.2,
            resetsAt: NOW + 2 * HOUR,
            windowMs: 5 * HOUR,
          },
        ],
      }),
    ),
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
