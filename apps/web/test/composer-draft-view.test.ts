import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { COMPOSER_DRAFTS_KEY } from "../src/core/composer-drafts";
import type { MachineNode } from "../src/core/session-tree";
import { emptyTranscript } from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import {
  hasUnsentDraft,
  renderSessionView,
  unmountApps,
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
  localStorage.clear();
  Reflect.deleteProperty(document, "visibilityState");
});

function session(id: string): SessionMeta {
  return {
    id,
    cwd: "/p/alpha",
    project: "alpha",
    model: "host/model",
    title: id,
    pid: 1,
    startedAt: 1,
  };
}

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

/** Two machines; each lists the sessions named for it. */
function tree(desk: string[], laptop: string[] = []): MachineNode[] {
  const machine = (machineId: string, ids: string[]): MachineNode => ({
    machineId,
    label: machineId,
    projects: [{ project: "alpha", sessions: ids.map(session) }],
  });
  return [machine("desk", desk), machine("laptop", laptop)];
}

/**
 * One page load showing `id`: a new root gets a new workspace, so nothing
 * but `localStorage` carries over from an earlier load.
 */
function open(
  id: string,
  machines: MachineNode[],
  root: HTMLElement = document.createElement("div"),
  control: ControlHandlers = handlers(),
): HTMLElement {
  if (!root.isConnected) document.body.append(root);
  renderSessionView(
    root,
    session(id),
    emptyTranscript(),
    control,
    [],
    { models: [], roles: [] },
    { tree: machines, sessionPulse: () => null, orbState: () => null },
  );
  return root;
}

function composer(root: HTMLElement, id: string): HTMLTextAreaElement {
  const input = root.querySelector<HTMLTextAreaElement>(
    `textarea[aria-label="Message OMP"][data-session-id="${id}"]`,
  );
  if (!input) throw new Error(`no composer for ${id}`);
  return input;
}

function type(input: HTMLTextAreaElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function hidePage(): void {
  Object.defineProperty(document, "visibilityState", {
    value: "hidden",
    configurable: true,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

test("text typed before the page is hidden comes back in the next load, only in its own session", () => {
  const first = open("a", tree(["a", "b"]));
  type(composer(first, "a"), "rewrite the parser\nthen run the tests");
  hidePage();

  // A reload: a fresh workspace, views and draft store.
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "visibilityState");
  const second = open("a", tree(["a", "b"]));
  expect(composer(second, "a").value).toBe(
    "rewrite the parser\nthen run the tests",
  );
  open("b", tree(["a", "b"]), second);
  expect(composer(second, "b").value).toBe("");
  // The same session id on another machine is another session.
  expect(composer(open("a", tree([], ["a"])), "a").value).toBe("");
});

test("sending clears the saved draft", async () => {
  const prompts: string[] = [];
  const root = open("a", tree(["a"]), undefined, handlers(prompts));
  const input = composer(root, "a");
  type(input, "ship it");
  hidePage();
  expect(localStorage.getItem(COMPOSER_DRAFTS_KEY)).not.toBeNull();

  // Svelte draws the typed text's Send state on its next flush.
  flushSync();
  [...root.querySelectorAll("button")]
    .find((node) => node.textContent?.trim() === "Send")
    ?.click();
  // The send settles a few microtasks after the handler resolves.
  for (let turn = 0; turn < 20 && input.value !== ""; turn++)
    await Promise.resolve();
  expect(prompts).toEqual(["ship it"]);
  expect(input.value).toBe("");
  expect(localStorage.getItem(COMPOSER_DRAFTS_KEY)).toBeNull();
  expect(composer(open("a", tree(["a"])), "a").value).toBe("");
});

test("a tab with an empty composer for the same session does not delete the draft another tab saved", () => {
  // Two workspaces share one localStorage, like two tabs of the app.
  const idle = open("a", tree(["a"]));
  const writing = open("a", tree(["a"]));
  type(composer(writing, "a"), "only in the writing tab");
  // The writing tab saves first; then the idle tab goes to the background.
  expect(hasUnsentDraft(writing)).toBe(false);
  hidePage();
  expect(hasUnsentDraft(idle)).toBe(false);
  expect(composer(open("a", tree(["a"])), "a").value).toBe(
    "only in the writing tab",
  );
});

test("saved text no longer holds back an update reload; text storage refused still does", () => {
  const root = open("a", tree(["a"]));
  type(composer(root, "a"), "a long prompt");
  // The guard saves pending text first, so a reload right now keeps it.
  expect(hasUnsentDraft(root)).toBe(false);
  expect(composer(open("a", tree(["a"])), "a").value).toBe("a long prompt");

  // A full or denied storage: every write throws.
  const real = window.localStorage;
  Object.defineProperty(window, "localStorage", {
    value: {
      getItem: (key: string) => real.getItem(key),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("QuotaExceededError");
      },
    },
    configurable: true,
  });
  try {
    type(composer(root, "a"), "a longer prompt");
    expect(hasUnsentDraft(root)).toBe(true);
  } finally {
    Object.defineProperty(window, "localStorage", {
      value: real,
      configurable: true,
    });
  }
});

test("a corrupt stored value leaves the composer empty and the next save replaces it", () => {
  localStorage.setItem(COMPOSER_DRAFTS_KEY, "{not json");
  const root = open("a", tree(["a"]));
  expect(composer(root, "a").value).toBe("");
  type(composer(root, "a"), "fresh start");
  hidePage();
  expect(composer(open("a", tree(["a"])), "a").value).toBe("fresh start");
});
