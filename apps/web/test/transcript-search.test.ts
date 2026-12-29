import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta, UplinkFrame } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";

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
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => localStorage.clear());
afterEach(() => {
  disposeViews();
  document.body.replaceChildren();
});

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "s1",
  pid: 1,
  startedAt: 1,
};

function msg(msgId: string, role: string, text: string): UplinkFrame {
  return { t: "msg", sessionId: "s1", phase: "end", msgId, role, text };
}

function tool(
  callId: string,
  preview: string,
  name = "bash",
  title?: string,
): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId,
    name,
    status: "ok",
    preview,
    title,
  };
}

/** A session view on screen with its search bar's controls; `closes` holds
 *  each open overlay's close, as the app's history would run it on back.
 *  `schedule` takes the typing pause's timer; without it the search runs at
 *  once. */
function mount(schedule?: ControlHandlers["schedule"]) {
  const closes: (() => void)[] = [];
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: (close) => {
      closes.push(close);
      return { dismiss: () => {} };
    },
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
    ...(schedule === undefined ? {} : { schedule }),
  };
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  const transcript: TranscriptState = emptyTranscript();
  // The header is a Svelte island: flush so its toggle shows each redraw.
  const draw = (...frames: UplinkFrame[]): void => {
    for (const frame of frames) reduceTranscript(transcript, frame);
    view.update(META, transcript, handlers, [], { models: [], roles: [] });
    flushSync();
  };
  const find = <T extends Element>(selector: string, type: new () => T): T => {
    const node = view.node.querySelector(selector);
    if (!(node instanceof type)) throw new Error(`no ${selector}`);
    return node;
  };
  const named = (label: string): HTMLButtonElement => {
    const node = [...view.node.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === label || b.textContent === label,
    );
    if (!node) throw new Error(`no ${label} button`);
    return node;
  };
  const toggle = named("Search this conversation");
  const bar = find(".session-search", HTMLDivElement);
  const input = find(".session-search-input", HTMLInputElement);
  const count = find(".session-search-count", HTMLSpanElement);
  const older = named("Older match");
  const newer = named("Newer match");
  const type = (query: string): void => {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = (name: string, shiftKey = false): void => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true }),
    );
  };
  const current = (): Element | null =>
    view.node.querySelector(".search-current");
  return {
    view,
    draw,
    closes,
    toggle,
    bar,
    input,
    count,
    older,
    newer,
    close: named("Close search"),
    type,
    key,
    current,
  };
}

test("the Search button opens the bar, focused, and back closes it", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "hello"));
  expect(ui.bar.hidden).toBe(true);
  expect(ui.toggle.getAttribute("aria-controls")).toBe(ui.bar.id);

  ui.toggle.click();
  flushSync();
  expect(ui.bar.hidden).toBe(false);
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(ui.input);
  expect(ui.closes).toHaveLength(1);

  ui.closes[0]?.();
  flushSync();
  expect(ui.bar.hidden).toBe(true);
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("false");
});

test("matches count across a user message, markdown bold and a tool preview, but never labels or summaries", () => {
  const ui = mount();
  ui.draw(
    msg("u1", "user", "find the needle"),
    msg("a1", "assistant", "a **nee**dle, then a needle"),
    tool("c1", "needle in the output", "needle", "needle title"),
  );
  ui.toggle.click();
  ui.type("needle");
  // One in the prompt, two in the reply (one through the bold), one in the
  // preview; the card's name and title are not the reader's text.
  expect(ui.count.textContent).toBe("4 of 4");

  ui.type("title");
  expect(ui.count.textContent).toBe("No matches");
});

test("Older and Newer step through the matches, wrapping, and the count follows", () => {
  const ui = mount();
  ui.draw(
    msg("u1", "user", "one cat"),
    msg("a1", "assistant", "two cat"),
    msg("u2", "user", "three cat"),
  );
  ui.toggle.click();
  ui.type("CAT");
  expect(ui.count.textContent).toBe("3 of 3");

  ui.newer.click();
  expect(ui.count.textContent).toBe("1 of 3");
  ui.older.click();
  expect(ui.count.textContent).toBe("3 of 3");
  ui.key("Enter");
  expect(ui.count.textContent).toBe("2 of 3");
  expect(ui.current()?.textContent).toContain("two cat");
  ui.key("Enter", true);
  expect(ui.count.textContent).toBe("3 of 3");
});

test("a match inside a closed tool card opens the card, and a redraw keeps it open", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "run it"), tool("c1", "the secret value"));
  const card = ui.view.node.querySelector("details.tool-card");
  if (!(card instanceof HTMLDetailsElement)) throw new Error("no card");
  expect(card.open).toBe(false);

  ui.toggle.click();
  ui.type("secret");
  expect(ui.count.textContent).toBe("1 of 1");
  expect(card.open).toBe(true);

  ui.draw(msg("a1", "assistant", "done"));
  expect(card.open).toBe(true);
});

test("a card opened for an earlier match folds again when the match moves on; the last one stays open after closing", () => {
  const ui = mount();
  ui.draw(
    tool("c1", "the bear"),
    msg("u1", "user", "next"),
    tool("c2", "a bee"),
  );
  const [first, second] = [
    ...ui.view.node.querySelectorAll("details.tool-card"),
  ];
  if (
    !(first instanceof HTMLDetailsElement) ||
    !(second instanceof HTMLDetailsElement)
  )
    throw new Error("no cards");
  ui.toggle.click();
  // Typing moves the newest match from card to card.
  ui.type("be");
  expect(second.open).toBe(true);
  ui.type("bea");
  expect(first.open).toBe(true);
  expect(second.open).toBe(false);

  ui.close.click();
  expect(first.open).toBe(true);
  ui.draw(msg("a1", "assistant", "done"));
  expect(first.open).toBe(true);
});

test("a card the reader toggled after the search opened it stays as they left it", () => {
  const ui = mount();
  ui.draw(
    tool("c1", "the bear"),
    msg("u1", "user", "next"),
    tool("c2", "a bee"),
  );
  const second = ui.view.node.querySelectorAll("details.tool-card")[1];
  if (!(second instanceof HTMLDetailsElement)) throw new Error("no card");
  ui.toggle.click();
  ui.type("be");
  expect(second.open).toBe(true);
  // The reader closes and reopens it: their choice now.
  const summary = second.querySelector("summary");
  summary?.click();
  summary?.click();
  expect(second.open).toBe(true);
  ui.type("bea");
  expect(second.open).toBe(true);
});

test("Escape closes the bar from a step button too", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "a match here"));
  ui.toggle.click();
  ui.type("match");
  ui.older.focus();
  ui.older.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(ui.bar.hidden).toBe(true);
});

test("a redraw adding a match updates the count and keeps the current match on its entry", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "alpha one"), msg("a1", "assistant", "alpha two"));
  ui.toggle.click();
  ui.type("alpha");
  expect(ui.count.textContent).toBe("2 of 2");
  ui.older.click();
  expect(ui.count.textContent).toBe("1 of 2");
  expect(ui.current()?.textContent).toContain("alpha one");

  ui.draw(msg("a2", "assistant", "alpha three"));
  expect(ui.count.textContent).toBe("1 of 3");
  expect(ui.current()?.textContent).toContain("alpha one");
  expect(ui.view.node.querySelectorAll(".search-current")).toHaveLength(1);
});

test("Escape and Close clear the query, the count and the mark, and focus returns to Search", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "a match here"));
  ui.toggle.click();
  ui.type("match");
  expect(ui.current()).not.toBeNull();

  ui.key("Escape");
  expect(ui.bar.hidden).toBe(true);
  expect(ui.input.value).toBe("");
  expect(ui.count.textContent).toBe("");
  expect(ui.current()).toBeNull();
  expect(document.activeElement).toBe(ui.toggle);

  ui.toggle.click();
  expect(ui.count.textContent).toBe("");
  ui.type("match");
  expect(ui.count.textContent).toBe("1 of 1");
  ui.close.click();
  expect(ui.bar.hidden).toBe(true);
  expect(ui.count.textContent).toBe("");
  expect(ui.current()).toBeNull();
  expect(document.activeElement).toBe(ui.toggle);
});

test("with no matches the step buttons are disabled", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "nothing to see"));
  ui.toggle.click();
  expect(ui.older.disabled).toBe(true);
  expect(ui.newer.disabled).toBe(true);

  ui.type("zebra");
  expect(ui.count.textContent).toBe("No matches");
  expect(ui.older.disabled).toBe(true);
  expect(ui.newer.disabled).toBe(true);

  ui.type("see");
  expect(ui.older.disabled).toBe(false);
  expect(ui.newer.disabled).toBe(false);
});

test("while a typed search waits to run, the count says nothing and the steps are off; No matches comes only from a search that ran", () => {
  // The typing pause's timers, run by hand.
  const due: (() => void)[] = [];
  const ui = mount((fn) => {
    due.push(fn);
    return () => {
      const at = due.indexOf(fn);
      if (at >= 0) due.splice(at, 1);
    };
  });
  const pauseEnds = (): void => {
    for (const fn of due.splice(0)) fn();
    flushSync();
  };
  ui.draw(msg("u1", "user", "one cat"), msg("a1", "assistant", "two cats"));
  ui.toggle.click();

  ui.type("c");
  flushSync();
  expect(ui.count.textContent).toBe("");
  expect(ui.older.disabled).toBe(true);
  expect(ui.newer.disabled).toBe(true);
  pauseEnds();
  expect(ui.count.textContent).toBe("2 of 2");
  expect(ui.older.disabled).toBe(false);

  // An edit: the last query's count goes until the new search runs, and a
  // reply landing meanwhile does not bring it back.
  ui.type("cats");
  flushSync();
  expect(ui.count.textContent).toBe("");
  expect(ui.older.disabled).toBe(true);
  ui.draw(msg("a2", "assistant", "three cats"));
  expect(ui.count.textContent).toBe("");
  pauseEnds();
  expect(ui.count.textContent).toBe("2 of 2");

  ui.type("dog");
  flushSync();
  expect(ui.count.textContent).toBe("");
  pauseEnds();
  expect(ui.count.textContent).toBe("No matches");
  expect(ui.older.disabled).toBe(true);
  expect(ui.newer.disabled).toBe(true);
});

test("the search field's Clear button drops the query, the count and the mark, and keeps the bar open", () => {
  const ui = mount();
  ui.draw(msg("u1", "user", "a match here"));
  ui.toggle.click();
  ui.type("match");
  expect(ui.count.textContent).toBe("1 of 1");
  expect(ui.current()).not.toBeNull();

  const clear = ui.bar.querySelector<HTMLButtonElement>(
    'button[aria-label="Clear search"]',
  );
  if (!clear) throw new Error("no Clear button while the field holds text");
  clear.click();
  flushSync();

  expect(ui.input.value).toBe("");
  expect(ui.count.textContent).toBe("");
  expect(ui.current()).toBeNull();
  expect(ui.bar.hidden).toBe(false);
});
