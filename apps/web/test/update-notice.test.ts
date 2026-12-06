import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { InteractionFrame, SessionMeta } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { AppStore } from "../src/core/store";
import { emptyTranscript } from "../src/core/transcript";
import {
  type HistoryStorage,
  type MarkerStorage,
  UPDATE_HISTORY_KEY,
  UPDATE_RELOADED_KEY,
  decideUpdateAction,
  readUpdateHistory,
} from "../src/core/update-policy";
import type { ControlHandlers } from "../src/ui/handlers";
import { UpdateReload } from "../src/ui/notices/update-reload.svelte";
import { mountMessages, statusText } from "./app-messages";
import { unregisterDom } from "./fixtures/dom";
import {
  buttonNamed,
  hasUnsentDraft,
  mountWorkspace,
  renderSessionView,
  unmountApps,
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
  page?.end();
  page = undefined;
  document.body.replaceChildren();
});

/** Stands in for `sessionStorage`, which survives the reload in one tab. */
class TabStorage implements MarkerStorage {
  readonly #items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#items.set(key, value);
  }
  removeItem(key: string): void {
    this.#items.delete(key);
  }
}

/** The current page load's toast. */
let page: { end(): void } | undefined;

/**
 * One page load: a fresh body holding only this load's toast, as
 * main.ts mounts it; the last load's toast goes with its page. `history`
 * stands in for `localStorage`, which outlives the tab.
 */
function load(
  storage: MarkerStorage,
  reload: () => void = () => {},
  history: HistoryStorage = new TabStorage(),
  now: () => number = () => 0,
) {
  page?.end();
  document.body.replaceChildren();
  const update = new UpdateReload({ storage, history, reload, now });
  page = mountMessages();
  return update;
}

test("an update reloads at once until the user touches the page, then waits for it to hide; a draft, a passkey prompt or page-only work always asks", () => {
  const clear = { hasDraft: false, passkeyOpen: false, busy: false };
  for (const hidden of [false, true])
    for (const interacted of [false, true]) {
      const page = { ...clear, hidden, interacted };
      // Unseen, or not yet touched since it came on screen: nothing to lose.
      // Visible and in use: the reload waits for the next hide.
      expect(decideUpdateAction(page)).toBe(
        !hidden && interacted ? "defer" : "reload",
      );
      // A draft, an open passkey prompt (its sign-in would fail), or a
      // control frame held or awaiting its ack, an unconfirmed prompt or an
      // upload under way would be lost with the page, hidden or not.
      expect(decideUpdateAction({ ...page, hasDraft: true })).toBe("prompt");
      expect(decideUpdateAction({ ...page, passkeyOpen: true })).toBe("prompt");
      expect(decideUpdateAction({ ...page, busy: true })).toBe("prompt");
    }
});

test("a held update, deferred or kept for a draft, neither reloads nor says anything and stays waiting; the page hiding later reloads it", () => {
  const storage = new TabStorage();
  let reloads = 0;
  const update = load(storage, () => {
    reloads += 1;
  });
  expect(update.waiting).toBe(false);
  update.apply("defer");
  flushSync();
  expect(reloads).toBe(0);
  expect(update.waiting).toBe(true);
  expect(statusText()).toBe("");

  // Hidden with a draft by then: held, not forced.
  update.apply("prompt");
  flushSync();
  expect(reloads).toBe(0);
  expect(update.waiting).toBe(true);
  expect(statusText()).toBe("");

  // Hidden again with nothing to lose: it reloads, and the next load says so.
  update.apply("reload");
  expect(reloads).toBe(1);
  expect(storage.getItem(UPDATE_RELOADED_KEY)).toBe("1");
});

test("the load after an update reload names the new build once and consumes the marker", () => {
  const storage = new TabStorage();
  let reloads = 0;
  load(storage, () => {
    reloads += 1;
  }).apply("reload");
  expect(reloads).toBe(1);

  load(storage).announce("abc1234");
  expect(statusText()).toContain("abc1234");
  expect(storage.getItem(UPDATE_RELOADED_KEY)).toBeNull();

  // A later reload in the same tab (not an update) says nothing.
  load(storage).announce("abc1234");
  expect(statusText()).toBe("");
});

test("a plain load with no marker shows nothing", () => {
  load(new TabStorage()).announce("abc1234");
  expect(statusText()).toBe("");
});

test("a held update, deferred or kept for a draft, shows Update now in the rail and nothing else, with or without a session open; it reloads", () => {
  // Registered at happy-dom's default width: the panes sit side by side.
  expect(window.innerWidth).toBeGreaterThanOrEqual(900);
  for (const action of ["defer", "prompt"] as const) {
    const storage = new TabStorage();
    let reloads = 0;
    const update = load(storage, () => {
      reloads += 1;
    });
    const store = new AppStore();
    store.setMachineList(["tower"]);
    store.applyFrame("tower", {
      t: "sessions",
      sessions: [session("a"), session("b")],
    });
    const { root } = mountWorkspace(
      store,
      { ...handlers, onSelect: (id) => store.select(id) },
      { update },
    );
    const rail = workspaceRail(root);
    expect(() => buttonNamed(rail, "Update now")).toThrow();

    update.apply(action);
    expect(statusText()).toBe("");
    expect(buttonNamed(rail, "Update now")).toBeDefined();
    store.select("a");
    flushSync();
    expect(statusText()).toBe("");
    expect(reloads).toBe(0);

    buttonNamed(rail, "Update now").click();
    expect(reloads).toBe(1);
    expect(storage.getItem(UPDATE_RELOADED_KEY)).toBe("1");
  }
});

test("each update is recorded newest first and the latest ten outlast reloads; a plain reload records none", () => {
  const tab = new TabStorage();
  const device = new TabStorage();
  const start = Date.UTC(2026, 8, 23, 9, 0);
  for (let n = 1; n <= 12; n += 1) {
    load(tab, () => {}, device).apply("reload");
    load(
      tab,
      () => {},
      device,
      () => start + n * 60_000,
    ).announce(`b${n}`);
  }
  load(
    tab,
    () => {},
    device,
    () => start + 13 * 60_000,
  ).announce("b12");

  const history = readUpdateHistory(device);
  expect(history.map(({ sha }) => sha)).toEqual([
    "b12",
    "b11",
    "b10",
    "b9",
    "b8",
    "b7",
    "b6",
    "b5",
    "b4",
    "b3",
  ]);
  expect(history[0]?.at).toBe(start + 12 * 60_000);
});

test("a malformed update record is dropped on its own; unreadable history is empty", () => {
  const device = new TabStorage();
  device.setItem(
    UPDATE_HISTORY_KEY,
    JSON.stringify([{ sha: "abc1234", at: 5 }, { sha: 7 }, "junk"]),
  );
  expect(readUpdateHistory(device)).toEqual([{ sha: "abc1234", at: 5 }]);
  device.setItem(UPDATE_HISTORY_KEY, "{not json");
  expect(readUpdateHistory(device)).toEqual([]);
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
};

function mount(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  return root;
}

function textarea(root: HTMLElement, selector: string): HTMLTextAreaElement {
  const node = root.querySelector<HTMLTextAreaElement>(selector);
  if (!node) throw new Error(`no ${selector}`);
  return node;
}

test("composer text is a draft, whitespace is not, and it counts from a session in the background", () => {
  const root = mount();
  expect(hasUnsentDraft(root)).toBe(false);
  renderSessionView(root, session("a"), emptyTranscript(), handlers);
  const input = textarea(root, 'textarea[aria-label="Message OMP"]');
  input.value = "  \n\t ";
  expect(hasUnsentDraft(root)).toBe(false);
  input.value = "fix the flaky test";
  expect(hasUnsentDraft(root)).toBe(true);

  renderSessionView(root, session("b"), emptyTranscript(), handlers);
  expect(hasUnsentDraft(root)).toBe(true);
});

test("an attached image is a draft", () => {
  const root = mount();
  renderSessionView(root, session("a"), emptyTranscript(), handlers);
  const picker = root.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("no attachment picker");
  Object.defineProperty(picker, "files", {
    value: [new File(["png"], "shot.png", { type: "image/png" })],
    configurable: true,
  });
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  expect(hasUnsentDraft(root)).toBe(true);
});

test("an answer typed into a pending question is a draft", () => {
  const ask: InteractionFrame = {
    t: "interaction",
    sessionId: "a",
    id: "q1",
    payload: { kind: "ask", questions: [{ question: "Which branch?" }] },
  };
  const root = mount();
  renderSessionView(root, session("a"), emptyTranscript(), handlers, [ask]);
  const answer = textarea(root, ".question-input");
  answer.value = "   ";
  expect(hasUnsentDraft(root)).toBe(false);
  answer.value = "main";
  expect(hasUnsentDraft(root)).toBe(true);
});
