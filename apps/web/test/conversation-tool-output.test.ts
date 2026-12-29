import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  SessionMeta,
  ToolDiffFile,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import type { OverlayEntry } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type ToolEntry,
  type ToolOutput,
  type TranscriptState,
  buildTranscript,
} from "../src/core/transcript";
import type { ToolCardProps } from "../src/ui/conversation/tool-card";
import type { ControlHandlers } from "../src/ui/handlers";
import { type CardIsland, mountToolCard } from "./fixtures/islands.svelte";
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
/** The cards a test mounted, unmounted after it. */
const mounted: CardIsland<ToolCardProps>[] = [];
afterEach(() => {
  disposeViews();
  for (const card of mounted.splice(0)) card.destroy();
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

/** The handlers, recording each `onToolOutputFetch` as "session call". */
function handlersFor(asked: string[]): ControlHandlers {
  return {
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
    onToolOutputFetch: (sessionId, callId) =>
      asked.push(`${sessionId} ${callId}`),
  };
}

/** An ended bash call "c1" whose preview was cut when `truncated`. */
function bashEnd(truncated?: true, diff?: ToolDiffFile[]): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId: "c1",
    name: "bash",
    status: "done",
    preview: "line 1\nline 2",
    title: "ls",
    truncated,
    diff,
  };
}

/** The transcript of `frame`, its one tool call's output set to `output`. */
function transcript(frame: UplinkFrame, output?: ToolOutput): TranscriptState {
  const state = buildTranscript([frame]);
  const entry = state.entries[0];
  if (entry?.kind !== "tool") throw new Error("no tool entry");
  entry.output = output;
  return state;
}

/** The one tool call of `transcript(frame, output)`. */
function call(frame: UplinkFrame, output?: ToolOutput): ToolEntry {
  const entry = transcript(frame, output).entries[0];
  if (entry?.kind !== "tool") throw new Error("no tool entry");
  return entry;
}

/** A tool card on screen, as the transcript mounts it; `draw` hands it the
 *  call again, a new object each time, as each frame does. `fetched` counts
 *  the taps on Show full output. */
class Card {
  fetched = 0;
  readonly island: CardIsland<ToolCardProps>;

  constructor(entry: ToolEntry) {
    this.island = mountToolCard({
      entry,
      open: true,
      onToggle: () => {},
      onFetchOutput: () => {
        this.fetched += 1;
      },
    });
    mounted.push(this.island);
    document.body.append(this.island.node);
  }

  get node(): HTMLElement {
    return this.island.node;
  }

  draw(entry: ToolEntry): HTMLElement {
    this.island.props.entry = { ...entry };
    flushSync();
    return this.island.node;
  }
}

/** The session view, which asks the host for a call's whole output. */
class Harness {
  readonly asked: string[] = [];
  readonly handlers = handlersFor(this.asked);
  readonly view = new SessionView(
    META,
    this.handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );

  constructor() {
    document.body.append(this.view.node);
  }

  draw(state: TranscriptState): HTMLElement {
    this.view.update(META, state, this.handlers, [], {
      models: [],
      roles: [],
    });
    const card = this.view.node.querySelector<HTMLElement>(".tool-card");
    if (!card) throw new Error("no tool card drawn");
    return card;
  }
}

function moreButton(card: HTMLElement): HTMLButtonElement | null {
  return card.querySelector<HTMLButtonElement>(".tool-more-button");
}

test("a card whose output was not cut offers no full output", () => {
  const card = new Card(call(bashEnd())).node;
  expect(moreButton(card) === null).toBe(true);
  expect(card.textContent).not.toContain("Show full output");
});

test("a cut card offers its full output; a tap asks for that call", () => {
  const harness = new Harness();
  const card = harness.draw(transcript(bashEnd(true)));
  const button = moreButton(card);
  expect(button?.textContent).toBe("Show full output");
  expect(button?.disabled).toBe(false);
  expect(harness.asked).toEqual([]);
  button?.click();
  expect(harness.asked).toEqual(["s1 c1"]);
});

test("while the fetch is out the button waits, disabled", () => {
  const card = new Card(call(bashEnd(true)));
  for (const status of ["wanted", "asked", "loading"] as const) {
    const node = card.draw(
      call(bashEnd(true), { status, chunks: [], count: 0 }),
    );
    expect(moreButton(node)?.textContent).not.toBe("Show full output");
    expect(moreButton(node)?.disabled).toBe(true);
  }
  // A tap on the disabled button asks for nothing.
  moreButton(card.node)?.click();
  expect(card.fetched).toBe(0);
});

test("the whole output replaces the preview in the pre, and the button goes", () => {
  const card = new Card(call(bashEnd(true)));
  const full = "line 1\nline 2\nline 3\nline 4";
  const node = card.draw(
    call(bashEnd(true), {
      status: "ready",
      chunks: [],
      count: 1,
      text: full,
    }),
  );
  const pre = node.querySelector<HTMLElement>(".tool-preview");
  expect(pre?.textContent).toBe(full);
  expect(pre?.hidden).toBe(false);
  expect(moreButton(node) === null).toBe(true);
});

test("an edit's whole output shows below its diff, which stays", () => {
  const diff: ToolDiffFile[] = [
    { path: "/repo/a.ts", lines: [{ kind: "add", line: 1, text: "x();" }] },
  ];
  const card = new Card(
    call(bashEnd(true, diff), {
      status: "ready",
      chunks: [],
      count: 1,
      text: "whole",
    }),
  ).node;
  const pre = card.querySelector<HTMLElement>(".tool-preview");
  expect(pre?.hidden).toBe(false);
  expect(pre?.textContent).toBe("whole");
  const shown = card.querySelector(".tool-diff");
  expect(shown?.querySelectorAll(".tool-diff-line").length).toBe(1);
  expect(
    shown && pre ? shown.compareDocumentPosition(pre) & 4 : 0,
  ).toBeTruthy();
});

test("an expired output says so, with no button", () => {
  const card = new Card(
    call(bashEnd(true), { status: "expired", chunks: [], count: 0 }),
  ).node;
  expect(moreButton(card) === null).toBe(true);
  expect(card.textContent).toContain("No longer available");
  expect(card.querySelector(".tool-preview")?.textContent).toBe(
    "line 1\nline 2",
  );
});

test("Show full output asks for the call's output and never toggles the card", () => {
  const card = new Card(call(bashEnd(true)));
  const details = card.node;
  if (!(details instanceof HTMLDetailsElement)) throw new Error("no details");
  expect(details.open).toBe(true);
  moreButton(details)?.click();
  expect(card.fetched).toBe(1);
  expect(details.open).toBe(true);
});

test("a running card's update keeps its nodes, its open state and its scroll", () => {
  const running = (preview: string): ToolEntry => ({
    kind: "tool",
    callId: "c1",
    name: "bash",
    status: "running",
    preview,
    title: "ls",
    done: false,
  });
  const card = new Card(running("line 1"));
  const details = card.node;
  if (!(details instanceof HTMLDetailsElement)) throw new Error("no details");
  const pre = details.querySelector<HTMLElement>(".tool-preview");
  if (!pre) throw new Error("no preview");
  pre.scrollTop = 120;
  card.draw(running("line 1\nline 2"));
  expect(details.open).toBe(true);
  expect(details.querySelector(".tool-preview") === pre).toBe(true);
  expect(pre.textContent).toBe("line 1\nline 2");
  expect(pre.scrollTop).toBe(120);
  // The reader closed it: the next update leaves it closed.
  details.open = false;
  card.draw(running("line 1\nline 2\nline 3"));
  expect(details.open).toBe(false);
  expect(card.island.props.open).toBe(false);
});

test("a wanted output is asked for again on every draw", () => {
  const harness = new Harness();
  for (let i = 0; i < 2; i++)
    harness.draw(
      transcript(bashEnd(true), { status: "wanted", chunks: [], count: 0 }),
    );
  expect(harness.asked).toEqual(["s1 c1", "s1 c1"]);
  // Once asked, a draw does not ask again.
  harness.draw(
    transcript(bashEnd(true), { status: "asked", chunks: [], count: 0 }),
  );
  expect(harness.asked).toEqual(["s1 c1", "s1 c1"]);
});
