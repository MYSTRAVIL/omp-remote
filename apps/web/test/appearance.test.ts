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
import {
  APPEARANCE_KEY,
  AppearancePreferences,
  type SchemeQuery,
  applyAppearance,
} from "../src/core/appearance-preferences";
import { installSessionHistory } from "../src/core/history-nav";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory } from "./fixtures/fake-history";
import {
  openSettingsPage,
  settingsBack,
  settingsCategories,
} from "./fixtures/settings";
import { renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
// Appearance persists in this device's storage.
beforeEach(() => localStorage.clear());
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

/** Stands in for `matchMedia("(prefers-color-scheme: light)")`. */
class DeviceScheme implements SchemeQuery {
  matches = false;
  readonly #listeners = new Set<() => void>();
  addEventListener(_type: "change", listener: () => void): void {
    this.#listeners.add(listener);
  }
  /** The device switches between light and dark. */
  set(light: boolean): void {
    this.matches = light;
    for (const listener of this.#listeners) listener();
  }
}

/** What the page tells the browser about itself, and what styles.css keys on. */
function painted() {
  const root = document.documentElement;
  const meta = (name: string): string | undefined =>
    document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)
      ?.content;
  return {
    theme: root.dataset.theme,
    density: root.dataset.density,
    themeColor: meta("theme-color"),
    colorScheme: meta("color-scheme"),
  };
}

test("appearance defaults to dark and comfortable, and each choice outlasts a reload", () => {
  const first = new AppearancePreferences();
  expect([first.theme, first.density]).toEqual(["dark", "comfortable"]);

  expect(first.setTheme("light")).toBe(true);
  expect(first.setDensity("compact")).toBe(true);

  const reloaded = new AppearancePreferences();
  expect([reloaded.theme, reloaded.density]).toEqual(["light", "compact"]);
});

test("a malformed stored appearance falls back field by field", () => {
  localStorage.setItem(
    APPEARANCE_KEY,
    JSON.stringify({ theme: "neon", density: "compact" }),
  );
  const partial = new AppearancePreferences();
  expect([partial.theme, partial.density]).toEqual(["dark", "compact"]);

  localStorage.setItem(APPEARANCE_KEY, "{not json");
  const unreadable = new AppearancePreferences();
  expect([unreadable.theme, unreadable.density]).toEqual([
    "dark",
    "comfortable",
  ]);
});

test("the document takes the chosen theme and density at once; System follows the device live", () => {
  const appearance = new AppearancePreferences();
  const device = new DeviceScheme();
  applyAppearance(appearance, document, device);
  expect(painted()).toEqual({
    theme: "dark",
    density: "comfortable",
    themeColor: "#000000",
    colorScheme: "dark",
  });

  appearance.setTheme("light");
  appearance.setDensity("compact");
  expect(painted()).toEqual({
    theme: "light",
    density: "compact",
    themeColor: "#f7f5f0",
    colorScheme: "light",
  });

  // An explicit choice ignores the device; System follows it as it changes.
  device.set(true);
  appearance.setTheme("dark");
  expect(painted().colorScheme).toBe("dark");
  appearance.setTheme("system");
  expect(painted()).toMatchObject({
    theme: "system",
    themeColor: "#f7f5f0",
    colorScheme: "light",
  });
  device.set(false);
  expect(painted()).toMatchObject({
    theme: "system",
    themeColor: "#000000",
    colorScheme: "dark",
  });
});

test("the Usage layout is by limit until chosen, outlasts a reload, and an unknown one falls back", () => {
  const first = new AppearancePreferences();
  expect(first.usageLayout).toBe("limit");
  expect(first.setUsageLayout("account")).toBe(true);
  expect(new AppearancePreferences().usageLayout).toBe("account");

  localStorage.setItem(
    APPEARANCE_KEY,
    JSON.stringify({ theme: "light", usageLayout: "table" }),
  );
  const partial = new AppearancePreferences();
  expect([partial.theme, partial.usageLayout]).toEqual(["light", "limit"]);
});

test("folded Usage limits outlast a reload, and stored values that are no keys are ignored", () => {
  const first = new AppearancePreferences();
  expect(first.isUsageLimitFolded("anthropic:Week")).toBe(false);
  first.setUsageLimitFolded("anthropic:Week", true);
  first.setUsageLimitFolded("anthropic:Fable week", true);
  first.setUsageLimitFolded("anthropic:Week", false);
  const reloaded = new AppearancePreferences();
  expect(reloaded.isUsageLimitFolded("anthropic:Week")).toBe(false);
  expect(reloaded.isUsageLimitFolded("anthropic:Fable week")).toBe(true);

  for (const [usageFolded, folded] of [
    [[3, null, "a:Week"], true],
    ["a:Week", false],
    [{ "a:Week": true }, false],
  ]) {
    localStorage.setItem(
      APPEARANCE_KEY,
      JSON.stringify({ theme: "light", usageFolded }),
    );
    const stored = new AppearancePreferences();
    expect(stored.theme).toBe("light");
    expect(stored.isUsageLimitFolded("a:Week")).toBe(folded === true);
  }
});

/** The early script `index.html` loads in the head (public/appearance-init.js). */
const earlyScript = await Bun.file(
  new URL("../public/appearance-init.js", import.meta.url),
).text();

/** Run the early script on a page whose head has the metas `index.html` ships. */
function runEarlyScript(prefersLight: boolean): void {
  for (const [name, content] of [
    ["theme-color", "#000000"],
    ["color-scheme", "dark"],
  ] as const) {
    const meta = document.createElement("meta");
    meta.name = name;
    meta.content = content;
    document.head.append(meta);
  }
  const real = globalThis.matchMedia;
  // The script reads only `matches`.
  globalThis.matchMedia = (() => ({
    matches: prefersLight,
  })) as unknown as typeof matchMedia;
  try {
    new Function(earlyScript)();
  } finally {
    globalThis.matchMedia = real;
  }
}

test("before the bundle runs, the early script paints what applyAppearance paints for every stored choice, so a light or compact device never shows the dark default first", () => {
  for (const theme of ["dark", "light", "system"] as const)
    for (const density of ["comfortable", "compact"] as const)
      for (const prefersLight of [false, true]) {
        localStorage.setItem(
          APPEARANCE_KEY,
          JSON.stringify({ theme, density }),
        );
        document.head.replaceChildren();
        runEarlyScript(prefersLight);
        const early = painted();

        document.head.replaceChildren();
        document.documentElement.removeAttribute("data-theme");
        document.documentElement.removeAttribute("data-density");
        const device = new DeviceScheme();
        device.matches = prefersLight;
        applyAppearance(new AppearancePreferences(), document, device);
        expect(early).toEqual(painted());
      }
  // A choice that is not the default is really painted, not the same default twice.
  localStorage.setItem(
    APPEARANCE_KEY,
    JSON.stringify({ theme: "light", density: "compact" }),
  );
  document.head.replaceChildren();
  runEarlyScript(false);
  expect(painted()).toEqual({
    theme: "light",
    density: "compact",
    themeColor: "#f7f5f0",
    colorScheme: "light",
  });
});

test("the early script falls back field by field and never throws on a missing, malformed or unusable stored choice", () => {
  const cases: [string | null, string, string][] = [
    [null, "dark", "comfortable"],
    ["{not json", "dark", "comfortable"],
    ["null", "dark", "comfortable"],
    ["5", "dark", "comfortable"],
    [JSON.stringify({ theme: "neon", density: "compact" }), "dark", "compact"],
    [
      JSON.stringify({ theme: "light", density: "dense" }),
      "light",
      "comfortable",
    ],
  ];
  for (const [stored, theme, density] of cases) {
    localStorage.clear();
    if (stored !== null) localStorage.setItem(APPEARANCE_KEY, stored);
    document.head.replaceChildren();
    runEarlyScript(false);
    expect([painted().theme, painted().density]).toEqual([theme, density]);
  }
});

/**
 * The workspace as main.ts mounts it, with `extra` handlers and Settings open
 * at its category list.
 */
async function openSettings(extra: Partial<ControlHandlers>) {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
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
    ...extra,
  };
  const root = document.createElement("div");
  document.body.append(root);
  renderTree(root, [{ machineId: "m1", label: "m1", projects: [] }], handlers);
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
  return settings;
}

/** Pick the option reading `text` in the dropdown labelled `label`, as a tap does. */
function choose(page: HTMLElement, label: string, text: string): void {
  const select = [...page.querySelectorAll("select")].find(
    (node) => node.labels?.[0]?.textContent === label,
  );
  const option = [...(select?.options ?? [])].find(
    (node) => node.textContent === text,
  );
  if (!select || !option) throw new Error(`no "${text}" in "${label}"`);
  select.value = option.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

test("Settings > Appearance repaints at once and saves the choice; its section follows Chat, before About", async () => {
  const appearance = new AppearancePreferences();
  applyAppearance(appearance, document, new DeviceScheme());
  const settings = await openSettings({ appearance });

  expect(settingsCategories(settings)).toEqual([
    "Machines",
    "Projects",
    "New sessions",
    "Chat",
    "Appearance",
    "About",
  ]);
  const page = openSettingsPage(settings, "Appearance");

  choose(page, "Theme", "Light");
  choose(page, "Density", "Compact");
  choose(page, "Usage layout", "By account");
  expect(painted()).toMatchObject({
    theme: "light",
    density: "compact",
    themeColor: "#f7f5f0",
  });
  const saved = new AppearancePreferences();
  expect([saved.theme, saved.density, saved.usageLayout]).toEqual([
    "light",
    "compact",
    "account",
  ]);
});

test("the date and time format starts at System, outlasts a reload, and an unknown or missing stored one falls back to System alone", () => {
  const first = new AppearancePreferences();
  expect(first.timeFormat).toBe("system");
  expect(first.setTimeFormat("numeric")).toBe(true);
  expect(new AppearancePreferences().timeFormat).toBe("numeric");

  // Saved before the format existed, or by a build with another format.
  for (const timeFormat of [undefined, "us-12h"]) {
    localStorage.setItem(
      APPEARANCE_KEY,
      JSON.stringify({ theme: "light", density: "compact", timeFormat }),
    );
    const stored = new AppearancePreferences();
    expect([stored.theme, stored.density, stored.timeFormat]).toEqual([
      "light",
      "compact",
      "system",
    ]);
  }
});

test("Settings > Appearance > Date and time saves the format, says how dates now read, and Machines and About write theirs in it", async () => {
  const appearance = new AppearancePreferences();
  // Local times in an earlier year: every format writes the year.
  const updated = new Date(2025, 2, 4, 9, 7).getTime();
  const seen = new Date(2025, 9, 12, 18, 40).getTime();
  const settings = await openSettings({
    appearance,
    build: { id: "5d6e7f8", updates: () => [{ sha: "5d6e7f8", at: updated }] },
    pairedMachines: () => new Map([["m2", "m2"]]),
    machineLastSeen: (machineId) => (machineId === "m2" ? seen : undefined),
  });
  const page = openSettingsPage(settings, "Appearance");
  choose(page, "Date and time", "24-hour, day first");
  flushSync();
  expect(new AppearancePreferences().timeFormat).toBe("day-first");
  settingsBack(settings);

  const machines = openSettingsPage(settings, "Machines");
  const lastSeen = [...machines.querySelectorAll("time")].find(
    (node) => node.dateTime === new Date(seen).toISOString(),
  );
  expect(lastSeen?.title).toBe("12 Oct 2025, 18:40");
  settingsBack(settings);

  const about = openSettingsPage(settings, "About");
  expect(about.querySelector("ol li time")?.textContent).toBe(
    "4 Mar 2025, 09:07",
  );
  settingsBack(settings);

  // Another choice reaches a page opened after it. Its outcome shows a
  // moment written as ISO, which neither System nor day first ever writes.
  const again = openSettingsPage(settings, "Appearance");
  choose(again, "Date and time", "ISO");
  flushSync();
  expect(again.querySelector('[role="status"]')?.textContent).toMatch(
    /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/,
  );
  settingsBack(settings);
  expect(
    openSettingsPage(settings, "About").querySelector("ol li time")
      ?.textContent,
  ).toBe("2025-03-04 09:07");
});
