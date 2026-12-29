import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  SessionMeta,
  ToolOutputFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type MessageEntry,
  type ToolEntry,
  type TranscriptState,
  claimToolOutputFetch,
  emptyTranscript,
  failLocalEcho,
  reduceTranscript,
  retryLocalEcho,
} from "../src/core/transcript";
import { markdown } from "../src/ui/conversation/markdown";
import { TranscriptRows } from "../src/ui/conversation/transcript-rows";
import type { ControlHandlers } from "../src/ui/handlers";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";

describe("TranscriptRows", () => {
  const reply = (text: string): MessageEntry => ({
    kind: "message",
    msgId: "m1",
    role: "assistant",
    text,
    streaming: true,
  });

  test("an entry that reads as before keeps its row; a changed one gets a new row", () => {
    const rows = new TranscriptRows();
    const entry = reply("Hel");
    const [first] = rows.rows([entry]);
    expect(rows.rows([entry])[0] === first).toBe(true);
    // Equal content in a new object is no change either.
    expect(rows.rows([{ ...entry }])[0] === first).toBe(true);
    entry.text += "lo";
    const [grown] = rows.rows([entry]);
    expect(grown === first).toBe(false);
    expect(grown?.entry.kind === "message" && grown.entry.text).toBe("Hello");
  });

  test("a change deep in an entry, or a field set or added, makes a new row", () => {
    const rows = new TranscriptRows();
    const call: ToolEntry = {
      kind: "tool",
      callId: "c1",
      name: "bash",
      status: "done",
      preview: "",
      title: "",
      done: true,
      output: { status: "loading", chunks: ["a"], count: 2 },
      media: [
        {
          mediaId: "i",
          mimeType: "image/png",
          size: 2,
          totalChunks: 2,
          chunks: [undefined, undefined],
          received: 0,
          status: "loading",
        },
      ],
    };
    const changes: ((entry: ToolEntry) => void)[] = [
      (e) => e.output?.chunks.push("b"),
      (e) => {
        if (e.output) e.output.status = "ready";
      },
      (e) => {
        const image = e.media?.[0];
        if (image) image.chunks[1] = new Uint8Array([1]);
      },
      (e) => {
        e.truncated = true;
      },
      (e) => {
        e.truncated = undefined;
      },
    ];
    let last = rows.rows([call])[0];
    for (const change of changes) {
      change(call);
      const next = rows.rows([call])[0];
      expect(next === last).toBe(false);
      expect(rows.rows([call])[0] === next).toBe(true);
      last = next;
    }
  });

  test("a row not drawn is forgotten", () => {
    const rows = new TranscriptRows();
    const entry = reply("a");
    const [first] = rows.rows([entry]);
    rows.rows([]);
    expect(rows.rows([entry])[0] === first).toBe(false);
  });
});

// Register a DOM only for this file so happy-dom's globals never leak into
// the crypto/WebSocket-based suites in the same process.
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

/** A session view over one transcript the store changes in place, as it
 *  does: each step changes it, then draws it again. */
class Harness {
  readonly state: TranscriptState = emptyTranscript();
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

  /** Take in `frames`, then draw. */
  take(...frames: (UplinkFrame | ToolOutputFrame)[]): void {
    for (const frame of frames) reduceTranscript(this.state, frame);
    this.draw();
  }

  draw(): void {
    this.view.update(META, this.state, HANDLERS, [], {
      models: [],
      roles: [],
    });
  }

  text(selector: string): string | undefined {
    return this.view.node.querySelector(selector)?.textContent ?? undefined;
  }

  attr(selector: string, name: string): string | undefined {
    return (
      this.view.node.querySelector(selector)?.getAttribute(name) ?? undefined
    );
  }
}

function say(
  msgId: string,
  text: string,
  phase: "start" | "update" | "end" = "end",
): UplinkFrame {
  return { t: "msg", sessionId: "s1", msgId, role: "assistant", phase, text };
}

function bash(
  phase: "start" | "end",
  status: string,
  preview: string,
  truncated?: true,
): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase,
    callId: "c1",
    name: "bash",
    status,
    preview,
    title: "ls",
    truncated,
  };
}

describe("a redraw of the session view", () => {
  test("draws only what changed: an unchanged reply is not drawn again", () => {
    const harness = new Harness();
    harness.take(say("m1", "**one**"), say("m2", "two"), say("m3", "three"));
    const first = harness.view.node.querySelector(".message-assistant");
    // Markdown lexes a reply's text each time it draws it.
    const lexer = spyOn(markdown, "lexer");
    try {
      harness.draw();
      expect(lexer.mock.calls.length).toBe(0);
      harness.take(say("m4", "four"));
      expect(lexer.mock.calls.length).toBe(1);
      expect(
        harness.view.node.querySelector(".message-assistant") === first,
      ).toBe(true);
      expect(harness.text(".message-assistant .text strong")).toBe("one");
    } finally {
      lexer.mockRestore();
    }
  });

  test("a streamed reply grows in place", () => {
    const harness = new Harness();
    harness.take(say("m1", "Hel", "start"));
    expect(harness.text(".message-assistant .text")).toBe("Hel");
    harness.take(say("m1", "Hello, wor", "update"));
    expect(harness.text(".message-assistant .text")).toBe("Hello, wor");
    const streaming = (): boolean | undefined =>
      harness.view.node
        .querySelector(".message-assistant")
        ?.classList.contains("streaming");
    expect(streaming()).toBe(true);
    harness.take(say("m1", "Hello, world", "end"));
    expect(harness.text(".message-assistant .text")).toBe("Hello, world");
    expect(streaming()).toBe(false);
  });

  test("a tool call's status and preview change in place", () => {
    const harness = new Harness();
    harness.take(bash("start", "running", "a"));
    expect(harness.text(".tool-preview")).toBe("a");
    expect(harness.attr(".tool-status", "aria-label")).toBe("running");
    harness.take(bash("end", "error", "a\nb"));
    expect(harness.attr(".tool-status", "aria-label")).toBe("error");
    expect(harness.text(".tool-preview")).toBe("a\nb");
    expect(
      harness.view.node
        .querySelector(".tool-card")
        ?.classList.contains("failed"),
    ).toBe(true);
  });

  test("a call's fetched whole output replaces its preview", () => {
    const harness = new Harness();
    harness.take(bash("end", "done", "line 1", true));
    const more = (): HTMLButtonElement | null =>
      harness.view.node.querySelector<HTMLButtonElement>(".tool-more-button");
    expect(more()?.disabled).toBe(false);
    expect(claimToolOutputFetch(harness.state, "c1")).toBe(true);
    harness.draw();
    expect(more()?.disabled).toBe(true);
    const chunk = (index: number, text: string): ToolOutputFrame => ({
      t: "toolOutput",
      sessionId: "s1",
      callId: "c1",
      index,
      count: 2,
      text,
    });
    harness.take(chunk(0, "line 1\n"));
    expect(harness.text(".tool-preview")).toBe("line 1");
    harness.take(chunk(1, "line 2"));
    expect(harness.text(".tool-preview")).toBe("line 1\nline 2");
    expect(more() === null).toBe(true);
  });

  test("an image's bytes landing show the image", () => {
    const harness = new Harness();
    harness.take(say("m", "look"), {
      t: "mediaInit",
      sessionId: "s1",
      mediaId: "m:0",
      anchor: { kind: "message", msgId: "m" },
      mimeType: "image/png",
      size: 1,
      totalChunks: 1,
    });
    const image = (): string | null | undefined =>
      harness.view.node
        .querySelector(".message-media img.media-image")
        ?.getAttribute("src");
    expect(image()).toBeUndefined();
    harness.take({
      t: "mediaChunk",
      sessionId: "s1",
      mediaId: "m:0",
      index: 0,
      data: "AA==",
    });
    expect(image()).toBe("data:image/png;base64,AA==");
  });

  test("a prompt that failed, then waits again, redraws its bubble", () => {
    const harness = new Harness();
    harness.state.entries.push({
      kind: "message",
      msgId: "local:c1",
      role: "user",
      text: "hi",
      streaming: false,
      pending: "followUp",
      clientId: "c1",
    });
    harness.draw();
    const bubble = (): { label?: string; failed?: boolean } => {
      const node = harness.view.node.querySelector(".message-user");
      return {
        label: node?.querySelector(".role-label")?.textContent ?? undefined,
        failed: node?.classList.contains("failed"),
      };
    };
    expect(bubble()).toEqual({ label: "queued…", failed: false });
    expect(failLocalEcho(harness.state, "c1")).toBe(true);
    harness.draw();
    expect(bubble()).toEqual({ label: "not delivered", failed: true });
    expect(retryLocalEcho(harness.state, "c1")).toBe(true);
    harness.draw();
    expect(bubble()).toEqual({ label: "queued…", failed: false });
  });
});
