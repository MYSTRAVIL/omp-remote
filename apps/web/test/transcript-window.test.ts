import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type TranscriptEntry,
  type TranscriptState,
  emptyTranscript,
} from "../src/core/transcript";
import {
  TRANSCRIPT_WINDOW,
  earlierStart,
  entryKey,
  windowStart,
} from "../src/core/transcript-window";
import type { ControlHandlers } from "../src/ui/handlers";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";

const W = TRANSCRIPT_WINDOW;

function user(i: number): TranscriptEntry {
  return {
    kind: "message",
    msgId: `m${i}`,
    role: "user",
    text: `prompt number ${i}`,
    streaming: false,
  };
}

function call(i: number): TranscriptEntry {
  return {
    kind: "tool",
    callId: `c${i}`,
    name: "bash",
    status: "ok",
    preview: `output ${i}`,
    title: "",
    done: true,
  };
}

const prompts = (from: number, to: number): TranscriptEntry[] =>
  Array.from({ length: to - from }, (_, k) => user(from + k));

describe("windowStart", () => {
  test("a short transcript is drawn whole", () => {
    expect(windowStart(prompts(0, W), undefined, false)).toBe(0);
    expect(windowStart([], undefined, false)).toBe(0);
  });

  test("a long transcript starts at its newest window", () => {
    expect(windowStart(prompts(0, 1000), undefined, false)).toBe(1000 - W);
  });

  test("new entries never push the oldest drawn entry out", () => {
    const entries = prompts(0, 1000);
    const anchor = entryKey(user(700));
    entries.push(...prompts(1000, 1500));
    expect(windowStart(entries, anchor, false)).toBe(700);
  });

  test("a pinned view shrinks a window past twice its size, not before", () => {
    const entries = prompts(0, 1000);
    expect(windowStart(entries, entryKey(user(1000 - 2 * W)), true)).toBe(
      1000 - 2 * W,
    );
    expect(windowStart(entries, entryKey(user(999 - 2 * W)), true)).toBe(
      1000 - W,
    );
  });

  test("an anchor that is gone falls back to the newest window", () => {
    expect(windowStart(prompts(0, 1000), "message:gone", false)).toBe(1000 - W);
  });

  test("an anchor that moved last never hides the rest of the window", () => {
    // A resent prompt leaves its place and goes last, keeping its id.
    const entries = [...prompts(1, 10), user(0)];
    expect(windowStart(entries, entryKey(user(0)), false)).toBe(0);
    const long = [...prompts(1, 1000), user(0)];
    expect(windowStart(long, entryKey(user(0)), false)).toBe(1000 - W);
  });

  test("rows prepended above the anchor start the window at the new first entry, not behind it", () => {
    // 100 older rows arrived over 500 held, whose first entry was drawn.
    const anchor = entryKey(user(500));
    const grown = prompts(400, 1000);
    // Without the flag the 100 new rows stay behind the anchor, hidden.
    expect(windowStart(grown, anchor, false)).toBe(100);
    expect(windowStart(grown, anchor, false, true)).toBe(0);
  });

  test("the window never cuts a run of tool calls in two", () => {
    // 70 calls at 690..759 straddle the window edge at 700 of 1000 entries.
    const entries = [
      ...prompts(0, 690),
      ...Array.from({ length: 70 }, (_, k) => call(k)),
      ...prompts(760, 1000),
    ];
    expect(windowStart(entries, undefined, false)).toBe(690);
    // Show earlier from 1000 lands on 700, inside the same run.
    expect(earlierStart(entries, 1000)).toBe(690);
  });

  test("Show earlier moves one window up and stops at the first entry", () => {
    const entries = prompts(0, 1000);
    expect(earlierStart(entries, 1000 - W)).toBe(1000 - 2 * W);
    expect(earlierStart(entries, 100)).toBe(0);
  });
});

// Register a DOM only for this block's file so happy-dom's globals never leak
// into the crypto/WebSocket-based suites in the same process.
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

function mount(extra: Partial<ControlHandlers> = {}) {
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
    ...extra,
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
  const draw = (entries: TranscriptEntry[]): void => {
    transcript.entries = entries;
    view.update(META, transcript, handlers, [], { models: [], roles: [] });
  };
  const drawnTexts = (): string[] =>
    [...view.node.querySelectorAll(".transcript .message .text")].map(
      (node) => node.textContent ?? "",
    );
  const earlier = (): HTMLButtonElement | null =>
    view.node.querySelector<HTMLButtonElement>(".transcript-earlier");
  return { view, draw, drawnTexts, earlier };
}

describe("a long transcript in the session view", () => {
  test("draws its newest window under a Show earlier button", () => {
    const { draw, drawnTexts, earlier } = mount();
    draw(prompts(0, 1000));
    const texts = drawnTexts();
    expect(texts).toHaveLength(W);
    expect(texts[0]).toBe(`prompt number ${1000 - W}`);
    expect(texts.at(-1)).toBe("prompt number 999");
    expect(earlier()?.textContent).toContain(`${1000 - W} more`);
  });

  test("Show earlier draws older entries until there are none", () => {
    const { draw, drawnTexts, earlier } = mount();
    draw(prompts(0, 2 * W + 50));
    earlier()?.click();
    expect(drawnTexts()).toHaveLength(2 * W);
    earlier()?.click();
    expect(drawnTexts()).toHaveLength(2 * W + 50);
    expect(drawnTexts()[0]).toBe("prompt number 0");
    expect(earlier()).toBeNull();
  });

  test("a search finds entries behind Show earlier", () => {
    const { view, draw, drawnTexts, earlier } = mount();
    draw(prompts(0, 1000));
    view.node
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Search this conversation"]',
      )
      ?.click();
    const input = view.node.querySelector<HTMLInputElement>(
      ".session-search-input",
    );
    if (!input) throw new Error("no search input");
    input.value = "prompt number 5";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // 5 and 50..59 and 500..599: all drawn now.
    expect(view.node.querySelector(".session-search-count")?.textContent).toBe(
      "111 of 111",
    );
    expect(drawnTexts()).toHaveLength(1000);
    expect(earlier()).toBeNull();
  });

  test("a view pinned to the bottom drops what it drew long ago", () => {
    const { draw, drawnTexts } = mount();
    const entries = prompts(0, 1000);
    draw(entries);
    // Still landing (nothing touched the feed): the view keeps pinning, so
    // growth past twice the window starts again from the newest window.
    draw([...entries, ...prompts(1000, 1000 + W + 1)]);
    const texts = drawnTexts();
    expect(texts).toHaveLength(W);
    expect(texts.at(-1)).toBe(`prompt number ${1000 + W}`);
  });

  test("a reader scrolled up keeps everything drawn as entries arrive", () => {
    const { view, draw, drawnTexts } = mount();
    const entries = prompts(0, 1000);
    draw(entries);
    // The reader wheels up from below the top: the view stops following.
    const feed = view.node.querySelector<HTMLElement>(".feed");
    if (!feed) throw new Error("no feed");
    feed.scrollTop = 100;
    feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
    draw([...entries, ...prompts(1000, 1000 + W + 1)]);
    const texts = drawnTexts();
    expect(texts).toHaveLength(2 * W + 1);
    expect(texts[0]).toBe(`prompt number ${1000 - W}`);
  });

  test("a page of earlier rows loaded over a fully drawn transcript of more than a window is drawn, not left behind Show earlier", () => {
    const { draw, drawnTexts, earlier } = mount();
    draw(prompts(500, 1000));
    earlier()?.click();
    earlier()?.click();
    expect(drawnTexts()).toHaveLength(500);
    expect(earlier()).toBeNull();
    // The host's older page lands above the oldest row held.
    draw(prompts(400, 1000));
    const texts = drawnTexts();
    expect(texts).toHaveLength(600);
    expect(texts[0]).toBe("prompt number 400");
    expect(earlier()).toBeNull();
  });

  test("Show earlier asks the host for an image it draws", () => {
    const asked: string[] = [];
    const { draw, earlier } = mount({
      onMediaFetch: (sessionId, mediaId) =>
        asked.push(`${sessionId} ${mediaId}`),
    });
    const entries = prompts(0, 1000);
    entries[10] = {
      kind: "message",
      msgId: "m10",
      role: "assistant",
      text: "a picture",
      streaming: false,
      media: [
        {
          mediaId: "old-image",
          mimeType: "image/png",
          size: 1,
          totalChunks: 1,
          chunks: [undefined],
          received: 0,
          status: "deferred",
        },
      ],
    };
    draw(entries);
    expect(asked).toEqual([]);
    while (earlier()) earlier()?.click();
    expect(asked).toContain("s1 old-image");
  });
});
