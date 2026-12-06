import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { RecentPrompts } from "../src/core/recent-prompts";
import type { MachineNode } from "../src/core/session-tree";
import {
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { renderSessionView, unmountApps } from "./fixtures/workspace";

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
  localStorage.clear();
});

const SESSION: SessionMeta = {
  id: "a",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "a",
  pid: 1,
  startedAt: 1,
};

const TREE: MachineNode[] = [
  {
    machineId: "desk",
    label: "desk",
    projects: [{ project: "alpha", sessions: [SESSION] }],
  },
];

function handlers(prompts: string[] = []): ControlHandlers {
  return {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss() {} }),
    onPrompt: async (text) => {
      prompts.push(text);
      return true;
    },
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

/** A transcript whose turn is running, so the composer is busy. */
function busy(): TranscriptState {
  const state = emptyTranscript();
  reduceTranscript(state, {
    t: "state",
    sessionId: SESSION.id,
    model: "m",
    streaming: true,
    title: "a",
  });
  return state;
}

function open(
  transcript: TranscriptState = emptyTranscript(),
  root: HTMLElement = document.createElement("div"),
  control: ControlHandlers = handlers(),
): HTMLElement {
  if (!root.isConnected) document.body.append(root);
  renderSessionView(
    root,
    SESSION,
    transcript,
    control,
    [],
    { models: [], roles: [] },
    { tree: TREE, sessionPulse: () => null, orbState: () => null },
  );
  return root;
}

function find<T extends Element>(root: ParentNode, selector: string): T {
  flushSync();
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`no ${selector}`);
  return node;
}

const SEND_LABELS = ["Send", "Queue", "Steer", "Sending…", "Uploading…"];

const input = (root: HTMLElement) =>
  find<HTMLTextAreaElement>(root, 'textarea[aria-label="Message OMP"]');
const send = (root: HTMLElement): HTMLButtonElement => {
  const node = [
    ...find(root, '[aria-label="Message composer"]').querySelectorAll("button"),
  ].find((each) => SEND_LABELS.includes(each.textContent?.trim() ?? ""));
  if (!node) throw new Error("no Send");
  return node;
};
/** The open send options menu, portalled to the body; null while it is closed. */
const menu = (): HTMLElement | null => {
  flushSync();
  return document.querySelector<HTMLElement>(
    '[role="menu"][aria-label="Send options"]',
  );
};
/** The open + menu ("Message options"); null while it is closed. */
const optionsMenu = (): HTMLElement | null => {
  flushSync();
  return document.querySelector<HTMLElement>(
    '[role="menu"][aria-label="Message options"]',
  );
};
/** The expanded Recent list; null while it is collapsed or the menu closed. */
const list = (): HTMLElement | null =>
  menu()?.querySelector<HTMLElement>(
    '[role="group"][aria-label="Recent prompts"]',
  ) ?? null;
const items = () => [
  ...(list()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
];
/** The open menu's item that reads `text`. */
const action = (text: string): HTMLElement | undefined =>
  [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find(
    (node) => node.textContent?.trim() === text,
  );
const interrupt = (root: ParentNode): HTMLButtonElement | null => {
  flushSync();
  return root.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
};

/** Wait out Hardpoint's first-open ticks: a Menu's content mounts closed,
 *  then `ready` is set one tick later, then Bits UI sees the menu open on
 *  the update that follows. */
async function menuOpened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

function type(field: HTMLTextAreaElement, text: string): void {
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function seed(...prompts: string[]): void {
  const recent = new RecentPrompts(localStorage);
  for (const prompt of prompts.toReversed()) recent.add(prompt);
}

test("a sent prompt is listed when the empty composer's Send is tapped", async () => {
  const prompts: string[] = [];
  const root = open(undefined, undefined, handlers(prompts));
  type(input(root), "  rewrite the parser  ");
  send(root).click();
  // The send settles a few microtasks after the handler resolves.
  for (let turn = 0; turn < 20 && input(root).value !== ""; turn++)
    await Promise.resolve();
  expect(prompts).toEqual(["rewrite the parser"]);

  expect(send(root).disabled).toBe(false);
  send(root).click();
  await menuOpened();
  expect(menu() === null).toBe(false);
  expect(list() === null).toBe(false);
  expect(items().map((item) => item.title)).toEqual(["rewrite the parser"]);
});

test("tapping a recent prompt fills an empty composer and closes the menu", async () => {
  seed("newest", "older");
  const root = open();
  send(root).click();
  await menuOpened();
  const older = items().find((item) => item.title === "older");
  if (!older) throw new Error("older is not listed");
  older.click();
  expect(input(root).value).toBe("older");
  expect(menu() === null).toBe(true);
  expect(document.activeElement === input(root)).toBe(true);
  expect(input(root).selectionStart).toBe("older".length);
});

test("a recent prompt goes after a draft already typed, which is kept", async () => {
  seed("run the tests");
  const root = open();
  type(input(root), "fix the bug  \n");
  send(root).dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  await menuOpened();
  expect(menu() === null).toBe(false);
  items()[0]?.click();
  expect(input(root).value).toBe("fix the bug\n\nrun the tests");
  expect(input(root).selectionStart).toBe(input(root).value.length);
});

test("idle with an empty composer, Send opens only Recent when this device has recents", async () => {
  seed("deploy");
  const root = open();
  expect(send(root).disabled).toBe(false);
  send(root).click();
  await menuOpened();
  expect(menu() === null).toBe(false);
  for (const name of ["Steer", "Queue", "Aside"])
    expect(action(name) === undefined).toBe(true);
  expect(items().length).toBe(1);
});

test("idle with an empty composer and no recents, Send stays disabled and the menu shut", () => {
  const root = open();
  expect(send(root).disabled).toBe(true);
  send(root).dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  expect(menu() === null).toBe(true);
});

test("busy, the menu keeps its actions and the arrow keys reach Recent and its list", async () => {
  seed("first", "second");
  const root = open(busy());
  send(root).dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  await menuOpened();
  const shown = menu();
  if (!shown) throw new Error("the menu is closed");
  expect(interrupt(root) === null).toBe(false);
  expect(interrupt(shown) === null).toBe(true);
  expect(list() === null).toBe(true);

  const recent = action("Recent");
  if (!recent) throw new Error("no Recent");
  const key = (name: string) => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true }),
    );
    flushSync();
  };
  key("End");
  expect(document.activeElement === recent).toBe(true);
  recent.click();
  flushSync();
  expect(recent.getAttribute("aria-expanded")).toBe("true");
  key("ArrowDown");
  expect(document.activeElement === items()[0]).toBe(true);
  key("End");
  expect(document.activeElement === items()[1]).toBe(true);

  // The turn ends with the menu open: it stays, now with Recent alone.
  open(emptyTranscript(), root);
  expect(menu() === shown).toBe(true);
  expect(interrupt(root) === null).toBe(true);
});

test("the + menu holds Recent folded, and a prompt picked there fills the input", async () => {
  seed("newest", "older");
  const root = open();
  // Send opens its options with Recent expanded; the + menu folds it again.
  send(root).click();
  await menuOpened();
  expect(list() === null).toBe(false);
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await menuOpened();
  expect(menu() === null).toBe(true);

  find<HTMLButtonElement>(root, 'button[aria-label="Message options"]').click();
  await menuOpened();
  const shown = optionsMenu();
  if (!shown) throw new Error("the + menu is closed");
  const group = () =>
    shown.querySelector<HTMLElement>(
      '[role="group"][aria-label="Recent prompts"]',
    );
  expect(group() === null).toBe(true);

  const recent = [
    ...shown.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent?.trim() === "Recent");
  if (!recent) throw new Error("no Recent in the + menu");
  recent.click();
  flushSync();
  const older = [
    ...(group()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
  ].find((item) => item.title === "older");
  if (!older) throw new Error("older is not listed");
  older.click();
  expect(input(root).value).toBe("older");
  expect(optionsMenu() === null).toBe(true);
  expect(document.activeElement === input(root)).toBe(true);
});

test("the send options give focus back to Send on Escape, and Tab moves on from Send as from a menu button", async () => {
  seed("deploy");
  const root = open(busy());
  // The next control after Send in the page's tab order.
  const next = document.createElement("button");
  next.textContent = "Next";
  root.after(next);
  const openFromSend = async (): Promise<void> => {
    send(root).dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await menuOpened();
    const shown = menu();
    if (!shown) throw new Error("the menu is closed");
    expect(shown.contains(document.activeElement)).toBe(true);
  };
  const press = async (key: string): Promise<void> => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    await menuOpened();
  };

  await openFromSend();
  await press("Escape");
  expect(menu() === null).toBe(true);
  expect(document.activeElement === send(root)).toBe(true);

  await openFromSend();
  await press("Tab");
  expect(menu() === null).toBe(true);
  expect(document.activeElement === next).toBe(true);
});
