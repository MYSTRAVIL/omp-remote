import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  InteractionFrame,
  SessionMeta,
  TranscriptPageFrame,
  TranscriptTrimmedFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { AppearancePreferences } from "../src/core/appearance-preferences";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { installSessionHistory } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory } from "./fixtures/fake-history";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";
import { openSettingsPage } from "./fixtures/settings";
import { renderTree, unmountApps } from "./fixtures/workspace";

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
// Chat preferences persist in this device's storage.
beforeEach(() => localStorage.clear());
afterEach(() => {
  disposeViews();
  unmountApps();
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

const handlers: ControlHandlers = {
  onSelect: () => {},
  onBack: () => {},
  onOverlay: () => ({ dismiss: () => {} }),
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
  onTranscriptFetch: (sessionId) => fetched.push(sessionId),
};
/** The sessions `onTranscriptFetch` was asked for, in order. */
const fetched: string[] = [];

function msg(
  msgId: string,
  role: string,
  text: string,
  at?: number,
): UplinkFrame {
  return { t: "msg", sessionId: "s1", phase: "end", msgId, role, text, at };
}

function tool(callId: string): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId,
    name: "bash",
    status: "ok",
    preview: "done",
  };
}

/** A session view on screen, redrawn with `frames` folded into its transcript. */
function mount(chat: ChatPreferences, using: ControlHandlers = handlers) {
  const view = new SessionView(
    META,
    using,
    new ComposerPreferences(),
    chat,
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  const transcript: TranscriptState = emptyTranscript();
  const draw = (
    ...frames: (UplinkFrame | TranscriptTrimmedFrame | TranscriptPageFrame)[]
  ): void => {
    for (const frame of frames) reduceTranscript(transcript, frame);
    view.update(META, transcript, using, [], { models: [], roles: [] });
  };
  return { view, draw, transcript };
}

/** A mounted session view with the layout a browser would measure (happy-dom
 *  has none): the feed scrolls within [0, scrollHeight - clientHeight], and
 *  `resized()` fires its resize observers as a size change would. */
function mountMeasured(chat: ChatPreferences) {
  const observers: { fire(): void }[] = [];
  const RealResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    readonly #callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.#callback = callback;
      observers.push(this);
    }
    fire(): void {
      this.#callback([], this);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  const mounted = (() => {
    try {
      return mount(chat);
    } finally {
      globalThis.ResizeObserver = RealResizeObserver;
    }
  })();
  const box = { scrollTop: 0, scrollHeight: 600, clientHeight: 600 };
  const feed = mounted.view.node.querySelector(".feed");
  const jump = mounted.view.node.querySelector(".jump-latest");
  if (!feed || !(jump instanceof HTMLButtonElement)) throw new Error("no feed");
  Object.defineProperties(feed, {
    scrollHeight: { get: () => box.scrollHeight, configurable: true },
    clientHeight: { get: () => box.clientHeight, configurable: true },
    scrollTop: {
      get: () => box.scrollTop,
      set: (top: number) => {
        box.scrollTop = Math.max(
          0,
          Math.min(top, box.scrollHeight - box.clientHeight),
        );
      },
      configurable: true,
    },
  });
  const resized = (): void => {
    for (const observer of observers) observer.fire();
  };
  /** What the reader sees: whether they are at the newest content, and
   *  whether Jump to latest shows and flags new messages (drawn first). */
  const seen = () => {
    flushSync();
    return {
      atBottom: box.scrollTop === box.scrollHeight - box.clientHeight,
      jump: !jump.hidden,
      unseen: jump.classList.contains("has-new"),
    };
  };
  return { ...mounted, box, feed, resized, seen };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

/** The message whose text is `text`. */
function message(scope: ParentNode, text: string): HTMLElement {
  const match = [...scope.querySelectorAll<HTMLElement>(".message")].find(
    (node) => node.querySelector(".text")?.textContent === text,
  );
  if (!match) throw new Error(`no message "${text}"`);
  return match;
}

/** The time a reader sees on a message, or undefined when none shows. */
function shownTime(node: HTMLElement): string | undefined {
  const time = node.querySelector("time");
  return time && visible(time) ? (time.dateTime ?? "") : undefined;
}

test("each chat preference persists: a new preference object reads it back", () => {
  const chat = new ChatPreferences();
  expect([
    chat.autoScroll,
    chat.textSize,
    chat.timestamps,
    chat.thinkingExpanded,
    chat.toolOutputExpanded,
    chat.toolGrouping,
    chat.questionLayout,
  ]).toEqual([true, "default", false, false, false, "3", "form"]);
  chat.setAutoScroll(false);
  chat.setTextSize("large");
  chat.setTimestamps(true);
  chat.setThinkingExpanded(true);
  chat.setToolOutputExpanded(true);
  chat.setToolGrouping("off");
  chat.setQuestionLayout("steps");

  const reloaded = new ChatPreferences();
  expect([
    reloaded.autoScroll,
    reloaded.textSize,
    reloaded.timestamps,
    reloaded.thinkingExpanded,
    reloaded.toolOutputExpanded,
    reloaded.toolGrouping,
    reloaded.questionLayout,
  ]).toEqual([false, "large", true, true, true, "off", "steps"]);
});

test("a stored value the app no longer knows falls back alone, keeping the rest", () => {
  localStorage.setItem(
    "omp-remote.chat.preferences",
    JSON.stringify({
      autoScroll: false,
      textSize: "huge",
      timestamps: true,
      questionLayout: "pages",
    }),
  );
  const chat = new ChatPreferences();
  expect([
    chat.autoScroll,
    chat.textSize,
    chat.timestamps,
    chat.questionLayout,
  ]).toEqual([false, "default", true, "form"]);
});

test("text size applies to an open conversation at once", () => {
  const chat = new ChatPreferences();
  const { view, draw } = mount(chat);
  draw(msg("a1", "assistant", "Hello"));
  const transcript = view.node.querySelector(".transcript");
  if (!transcript) throw new Error("no transcript");
  expect(transcript.classList.contains("text-large")).toBe(false);
  chat.setTextSize("large");
  expect(transcript.classList.contains("text-large")).toBe(true);
  chat.setTextSize("small");
  expect(transcript.classList.contains("text-large")).toBe(false);
  expect(transcript.classList.contains("text-small")).toBe(true);
  view.dispose();
});

test("with auto-scroll off, a session opened before its transcript arrives still opens at its newest message", () => {
  const chat = new ChatPreferences();
  chat.setAutoScroll(false);
  const { view, draw, box, seen } = mountMeasured(chat);
  draw();
  box.scrollHeight = 2000;
  draw(msg("u1", "user", "first"), msg("a1", "assistant", "last"));
  expect(seen()).toEqual({ atBottom: true, jump: false, unseen: false });
  view.dispose();
});

/**
 * A measured session view with a question card 1500px tall at the end of its
 * transcript, `above` px down; what stands above it can grow. `ask` draws the
 * session with that question waiting, `loading` while its history comes in.
 */
function mountAsking(chat: ChatPreferences) {
  const mounted = mountMeasured(chat);
  const { view, box, feed, transcript } = mounted;
  const layout = { above: 1000, card: 1500 };
  Object.defineProperty(box, "scrollHeight", {
    get: () =>
      layout.above +
      (feed.querySelector(".interaction-card") === null ? 0 : layout.card),
  });
  const realRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    return this.classList.contains("interaction-card")
      ? new DOMRect(0, layout.above - box.scrollTop, 390, layout.card)
      : realRect.call(this);
  };
  const question = (id: string): InteractionFrame => ({
    t: "interaction",
    sessionId: "s1",
    id,
    payload: { kind: "ask", questions: [{ question: `Question ${id}?` }] },
  });
  const ask = (ids: string[], loading = false): void =>
    view.update(
      META,
      transcript,
      handlers,
      ids.map(question),
      { models: [], roles: [] },
      undefined,
      false,
      undefined,
      undefined,
      loading,
    );
  const dispose = (): void => {
    Element.prototype.getBoundingClientRect = realRect;
    view.dispose();
  };
  return { ...mounted, layout, ask, dispose };
}

test("a session that opens with a question waiting shows the top of its card, and stays there as what is above and in it settles, until the reader moves", () => {
  const { layout, ask, resized, box, feed, dispose } = mountAsking(
    new ChatPreferences(),
  );
  ask(["q1"]);
  expect(box.scrollTop).toBe(1000);
  // An image above it decodes, then a diagram in the card.
  layout.above = 1400;
  resized();
  expect(box.scrollTop).toBe(1400);
  layout.card = 1900;
  resized();
  expect(box.scrollTop).toBe(1400);
  // The reader reads on; what grows below does not move them.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
  box.scrollTop = 1700;
  feed.dispatchEvent(new Event("scroll"));
  layout.card = 2500;
  resized();
  expect(box.scrollTop).toBe(1700);
  dispose();
});

test("a question card that fits shows whole at the end; one that comes with the history is landed on like one already there", () => {
  const { layout, ask, box, dispose } = mountAsking(new ChatPreferences());
  ask([], true);
  expect(box.scrollTop).toBe(400);
  // The draw that brings the question is the one that ends the history.
  layout.above = 2000;
  ask(["q1"]);
  expect(box.scrollTop).toBe(2000);
  layout.card = 300;
  ask(["q1"]);
  expect(box.scrollTop).toBe(2000 + 300 - 600);
  dispose();
});

test("a question asked while its session is already open keeps the reader at the newest content", () => {
  const { ask, box, seen, dispose } = mountAsking(new ChatPreferences());
  ask([]);
  ask(["q1"]);
  expect(seen().atBottom).toBe(true);
  expect(box.scrollTop).toBe(1900);
  dispose();
});

test("with auto-scroll off, a resize keeps a reader at the bottom there; only new content waits below", () => {
  const chat = new ChatPreferences();
  chat.setAutoScroll(false);
  const { view, draw, box, feed, resized, seen } = mountMeasured(chat);
  box.scrollHeight = 2000;
  draw(msg("a1", "assistant", "Hello"));
  expect(seen()).toEqual({ atBottom: true, jump: false, unseen: false });
  // The reader wheels the feed: the view has landed, the reader is in charge.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));

  // The keyboard opens: the feed shrinks, nothing new arrived.
  box.clientHeight = 300;
  resized();
  expect(seen()).toEqual({ atBottom: true, jump: false, unseen: false });

  // Content grows (an image decodes): the view stays put and flags it.
  const top = box.scrollTop;
  box.scrollHeight = 2600;
  resized();
  expect(box.scrollTop).toBe(top);
  expect(seen()).toEqual({ atBottom: false, jump: true, unseen: true });
  view.dispose();
});

test("older rows the host sends land above a reader, who keeps their place", () => {
  const { view, draw, transcript, box, feed } = mountMeasured(
    new ChatPreferences(),
  );
  // Each drawn message is 100px tall; the feed shows three.
  box.clientHeight = 300;
  Object.defineProperty(box, "scrollHeight", {
    get: () => 100 * feed.querySelectorAll(".message").length,
  });
  const rows = Array.from({ length: 10 }, (_, i) =>
    msg(`r${i + 3}`, "assistant", `row ${i + 3}`),
  );
  draw(
    { t: "transcriptTrimmed", sessionId: "s1", older: 3, oldest: "m:r0" },
    ...rows,
  );
  const older = () =>
    view.node.querySelector<HTMLButtonElement>(".transcript-older");
  expect(older()?.textContent).toBe("Load earlier messages");
  fetched.length = 0;
  older()?.click();
  expect(fetched).toEqual(["s1"]);
  // The store marks it asked (claimTranscriptFetch); the control waits.
  if (transcript.older) transcript.older.asked = "m:r3";
  draw();
  expect(older()?.disabled).toBe(true);
  expect(older()?.textContent).toBe("Loading…");

  // The reader scrolls up to read row 5.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
  feed.scrollTop = 200;
  feed.dispatchEvent(new Event("scroll"));
  draw({
    t: "transcriptPage",
    sessionId: "s1",
    before: "m:r3",
    frames: [0, 1, 2].map((i) => ({
      t: "msg" as const,
      sessionId: "s1",
      phase: "end" as const,
      msgId: `r${i}`,
      role: "assistant",
      text: `row ${i}`,
    })),
    older: 0,
  });
  // Three rows above: row 5 stays where it was, and nothing more to load.
  expect(feed.scrollTop).toBe(500);
  expect(older()).toBeNull();
  const texts = [...view.node.querySelectorAll(".message .text")].map(
    (node) => node.textContent,
  );
  expect(texts.slice(0, 4)).toEqual(["row 0", "row 1", "row 2", "row 3"]);
  view.dispose();
});

test("reopening a chat the reader left scrolled up lands at its newest message and stays there as layout settles, until the reader moves", () => {
  const chat = new ChatPreferences();
  chat.setAutoScroll(false);
  const { view, draw, box, feed, resized, seen } = mountMeasured(chat);
  box.scrollHeight = 2000;
  draw(msg("a1", "assistant", "Hello"));
  // The reader scrolls up to read, then leaves the chat.
  box.scrollTop = 300;
  feed.dispatchEvent(new Event("scroll"));
  expect(seen().atBottom).toBe(false);
  view.hide();

  // Back in the chat, with more content: it opens at the newest message.
  box.scrollHeight = 2600;
  draw(msg("a2", "assistant", "More"));
  expect(seen()).toEqual({ atBottom: true, jump: false, unseen: false });
  // An image decodes after the draw: still pinned, auto-scroll off or not.
  box.scrollHeight = 2900;
  resized();
  expect(seen()).toEqual({ atBottom: true, jump: false, unseen: false });

  // The reader wheels up and scrolls: now new content waits below.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
  box.scrollTop = 1800;
  feed.dispatchEvent(new Event("scroll"));
  box.scrollHeight = 3300;
  resized();
  expect(box.scrollTop).toBe(1800);
  expect(seen()).toEqual({ atBottom: false, jump: true, unseen: true });
  view.dispose();
});

/** Puts back the window's frame clock a `mountTyping` replaced. */
let restoreFrames: (() => void) | undefined;
afterEach(() => {
  restoreFrames?.();
  restoreFrames = undefined;
});

/**
 * A measured session view whose composer takes its room from the feed, as in
 * the browser: the feed shows what the composer leaves of a 900px view. The
 * composer is its input's box plus 60px of other rows; the input is 44px
 * tall unless sized, and its text runs 40 characters a 24px line. A minimum
 * height set on the input's box or on the composer holds either one. Any
 * read of a size lays out first, and a layout clamps the feed's scroll to its
 * end, which fires a scroll event in the next frame. `frame()` runs one
 * animation frame: that scroll event, the frame callbacks, then the resize
 * observers when the feed changed size.
 */
function mountTyping(chat: ChatPreferences) {
  const callbacks = new Map<number, FrameRequestCallback>();
  let lastFrame = 0;
  const realRequest = globalThis.requestAnimationFrame;
  const realCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    lastFrame += 1;
    callbacks.set(lastFrame, callback);
    return lastFrame;
  };
  globalThis.cancelAnimationFrame = (id) => callbacks.delete(id);
  restoreFrames = () => {
    globalThis.requestAnimationFrame = realRequest;
    globalThis.cancelAnimationFrame = realCancel;
  };
  const mounted = mountMeasured(chat);
  const { box, feed, resized } = mounted;
  const input = mounted.view.node.querySelector("textarea.input");
  const wrap = mounted.view.node.querySelector(".input-wrap");
  const composer = mounted.view.node.querySelector("form.composer");
  if (
    !(input instanceof HTMLTextAreaElement) ||
    !(wrap instanceof HTMLElement) ||
    !(composer instanceof HTMLElement)
  )
    throw new Error("no composer input");
  input.style.borderWidth = "1px";
  const inputHeight = (): number => {
    const height = Number.parseFloat(input.style.height);
    return Number.isNaN(height) ? 44 : Math.max(44, height);
  };
  const held = (node: HTMLElement): number =>
    Number.parseFloat(node.style.minHeight) || 0;
  const wrapHeight = (): number => Math.max(held(wrap), inputHeight());
  const composerHeight = (): number =>
    Math.max(held(composer), wrapHeight() + 60);
  let scrolled = false;
  const layout = (): void => {
    box.clientHeight = 900 - composerHeight();
    const end = Math.max(0, box.scrollHeight - box.clientHeight);
    if (box.scrollTop <= end) return;
    box.scrollTop = end;
    scrolled = true;
  };
  Object.defineProperties(feed, {
    clientHeight: {
      get: () => {
        layout();
        return box.clientHeight;
      },
      configurable: true,
    },
    scrollTop: {
      get: () => {
        layout();
        return box.scrollTop;
      },
      set: (top: number) => {
        layout();
        const next = Math.max(
          0,
          Math.min(top, box.scrollHeight - box.clientHeight),
        );
        if (next !== box.scrollTop) scrolled = true;
        box.scrollTop = next;
      },
      configurable: true,
    },
  });
  Object.defineProperty(input, "scrollHeight", {
    get: () => {
      layout();
      const lines = Math.max(1, Math.ceil(input.value.length / 40));
      return Math.max(lines * 24 + 18, inputHeight() - 2);
    },
    configurable: true,
  });
  wrap.getBoundingClientRect = () => {
    layout();
    return new DOMRect(0, 0, 350, wrapHeight());
  };
  composer.getBoundingClientRect = () => {
    layout();
    return new DOMRect(0, 0, 350, composerHeight());
  };
  let reported = box.clientHeight;
  const frame = (): void => {
    if (scrolled) {
      scrolled = false;
      feed.dispatchEvent(new Event("scroll"));
    }
    const due = [...callbacks];
    callbacks.clear();
    for (const [, callback] of due) callback(0);
    layout();
    if (box.clientHeight !== reported) {
      reported = box.clientHeight;
      resized();
    }
    flushSync();
  };
  /** The reader types `text` as the whole draft; two frames let it settle. */
  const type = (text: string): void => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    frame();
    frame();
  };
  return { ...mounted, frame, type };
}

test("typing a draft of several lines keeps a reader at the newest message there, keystroke after keystroke", () => {
  const { view, draw, box, feed, frame, type, seen } = mountTyping(
    new ChatPreferences(),
  );
  box.scrollHeight = 3000;
  draw(msg("a1", "assistant", "Hello"));
  frame();
  // The reader pulls the feed to its end: the view has landed, they lead.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
  const atEnd = { atBottom: true, jump: false, unseen: false };
  expect(seen()).toEqual(atEnd);

  // Three lines: the composer grows by two rows, and the newest message
  // stays in sight.
  type("x".repeat(100));
  expect(box.clientHeight).toBe(900 - 60 - 92);
  expect(seen()).toEqual(atEnd);
  // Each keystroke measures the input again; none moves the reader.
  for (const next of ["a", "ab", "abc"]) {
    type(`${"x".repeat(100)}${next}`);
    expect(seen()).toEqual(atEnd);
  }
  // Back to one line: the composer shrinks, and the reader is still there.
  type("x");
  expect(box.clientHeight).toBe(900 - 60 - 44);
  expect(seen()).toEqual(atEnd);
  view.dispose();
});

test("a reader above the newest message keeps their place while a draft of several lines is typed", () => {
  const { view, draw, box, feed, type, seen } = mountTyping(
    new ChatPreferences(),
  );
  box.scrollHeight = 3000;
  draw(msg("a1", "assistant", "Hello"));
  // The reader wheels up and reads about 1000px above the end.
  feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
  feed.scrollTop = 1200;
  feed.dispatchEvent(new Event("scroll"));
  for (const text of ["x".repeat(100), `${"x".repeat(100)}a`, "x"]) {
    type(text);
    expect(box.scrollTop).toBe(1200);
    expect(seen().atBottom).toBe(false);
  }
  view.dispose();
});

test("timestamps show the host time a message carries, none without one, and follow the setting live", () => {
  const chat = new ChatPreferences();
  chat.setTimestamps(true);
  const { view, draw } = mount(chat);
  const at = Date.UTC(2026, 8, 23, 9, 30);
  draw(msg("u1", "user", "timed", at), msg("u2", "user", "untimed"));
  const timed = message(view.node, "timed");
  const untimed = message(view.node, "untimed");
  expect(shownTime(timed)).toBe(new Date(at).toISOString());
  expect(shownTime(untimed)).toBeUndefined();

  chat.setTimestamps(false);
  expect(shownTime(timed)).toBeUndefined();
  chat.setTimestamps(true);
  expect(shownTime(timed)).toBe(new Date(at).toISOString());
  view.dispose();
});

test("message times follow Settings > Appearance > Date and time at once, in text and tooltip, on every kind of row", () => {
  const chat = new ChatPreferences();
  chat.setTimestamps(true);
  const appearance = new AppearancePreferences();
  const { view, draw } = mount(chat, { ...handlers, appearance });
  // A local time in an earlier year: every format writes its year.
  const at = new Date(2025, 2, 4, 9, 7).getTime();
  draw(
    msg("u1", "user", "asked", at),
    msg("a1", "assistant", "answered", at),
    msg("t1", "thinking", "pondered", at),
    msg("n1", "system", "a host notice", at),
  );
  /** Each row's time as the reader sees it, and its tooltip. */
  const times = (): [string, string][] =>
    [...view.node.querySelectorAll<HTMLElement>("time.message-time")]
      .filter(visible)
      .map((time) => [time.textContent ?? "", time.title]);
  const system = times();
  expect(system).toHaveLength(4);
  expect(system[0]?.[0]).toContain("2025");

  // No redraw between choices: the open transcript follows each one.
  appearance.setTimeFormat("day-first");
  flushSync();
  expect(times()).toEqual(
    Array(4).fill(["4 Mar 2025, 09:07", "4 Mar 2025, 09:07"]),
  );
  appearance.setTimeFormat("numeric");
  flushSync();
  expect(times()).toEqual(
    Array(4).fill(["04.03.2025 09:07", "04.03.2025 09:07"]),
  );
  appearance.setTimeFormat("iso");
  flushSync();
  expect(times()).toEqual(
    Array(4).fill(["2025-03-04 09:07", "2025-03-04 09:07"]),
  );
  appearance.setTimeFormat("system");
  flushSync();
  expect(times()).toEqual(system);
  view.dispose();
});

test("new thinking and tool cards start as the settings say, and a reader's own toggle is never redrawn over", () => {
  const chat = new ChatPreferences();
  chat.setThinkingExpanded(true);
  const { view, draw } = mount(chat);
  draw(msg("t1", "thinking", "pondering"), tool("c1"));
  const thinking = view.node.querySelector("details.message-thinking");
  const card = view.node.querySelector("details.tool-card");
  if (!(thinking instanceof HTMLDetailsElement)) throw new Error("no thinking");
  if (!(card instanceof HTMLDetailsElement)) throw new Error("no tool card");
  expect(thinking.open).toBe(true);
  expect(card.open).toBe(false);

  // The reader opens the tool card themselves.
  card.querySelector("summary")?.click();
  card.open = true;
  chat.setToolOutputExpanded(false);
  draw(tool("c1"));
  expect(card.open).toBe(true);

  // Untouched cards follow a change; cards created after it start that way.
  chat.setThinkingExpanded(false);
  expect(thinking.open).toBe(false);
  chat.setToolOutputExpanded(true);
  draw(tool("c2"));
  const cards =
    view.node.querySelectorAll<HTMLDetailsElement>("details.tool-card");
  expect([...cards].map((node) => node.open)).toEqual([true, true]);
  view.dispose();
});

test("a run of tool calls folds into a closed group once a message ends it; the run still streaming keeps its cards, and the setting regroups live", () => {
  const chat = new ChatPreferences();
  const { view, draw } = mount(chat);
  draw(
    msg("u1", "user", "go"),
    tool("a1"),
    msg("t1", "thinking", "hmm"),
    tool("a2"),
    tool("a3"),
    msg("r1", "assistant", "halfway"),
    tool("b1"),
    tool("b2"),
  );
  const groups = (): HTMLDetailsElement[] => [
    ...view.node.querySelectorAll<HTMLDetailsElement>("details.tool-group"),
  ];
  const counts = (): string[] =>
    groups().map((g) => g.querySelector(".tool-name")?.textContent ?? "");
  const cards = (): HTMLDetailsElement[] => [
    ...view.node.querySelectorAll<HTMLDetailsElement>("details.tool-card"),
  ];
  // Thinking between calls stays inside the run; the reply ends it.
  expect(counts()).toEqual(["3 tool calls"]);
  const [first] = groups();
  expect(first?.open).toBe(false);
  expect(first?.querySelectorAll("details.tool-card").length).toBe(3);
  expect(first?.querySelector(".message-thinking")).not.toBeNull();

  // Calls joining the run after the reply, past the default of three, stay
  // the cards they were: the run still streams, so nothing folds them away.
  draw(tool("b3"));
  const streaming = cards().slice(3);
  expect(streaming).toHaveLength(3);
  draw(tool("b4"));
  expect(counts()).toEqual(["3 tool calls"]);
  expect(cards().slice(3, 6)).toEqual(streaming);
  expect(streaming.every((card) => card.closest(".tool-group") === null)).toBe(
    true,
  );

  // The next message ends the run: it folds.
  draw(msg("r2", "assistant", "done"));
  expect(counts()).toEqual(["3 tool calls", "4 tool calls"]);
  expect(groups().map((group) => group.open)).toEqual([false, false]);

  chat.setToolGrouping("5");
  expect(counts()).toEqual([]);
  expect(cards().length).toBe(7);
  chat.setToolGrouping("2");
  expect(counts()).toEqual(["3 tool calls", "4 tool calls"]);
  chat.setToolGrouping("off");
  expect(counts()).toEqual([]);
  view.dispose();
});

test("a run holding a card the reader opened folds into an open group, and a group drawn again keeps the reader's state", () => {
  const chat = new ChatPreferences();
  const { view, draw } = mount(chat);
  const first = (): HTMLDetailsElement => {
    const node = view.node.querySelector("details.tool-card");
    if (!(node instanceof HTMLDetailsElement)) throw new Error("no tool card");
    return node;
  };
  const group = (): HTMLDetailsElement => {
    const node = view.node.querySelector("details.tool-group");
    if (!(node instanceof HTMLDetailsElement)) throw new Error("no group");
    return node;
  };
  /** The reader opens or closes `node` (a browser fires `toggle` as it does). */
  const toggle = (node: HTMLDetailsElement, open: boolean): void => {
    node.querySelector("summary")?.click();
    node.open = open;
    node.dispatchEvent(new Event("toggle"));
    flushSync();
  };
  draw(tool("c1"));
  toggle(first(), true);
  const before = first();
  // A running call's output is being watched while the next calls stream in:
  // the card stays where it is.
  draw(tool("c1"), tool("c2"));
  draw(tool("c1"), tool("c2"), tool("c3"));
  expect(view.node.querySelector("details.tool-group")).toBeNull();
  expect(first() === before).toBe(true);

  // A reply ends the run: its group opens, as it holds the reader's card,
  // and the card is drawn again inside it as the reader left it.
  draw(msg("r1", "assistant", "done"));
  expect(group().open).toBe(true);
  expect(group().querySelector("details.tool-card") === first()).toBe(true);
  expect(first() === before).toBe(false);
  expect(first().open).toBe(true);

  // The reader folds the group: drawn again (the setting regroups it), it
  // stays folded; opened again, it stays open.
  const folded = group();
  toggle(folded, false);
  chat.setToolGrouping("off");
  chat.setToolGrouping("3");
  expect(group() === folded).toBe(false);
  expect(group().open).toBe(false);
  toggle(group(), true);
  chat.setToolGrouping("off");
  chat.setToolGrouping("3");
  expect(group().open).toBe(true);
  expect(first().open).toBe(true);
  view.dispose();
});

test("Settings > Chat saves each choice for the next load", async () => {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const root = document.createElement("div");
  document.body.append(root);
  renderTree(root, [{ machineId: "m1", label: "m1", projects: [] }], {
    ...handlers,
    onOverlay: (close) => nav.overlay(close),
  });
  const settingsButton = [...root.querySelectorAll("button")].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent) === "Settings",
  );
  settingsButton?.click();
  // Settings mounts its layers one tick after its first open.
  flushSync();
  await tick();
  flushSync();
  // Settings is a Hardpoint dialog, portalled to the body.
  const settings = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!settings) throw new Error("Settings did not open");
  const page = openSettingsPage(settings, "Chat");
  /** A control as assistive technology finds it: by its role and label. */
  const labelled = <T extends HTMLButtonElement | HTMLSelectElement>(
    selector: string,
    label: string,
  ): T => {
    flushSync();
    const match = [...page.querySelectorAll<T>(selector)].find(
      (node) => node.labels?.[0]?.textContent === label,
    );
    if (!match) throw new Error(`no ${selector} labelled "${label}"`);
    return match;
  };
  const turn = (label: string, on: boolean): void => {
    const toggle = labelled<HTMLButtonElement>('[role="switch"]', label);
    if ((toggle.getAttribute("aria-checked") === "true") !== on) toggle.click();
  };
  const choose = (label: string, value: string): void => {
    const select = labelled<HTMLSelectElement>("select", label);
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  turn("Auto-scroll", false);
  choose("Text size", "small");
  turn("Timestamps", true);
  turn("Expand thinking", true);
  turn("Expand tool output", true);
  choose("Group tool calls", "10");
  choose("Questions", "steps");

  const saved = new ChatPreferences();
  expect([
    saved.autoScroll,
    saved.textSize,
    saved.timestamps,
    saved.thinkingExpanded,
    saved.toolOutputExpanded,
    saved.toolGrouping,
    saved.questionLayout,
  ]).toEqual([false, "small", true, true, true, "10", "steps"]);
});

test("a system message shows as a collapsed notice card: its kind's label, a first-line preview, and the unwrapped body with no raw HTML", () => {
  const chat = new ChatPreferences();
  // Expanding tool output is about tool cards; notices still start closed.
  chat.setToolOutputExpanded(true);
  const { view, draw } = mount(chat);
  draw(
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "n1",
      role: "system",
      kind: "async-result",
      text: "<system-notice>\nBackground job bg_5 has completed.\n<img src=x onerror=alert(1)>\nEXIT=0\n</system-notice>",
    },
    msg("n2", "system", "Restart OMP to restore Queue and Steer."),
  );
  const cards = [
    ...view.node.querySelectorAll<HTMLDetailsElement>("details.notice-card"),
  ];
  expect(cards).toHaveLength(2);
  const [result, plain] = cards;
  if (!result || !plain) throw new Error("no notice cards");
  expect(result.open).toBe(false);
  const summary = (card: HTMLDetailsElement) => ({
    label: card.querySelector(".tool-name")?.textContent,
    preview: card.querySelector(".tool-detail")?.textContent,
  });
  expect(summary(result)).toEqual({
    label: "Background result",
    preview: "Background job bg_5 has completed.",
  });
  expect(summary(plain)).toEqual({
    label: "System",
    preview: "Restart OMP to restore Queue and Steer.",
  });
  const body = result.querySelector(".notice-body");
  expect(body?.textContent).not.toContain("system-notice");
  expect(body?.textContent).toContain("EXIT=0");
  // The HTML in the body is never injected: a picture shows as its name.
  expect(body?.querySelector("img, [onerror]") === null).toBe(true);
  expect(body?.querySelector("code")?.textContent).toBe("x");
  view.dispose();
});
