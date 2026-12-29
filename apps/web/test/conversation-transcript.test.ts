import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta, UplinkFrame } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import type { OverlayEntry } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type TranscriptState,
  buildTranscript,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import { revealInScrollers } from "../src/ui/conversation/search";
import type { ControlHandlers } from "../src/ui/handlers";
import { ManualClock } from "./fixtures/manual-clock";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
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
afterEach(() => {
  disposeViews();
  Reflect.deleteProperty(navigator, "clipboard");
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

const HANDLERS: ControlHandlers = {
  onSelect: () => {},
  onBack: () => {},
  onOverlay: (): OverlayEntry => ({ dismiss() {} }),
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

class Harness {
  readonly view = new SessionView(
    META,
    HANDLERS,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );

  constructor() {
    document.body.append(this.view.node);
  }

  draw(state: TranscriptState, loading = false): void {
    this.view.update(
      META,
      state,
      HANDLERS,
      [],
      { models: [], roles: [] },
      undefined,
      false,
      undefined,
      undefined,
      loading,
    );
  }

  get live(): string {
    return this.view.node.querySelector(".visually-hidden")?.textContent ?? "";
  }
}

function tool(
  callId: string,
  status: string,
  phase: "start" | "end" = "end",
  preview = `out ${callId}`,
): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase,
    callId,
    name: "bash",
    status,
    preview,
    title: `cmd ${callId}`,
  };
}

function say(
  msgId: string,
  role: "user" | "assistant",
  text: string,
  phase: "start" | "update" | "end" = "end",
): UplinkFrame {
  return { t: "msg", sessionId: "s1", msgId, role, phase, text };
}

test("a failed call reads differently from a finished one", () => {
  const harness = new Harness();
  harness.draw(buildTranscript([tool("ok", "done"), tool("bad", "error")]));
  const cards = [...harness.view.node.querySelectorAll(".tool-card")];
  const [ok, bad] = cards;
  expect(ok?.classList.contains("failed")).toBe(false);
  expect(bad?.classList.contains("failed")).toBe(true);
  // The status is the icon's accessible name and title, not text.
  const status = bad?.querySelector(".tool-status");
  expect(status?.textContent?.trim()).toBe("");
  expect(status?.getAttribute("role")).toBe("img");
  expect(status?.getAttribute("aria-label")).toBe("error");
  expect(status?.getAttribute("title")).toBe("error");
  // The alert replaces the terminal icon, and only on the failed card.
  expect(bad?.querySelector("summary .icon")?.innerHTML).not.toBe(
    ok?.querySelector("summary .icon")?.innerHTML,
  );
});

test("a closed run of calls says how many failed", () => {
  const prefs = new ChatPreferences();
  prefs.setToolGrouping("2");
  const view = new SessionView(
    META,
    HANDLERS,
    new ComposerPreferences(),
    prefs,
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  const draw = (frames: UplinkFrame[]): void =>
    view.update(META, buildTranscript(frames), HANDLERS, [], {
      models: [],
      roles: [],
    });
  // The reply ends the run, which folds into a group.
  const reply = say("r1", "assistant", "done");
  draw([tool("a", "done"), tool("b", "error"), tool("c", "error"), reply]);
  const group = view.node.querySelector<HTMLElement>(".tool-group");
  const failed = group?.querySelector<HTMLElement>(".tool-group-failed");
  expect(group?.classList.contains("failed")).toBe(true);
  expect(failed?.hidden).toBe(false);
  expect(failed?.textContent).toBe("2 failed");
  draw([tool("a", "done"), tool("b", "done"), reply]);
  expect(
    view.node.querySelector<HTMLElement>(".tool-group-failed")?.hidden,
  ).toBe(true);
});

test("an empty session shows nothing until the store knows it is empty, says Loading only past 300 ms and holds it 400 ms, and keeps inviting once known", () => {
  // The loading line's delay and hold, on a clock moved by hand.
  const clock = new ManualClock();
  const handlers: ControlHandlers = {
    ...HANDLERS,
    schedule: clock.schedule,
    now: clock.now,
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
  const draw = (loading: boolean, known: boolean): void =>
    view.update(
      META,
      emptyTranscript(),
      handlers,
      [],
      { models: [], roles: [] },
      undefined,
      false,
      undefined,
      undefined,
      loading,
      undefined,
      known,
    );
  const empty = (): string => {
    flushSync();
    return view.node.querySelector(".empty-title")?.textContent ?? "";
  };

  // Listed, its history not asked for yet: no invitation, no loading line.
  draw(false, false);
  expect(empty()).toBe("");
  draw(true, false);
  clock.advance(299);
  expect(empty()).toBe("");
  clock.advance(1);
  expect(empty()).toBe("Loading conversation…");

  // Found empty right after the line showed: it holds before inviting.
  draw(false, true);
  clock.advance(399);
  expect(empty()).toBe("Loading conversation…");
  clock.advance(1);
  expect(empty()).toBe("Ready when you are.");
  // Its machine resyncs: the last known transcript stays.
  draw(true, true);
  clock.advance(1_000);
  expect(empty()).toBe("Ready when you are.");
});

test("a message is copied whole, once it has stopped streaming", async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string): Promise<void> => {
        written.push(text);
      },
    },
  });
  const harness = new Harness();
  const state = emptyTranscript();
  reduceTranscript(state, say("u1", "user", "do the **thing**"));
  reduceTranscript(state, say("a1", "assistant", "Done:\n\n- one", "update"));
  harness.draw(state);
  const copies = (): HTMLButtonElement[] => [
    ...harness.view.node.querySelectorAll<HTMLButtonElement>(".message-copy"),
  ];
  const [user, assistant] = copies();
  expect(user?.hidden).toBe(false);
  // Still streaming: nothing whole to copy yet, but the row keeps its place
  // (unseen), so the reply does not grow when it finishes.
  expect(assistant?.hidden).toBe(false);
  expect(
    assistant?.closest(".message-actions")?.classList.contains("reserved"),
  ).toBe(true);
  reduceTranscript(state, say("a1", "assistant", "Done:\n\n- one"));
  harness.draw(state);
  const [, finished] = copies();
  expect(finished?.hidden).toBe(false);
  expect(
    finished?.closest(".message-actions")?.classList.contains("reserved"),
  ).toBe(false);
  finished?.click();
  user?.click();
  await Promise.resolve();
  expect(written).toEqual(["Done:\n\n- one", "do the **thing**"]);
});

test("without the Clipboard API a message offers no copy", () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  const harness = new Harness();
  harness.draw(buildTranscript([say("a1", "assistant", "hello")]));
  expect(harness.view.node.querySelector(".message-copy") === null).toBe(true);
});

test("a finished reply is announced once; streamed text and old history are not", () => {
  const harness = new Harness();
  const state = emptyTranscript();
  // The history replayed while the machine was still loading is not read out.
  reduceTranscript(state, say("a0", "assistant", "an old answer"));
  harness.draw(state, true);
  harness.draw(state, false);
  expect(harness.live).toBe("");
  // Tokens arrive: nothing is said until the reply is finished.
  reduceTranscript(state, say("a1", "assistant", "All", "start"));
  harness.draw(state);
  reduceTranscript(state, say("a1", "assistant", "All done", "update"));
  harness.draw(state);
  expect(harness.live).toBe("");
  reduceTranscript(state, say("a1", "assistant", "All done now", "end"));
  harness.draw(state);
  expect(harness.live).toBe("Reply: All done now");
  // Another draw of the same reply says nothing new.
  harness.view.node
    .querySelector(".visually-hidden")
    ?.replaceChildren(document.createTextNode(""));
  harness.draw(state);
  expect(harness.live).toBe("");
  // A user message is the reader's own words, not announced.
  reduceTranscript(state, say("u1", "user", "thanks"));
  harness.draw(state);
  expect(harness.live).toBe("");
});

test("search scrolls a match inside a capped tool output into view, and opens its card", () => {
  const harness = new Harness();
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
  harness.draw(buildTranscript([tool("c1", "done", "end", lines.join("\n"))]));
  const card =
    harness.view.node.querySelector<HTMLDetailsElement>(".tool-card");
  const pre = harness.view.node.querySelector<HTMLElement>(".tool-preview");
  if (!card || !pre) throw new Error("no card");
  card.open = false;
  // happy-dom lays nothing out: stand in for a 380px scroller whose line n
  // sits 20px below line n-1, with the match on line 30.
  Object.defineProperty(pre, "scrollHeight", { value: 800 });
  Object.defineProperty(pre, "clientHeight", { value: 380 });
  pre.getBoundingClientRect = () =>
    ({ top: 0, bottom: 380, height: 380 }) as DOMRect;
  const range = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = () =>
    ({
      top: 30 * 20 - pre.scrollTop,
      bottom: 30 * 20 + 20 - pre.scrollTop,
      height: 20,
      width: 40,
    }) as DOMRect;
  try {
    harness.view.node
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Search this conversation"]',
      )
      ?.click();
    const input = harness.view.node.querySelector<HTMLInputElement>(
      ".session-search-input",
    );
    if (!input) throw new Error("no search input");
    input.value = "line 30";
    input.dispatchEvent(new Event("input"));
    expect(card.open).toBe(true);
    // The match is centred in the scroller: 600 + 10 - 190.
    expect(pre.scrollTop).toBe(420);
  } finally {
    Range.prototype.getBoundingClientRect = range;
  }
});

test("revealInScrollers leaves a scroller whose match is already in view", () => {
  const outer = document.createElement("div");
  const inner = document.createElement("pre");
  inner.textContent = "needle";
  outer.append(inner);
  document.body.append(outer);
  Object.defineProperty(inner, "scrollHeight", { value: 800 });
  Object.defineProperty(inner, "clientHeight", { value: 380 });
  inner.getBoundingClientRect = () =>
    ({ top: 0, bottom: 380, height: 380 }) as DOMRect;
  const range = document.createRange();
  range.selectNodeContents(inner);
  range.getBoundingClientRect = () =>
    ({ top: 100, bottom: 120, height: 20, width: 40 }) as DOMRect;
  revealInScrollers(range, outer);
  expect(inner.scrollTop).toBe(0);
});
