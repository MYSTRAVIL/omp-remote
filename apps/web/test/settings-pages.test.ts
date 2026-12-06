import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, mount, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerPreferences } from "../src/core/composer-preferences";
import {
  type SessionHistory,
  installSessionHistory,
} from "../src/core/history-nav";
import type { MachineNode } from "../src/core/session-tree";
import { WorkspaceDialogs } from "../src/ui/dialogs";
import DialogHost from "../src/ui/dialogs/DialogHost.svelte";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import {
  openSettingsPage,
  settingsBack,
  settingsCategories,
  shownSettingsPage,
} from "./fixtures/settings";
import { buttonNamed, renderTree, unmountApps } from "./fixtures/workspace";

// Settings in categories, one page per category (Hardpoint SettingsLayout).
// The test DOM measures no width, so the layout is stacked, as on a phone:
// the list and one page take turns. The side-by-side tests give every element
// a width, as a desktop window does.

beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});
beforeEach(() => localStorage.clear());

/**
 * The workspace as main.ts mounts it: overlays go through the real session
 * history over a fake browser history. Handlers left out stay undefined.
 */
function workspace(
  overrides: Partial<ControlHandlers> = {},
  tree: MachineNode[] = [{ machineId: "m1", label: "m1", projects: [] }],
) {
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
    onSignOut: () => {},
    onPair: async () => true,
    ...overrides,
  };
  const root = document.createElement("div");
  document.body.append(root);
  renderTree(root, tree, handlers);
  /** Draw again, as a store change does (a new tree array). */
  const draw = (): void => renderTree(root, [...tree], handlers);
  return { root, history, draw };
}

/** The open dialog titled `title`; a first open mounts one tick later. */
async function dialog(title: string): Promise<HTMLElement> {
  flushSync();
  await tick();
  flushSync();
  const match = openDialog(title);
  if (!match) throw new Error(`no open dialog titled "${title}"`);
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

/** The category list, when it shows. */
function shownList(settings: HTMLElement): HTMLElement | undefined {
  flushSync();
  const list = settings.querySelector<HTMLElement>(".hp-settings-layout-list");
  return list && !list.hidden ? list : undefined;
}

/** The page's name, as its `aria-labelledby` reads it out. */
function pageName(page: HTMLElement): string | undefined {
  return document
    .getElementById(page.getAttribute("aria-labelledby") ?? "")
    ?.textContent?.trim();
}

/** Something only each page shows: its content came along. */
const CONTENT: Record<string, (page: HTMLElement) => boolean> = {
  Account: (page) =>
    page.textContent?.includes("Signing out returns this browser") ?? false,
  Machines: (page) => page.textContent?.includes("Pair a machine") ?? false,
  Projects: (page) => page.textContent?.includes("Hidden projects") ?? false,
  "New sessions": (page) =>
    page.textContent?.includes("Default approval mode") ?? false,
  Chat: (page) => page.textContent?.includes("Timestamps") ?? false,
  About: (page) =>
    page.textContent?.includes("How your data is protected") ?? false,
};

test("Settings opens at its category list; each category opens as its own page and Back returns to the list", async () => {
  const { root, history } = workspace();
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  expect(history.position()).toBe(1);
  expect(settingsCategories(settings)).toEqual([
    "Account",
    "Machines",
    "Projects",
    "New sessions",
    "Chat",
    "About",
  ]);
  // The list alone: no page is mounted until a row opens one.
  expect(shownSettingsPage(settings)).toBeUndefined();

  for (const label of settingsCategories(settings)) {
    const page = openSettingsPage(settings, label);
    expect(pageName(page)).toBe(label);
    expect([label, CONTENT[label]?.(page)]).toEqual([label, true]);
    // One page at a time, and Android back has an entry to pop.
    expect(shownList(settings)).toBeUndefined();
    expect(history.position()).toBe(2);

    settingsBack(settings);
    history.flush();
    expect(shownSettingsPage(settings)).toBeUndefined();
    expect(shownList(settings)).toBeDefined();
    expect(history.position()).toBe(1);
  }
});

test("on a phone, back from a page returns to the list, and the next back closes Settings", async () => {
  const { root, history } = workspace();
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Chat");

  pressBack(history);
  expect(openDialog("Settings")).toBe(settings);
  expect(shownSettingsPage(settings)).toBeUndefined();
  expect(shownList(settings)).toBeDefined();
  expect(history.position()).toBe(1);

  pressBack(history);
  expect(openDialog("Settings")).toBeUndefined();
  expect(history.position()).toBe(0);
  expect(history.leftApp).toBe(false);
});

test("closing Settings from an open page leaves history balanced, and Settings reopens at the list", async () => {
  const { root, history } = workspace();
  buttonNamed(root, "Settings").click();
  let settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");
  expect(history.position()).toBe(2);

  buttonNamed(settings, "Close settings").click();
  history.flush();
  expect(openDialog("Settings")).toBeUndefined();
  expect(history.position()).toBe(0);

  buttonNamed(root, "Settings").click();
  settings = await dialog("Settings");
  expect(shownSettingsPage(settings)).toBeUndefined();
  expect(shownList(settings)).toBeDefined();
  expect(history.position()).toBe(1);
});

test("Pair a machine on a phone opens Settings at Machines, and back returns to the list", async () => {
  const { root, history } = workspace({ onSignOut: undefined }, []);
  buttonNamed(root, "Pair a machine").click();
  const settings = await dialog("Settings");
  const page = shownSettingsPage(settings);
  if (!page) throw new Error("Settings opened without a page");
  expect(pageName(page)).toBe("Machines");
  expect(document.activeElement?.closest(".pair-code")).not.toBeNull();
  expect(history.position()).toBe(2);

  pressBack(history);
  expect(shownSettingsPage(settings)).toBeUndefined();
  expect(shownList(settings)).toBeDefined();
  expect(history.position()).toBe(1);
});

/** Run `body` with every element as wide as a desktop dialog's body. */
async function sideBySide(body: () => Promise<void>): Promise<void> {
  const own = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 832,
  });
  try {
    await body();
  } finally {
    if (own) Object.defineProperty(HTMLElement.prototype, "clientWidth", own);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  }
}

test("side by side, the list stays beside the open page, and a page holds no history entry", async () => {
  await sideBySide(async () => {
    const { root, history } = workspace();
    buttonNamed(root, "Settings").click();
    const settings = await dialog("Settings");
    // The first category shows beside the list.
    const first = shownSettingsPage(settings);
    if (!first) throw new Error("no page beside the list");
    expect(pageName(first)).toBe("Account");
    expect(shownList(settings)).toBeDefined();

    buttonNamed(settings, "Chat").click();
    const chat = shownSettingsPage(settings);
    if (!chat) throw new Error("Chat did not open");
    expect(pageName(chat)).toBe("Chat");
    expect(shownList(settings)).toBeDefined();
    expect(history.position()).toBe(1);

    // Back closes Settings at once: there is no page entry to pop first.
    pressBack(history);
    expect(openDialog("Settings")).toBeUndefined();
    expect(history.position()).toBe(0);
  });
});

test("side by side, Pair a machine opens Machines and leaves only Settings' own entry", async () => {
  await sideBySide(async () => {
    const { root, history } = workspace({}, []);
    buttonNamed(root, "Pair a machine").click();
    const settings = await dialog("Settings");
    // Until the layout measures, it counts as narrow; the page's entry it
    // took then is gone once the layout shows side by side.
    history.flush();
    const page = shownSettingsPage(settings);
    if (!page) throw new Error("Settings opened without a page");
    expect(pageName(page)).toBe("Machines");
    expect(shownList(settings)).toBeDefined();
    expect(history.position()).toBe(1);

    pressBack(history);
    expect(openDialog("Settings")).toBeUndefined();
    expect(history.position()).toBe(0);
  });
});

/** Resolves once `holds()`, checked again after every change under `scope`. */
function until(scope: Node, holds: () => boolean): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = (): void => {
    if (!holds()) return;
    observer.disconnect();
    resolve();
  };
  const observer = new MutationObserver(check);
  observer.observe(scope, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  check();
  return promise;
}

test("forgetting the last machine on the Machines page leaves focus on the page's title", async () => {
  const paired = new Map([["retired", "Old laptop"]]);
  let redraw = (): void => {};
  const { root, draw } = workspace(
    {
      onForgetMachine: async (machineId) => {
        paired.delete(machineId);
        redraw();
        return true;
      },
      pairedMachines: () => new Map(paired),
    },
    [],
  );
  redraw = draw;
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  const page = openSettingsPage(settings, "Machines");
  buttonNamed(page, "Forget Old laptop on this device").click();
  flushSync();
  buttonNamed(page, "Forget machine").click();
  // The row goes; the status line still names the machine.
  await until(
    page,
    () => page.querySelector('ul[aria-label="Machines"]') === null,
  );
  const title = page.querySelector(".hp-settings-layout-title");
  expect(title?.textContent).toBe("Machines");
  expect(document.activeElement).toBe(title);
});

/**
 * The workspace's dialogs as `WorkspaceShell` builds them, over the real
 * session history and a fake browser history; `mounted` also draws them.
 * The test DOM measures no width, so the layout's form changes are made
 * through the setter its `bind:stacked` calls.
 */
function dialogs(
  overrides: (nav: SessionHistory) => Partial<ControlHandlers> = () => ({}),
  mounted = false,
) {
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
    ...overrides(nav),
  };
  const workspace = new WorkspaceDialogs(
    handlers,
    { subscribe: () => () => {} },
    new ComposerPreferences(),
    new ChatPreferences(),
  );
  if (mounted)
    mount(DialogHost, { target: document.body, props: workspace.host });
  return { workspace, history, nav, pages: workspace.host.settingsPages };
}

test("a page that turns stacked under About takes its entry once About closes, so back closes About first", () => {
  const { workspace, history, pages } = dialogs();
  // Settings is open side by side at its About page, and About opens over it.
  workspace.openSettings();
  pages.stacked = false;
  pages.value = "about";
  workspace.host.about.show();
  expect(history.position()).toBe(2);

  // The window narrows under About: one page at a time now.
  pages.stacked = true;
  expect(history.position()).toBe(2);

  pressBack(history);
  expect(workspace.host.about.open).toBe(false);
  expect(pages.value).toBe("about");
  expect(history.position()).toBe(2);

  pressBack(history);
  expect(pages.value).toBe("");
  expect(history.position()).toBe(1);

  pressBack(history);
  expect(workspace.host.settings.open).toBe(false);
  expect(history.position()).toBe(0);
});

test("a page that turns stacked while a pair from Machines runs takes its entry once the pair settles", () => {
  const { workspace, history, nav, pages } = dialogs();
  // Settings side by side at Machines; a pair starts there, and its prompt
  // stacks its own entry on Settings (main.ts's PairPrompt).
  workspace.openSettings();
  pages.stacked = false;
  pages.value = "machines";
  pages.pairing(true);
  const prompt = nav.overlay(() => {});
  expect(history.position()).toBe(2);

  // The window narrows while the prompt is up.
  pages.stacked = true;
  expect(history.position()).toBe(2);

  // The pair settles: its prompt closes, then the page takes its entry.
  prompt.dismiss();
  pages.pairing(false);
  history.flush();
  expect(history.position()).toBe(2);

  pressBack(history);
  expect(pages.value).toBe("");
  expect(workspace.host.settings.open).toBe(true);
  expect(history.position()).toBe(1);
});

test("a pair started on the Machines page keeps a page entry from landing above its prompt", async () => {
  const prompt = Promise.withResolvers<boolean>();
  const { workspace, history, pages } = dialogs(
    (nav) => ({
      // As main.ts does: the pairing prompt stacks its own entry on Settings.
      onPair: async () => {
        const entry = nav.overlay(() => prompt.resolve(false));
        const paired = await prompt.promise;
        entry.dismiss();
        return paired;
      },
    }),
    true,
  );
  workspace.openSettings("pair");
  const settings = await dialog("Settings");
  expect(history.position()).toBe(2);
  const page = shownSettingsPage(settings);
  const code = page?.querySelector<HTMLInputElement>("input");
  if (!page || !code)
    throw new Error("Settings opened without the pairing code");
  code.value = "ABCD-2345";
  code.dispatchEvent(new Event("input", { bubbles: true }));
  code.form?.requestSubmit();
  flushSync();
  expect(code.form?.hasAttribute("aria-busy")).toBe(true);
  expect(history.position()).toBe(3);

  // The layout goes side by side and back to one page at a time under the prompt.
  pages.stacked = false;
  history.flush();
  pages.stacked = true;
  history.flush();
  expect(history.position()).toBe(2);

  // The pair settles: its prompt closes, then the page takes its entry again.
  prompt.resolve(true);
  // The form drops aria-busy as the pair settles.
  await until(page, () => !code.form?.hasAttribute("aria-busy"));
  expect(code.value).toBe("");
  history.flush();
  expect(history.position()).toBe(2);
  pressBack(history);
  expect(pages.value).toBe("");
  expect(history.position()).toBe(1);
});
