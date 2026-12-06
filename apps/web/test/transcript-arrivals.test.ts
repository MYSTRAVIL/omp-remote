import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { MsgFrame, SessionMeta, UplinkFrame } from "@omp-remote/protocol";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import type { OverlayEntry } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import { AppStore } from "../src/core/store";
import type { MessageEntry, ToolEntry } from "../src/core/transcript";
import { entryKey } from "../src/core/transcript-window";
import { Arrivals } from "../src/ui/conversation/arrivals";
import type { TranscriptRow } from "../src/ui/conversation/session-view";
import type { ControlHandlers } from "../src/ui/handlers";
import { stubMotion } from "./fixtures/motion-stub";
import { SessionView } from "./fixtures/session-view.svelte";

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

const views: SessionView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  document.body.replaceChildren();
  localStorage.clear();
});

// ---- Which rows arrive (Arrivals) ------------------------------------------

/** A message row as the transcript draws it. */
function said(
  msgId: string,
  role: string,
  text: string,
  clientId?: string,
): TranscriptRow {
  const entry: MessageEntry = {
    kind: "message",
    msgId,
    role,
    text,
    streaming: false,
    ...(clientId === undefined ? {} : { clientId }),
  };
  return { key: entryKey(entry), entry };
}

/** A tool card's row. */
function ran(callId: string): TranscriptRow {
  const entry: ToolEntry = {
    kind: "tool",
    callId,
    name: "bash",
    status: "done",
    preview: "",
    title: "ls",
    done: true,
  };
  return { key: entryKey(entry), entry };
}

const keys = (rows: readonly TranscriptRow[]): string[] =>
  rows.map((row) => row.key);

test("the first draw and every draw while the machine sends history only take rows in", () => {
  const arrivals = new Arrivals();
  const u1 = said("u1", "user", "Fix the login");
  const a1 = said("a1", "assistant", "Looking");
  expect([...arrivals.next([u1, a1], false)]).toEqual([]);
  // The machine syncs: what it sends meanwhile is history, however new.
  const t1 = ran("t1");
  const a2 = said("a2", "assistant", "Fixed");
  expect([...arrivals.next([u1, a1, t1, a2], true)]).toEqual([]);
  // Once it is done, that history is seen; a row after it arrives.
  const a3 = said("a3", "assistant", "Also the logout");
  expect([...arrivals.next([u1, a1, t1, a2, a3], false)]).toEqual(keys([a3]));
  // Its streamed text is the same row: nothing arrives again.
  const streamed = said("a3", "assistant", "Also the logout, done");
  expect([...arrivals.next([u1, a1, t1, a2, streamed], false)]).toEqual([]);
});

test("rows drawn above every row seen are an earlier page; rows below one arrive, between seen rows too", () => {
  const arrivals = new Arrivals();
  const a3 = said("a3", "assistant", "Third");
  const a4 = said("a4", "assistant", "Fourth");
  arrivals.next([a3, a4], false);
  // "Show earlier" (or the host's older page) lands above as a call ends below.
  const u1 = said("u1", "user", "First");
  const a2 = said("a2", "assistant", "Second");
  const t5 = ran("t5");
  expect([...arrivals.next([u1, a2, a3, a4, t5], false)]).toEqual(keys([t5]));
  // A host row lands above the prompts still waiting, which were drawn.
  const echo = said("pending-1", "user", "Next", "c1");
  arrivals.next([u1, a2, a3, a4, t5, echo], false);
  const a6 = said("a6", "assistant", "Sixth");
  expect([...arrivals.next([u1, a2, a3, a4, t5, a6, echo], false)]).toEqual(
    keys([a6]),
  );
  // A row the window dropped and draws again was seen.
  arrivals.next([a6, echo], false);
  expect([...arrivals.next([a4, t5, a6, echo], false)]).toEqual([]);
});

test("an echo the host confirms under its own id does not arrive again", () => {
  const arrivals = new Arrivals();
  const a1 = said("a1", "assistant", "Ready");
  arrivals.next([a1], false);
  // The echo of a prompt this phone sent arrives as it is drawn.
  const echo = said("pending-1", "user", "use tabs", "c1");
  expect([...arrivals.next([a1, echo], false)]).toEqual(keys([echo]));
  // Confirmed, it takes the host's id and keeps its clientId, whatever words
  // omp's copy has: the bubble is on screen already.
  const confirmed = said("u1", "user", "use tabs please", "c1");
  expect([...arrivals.next([a1, confirmed], false)]).toEqual([]);
  // A prompt with the same words sent again is a new echo: it arrives.
  const again = said("pending-2", "user", "use tabs", "c2");
  expect([...arrivals.next([a1, confirmed, again], false)]).toEqual(
    keys([again]),
  );
});

test("a subagent's echo giving way to its fetched row does not arrive again; the same words sent again do", () => {
  const arrivals = new Arrivals();
  const u1 = said("u1", "user", "Find the parser");
  const x1 = said("x1", "assistant", "Reading src/parser.ts");
  arrivals.next([u1, x1], false);
  const echo = said("pending-1", "user", "Look in src/lib too", "c1");
  expect([...arrivals.next([u1, x1, echo], false)]).toEqual(keys([echo]));
  // A re-fetch holds the message (its own key, no clientId, the words as
  // omp keeps them) and the reply to it; the echo goes.
  const u2 = said("u2", "user", "Look in src/lib too\r\n");
  const x2 = said("x2", "assistant", "Found it");
  expect([...arrivals.next([u1, x1, u2, x2], false)]).toEqual(keys([x2]));
  // The same words sent again: a new echo, then its own fetched row, which
  // its echo stood for.
  const again = said("pending-2", "user", "Look in src/lib too", "c2");
  expect([...arrivals.next([u1, x1, u2, x2, again], false)]).toEqual(
    keys([again]),
  );
  const u3 = said("u3", "user", "Look in src/lib too");
  expect([...arrivals.next([u1, x1, u2, x2, u3], false)]).toEqual([]);
  // New words typed at the desk arrive.
  const u4 = said("u4", "user", "Stop there");
  expect([...arrivals.next([u1, x1, u2, x2, u3, u4], false)]).toEqual(
    keys([u4]),
  );
});

test("after an empty first draw, and once every row went (omp's /clear), every new row arrives", () => {
  const arrivals = new Arrivals();
  arrivals.next([], false);
  const echo = said("pending-1", "user", "Start", "c1");
  const a1 = said("a1", "assistant", "Starting");
  expect([...arrivals.next([echo, a1], false)]).toEqual(keys([echo, a1]));
  // /clear: the host's rows go, then the new ones come.
  arrivals.next([], false);
  const n1 = said("n1", "assistant", "Cleared");
  const t1 = ran("t1");
  expect([...arrivals.next([n1, t1], false)]).toEqual(keys([n1, t1]));
});

// ---- The fade, from the store's frames --------------------------------------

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

function say(
  msgId: string,
  role: "user" | "assistant",
  text: string,
  phase: "start" | "update" | "end" = "end",
): MsgFrame {
  return { t: "msg", sessionId: "s1", msgId, role, phase, text };
}

function call(callId: string): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId,
    name: "bash",
    status: "done",
    preview: `out ${callId}`,
    title: `cmd ${callId}`,
  };
}

/** A session drawn from a real store, as the workspace draws it: `draw`
 *  hands the view the store's transcript after each frame. */
function mountSession(chat = new ChatPreferences()) {
  const store = new AppStore(() => 1_000);
  store.applyFrame("m1", { t: "sessions", sessions: [META] });
  const view = new SessionView(
    META,
    HANDLERS,
    new ComposerPreferences(),
    chat,
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  /** `loading`: the machine still sends the session's history. */
  const draw = (loading = false): void => {
    const transcript = store.transcriptFor("s1");
    if (!transcript) throw new Error("no transcript");
    view.update(
      META,
      transcript,
      HANDLERS,
      [],
      { models: [], roles: [] },
      undefined,
      false,
      undefined,
      undefined,
      loading,
    );
  };
  return { store, view, draw };
}

/** The transcript's row (its entry's root) showing `text`. */
function rowOf(view: SessionView, text: string): Element | undefined {
  const transcript = view.node.querySelector(".transcript");
  return [...(transcript?.children ?? [])].find((row) =>
    row.textContent?.includes(text),
  );
}

/** The session's history, as its machine replays it, then done. */
function replayHistory(
  store: AppStore,
  draw: (loading?: boolean) => void,
): void {
  store.applyFrame("m1", say("u1", "user", "Fix the login"));
  store.applyFrame("m1", call("t1"));
  store.applyFrame("m1", say("a1", "assistant", "Fixed it"));
  draw(true);
  draw(false);
}

test("a reply after the history fades in where it lands, once, on its opacity alone at --dur-arrive; its streamed text and the history play nothing", () => {
  const motion = stubMotion();
  try {
    const { store, view, draw } = mountSession();
    replayHistory(store, draw);
    expect(motion.played).toHaveLength(0);

    store.applyFrame("m1", say("a2", "assistant", "And the logout", "start"));
    draw();
    expect(motion.played).toHaveLength(1);
    const [fade] = motion.played;
    expect(fade?.node === rowOf(view, "And the logout")).toBe(true);
    expect(fade?.options.duration).toBe(150);
    expect(fade?.keyframes[0]).toEqual({ opacity: 0 });
    expect(
      fade?.keyframes.flatMap((frame) => Object.keys(frame)),
    ).not.toContain("transform");

    store.applyFrame(
      "m1",
      say("a2", "assistant", "And the logout, done", "update"),
    );
    draw();
    store.applyFrame(
      "m1",
      say("a2", "assistant", "And the logout, done.", "end"),
    );
    draw();
    expect(motion.played).toHaveLength(1);
  } finally {
    motion.restore();
  }
});

test("a prompt's echo fades in as it is sent; the host taking it in under its own id plays nothing more", () => {
  const motion = stubMotion();
  try {
    const { store, view, draw } = mountSession();
    replayHistory(store, draw);

    store.addPendingPrompt("s1", "Now the signup", "followUp", "c1");
    draw();
    const echo = rowOf(view, "Now the signup");
    expect(motion.played).toHaveLength(1);
    expect(motion.played[0]?.node === echo).toBe(true);

    // omp takes it in: the host's row, under the host's id, is drawn anew.
    store.applyFrame("m1", {
      ...say("u2", "user", "Now the signup"),
      clientId: "c1",
    });
    draw();
    expect(rowOf(view, "Now the signup") === echo).toBe(false);
    expect(motion.played).toHaveLength(1);
  } finally {
    motion.restore();
  }
});

test("calls folding under a group line are drawn again there without fading twice", () => {
  const motion = stubMotion();
  try {
    const chat = new ChatPreferences();
    const { store, view, draw } = mountSession(chat);
    replayHistory(store, draw);

    // Two calls and the reply after them land in one draw.
    store.applyFrame("m1", call("t2"));
    store.applyFrame("m1", call("t3"));
    store.applyFrame("m1", say("a2", "assistant", "Both pass"));
    draw();
    expect(motion.played).toHaveLength(3);

    // Grouping from two calls folds them under a line: their cards are new
    // elements there, and seen.
    chat.setToolGrouping("2");
    expect(view.node.querySelector(".transcript .tool-group")).not.toBeNull();
    expect(motion.played).toHaveLength(3);
  } finally {
    motion.restore();
  }
});

test("a group line whose calls all land in one draw fades in as one", () => {
  const motion = stubMotion();
  try {
    const chat = new ChatPreferences();
    chat.setToolGrouping("2");
    const { store, view, draw } = mountSession(chat);
    replayHistory(store, draw);
    expect(motion.played).toHaveLength(0);

    store.applyFrame("m1", call("t2"));
    store.applyFrame("m1", call("t3"));
    store.applyFrame("m1", say("a2", "assistant", "Both pass"));
    draw();
    const group = view.node.querySelector(".transcript .tool-group");
    expect(group).not.toBeNull();
    expect(motion.played.some((fade) => fade.node === group)).toBe(true);
    expect(
      motion.played.some((fade) => fade.node === rowOf(view, "Both pass")),
    ).toBe(true);
  } finally {
    motion.restore();
  }
});

test("rows that came in while the view was hidden are history when it shows again; a reply after that fades in", () => {
  const motion = stubMotion();
  try {
    const { store, view, draw } = mountSession();
    replayHistory(store, draw);

    view.hide();
    store.applyFrame("m1", say("a2", "assistant", "While you were away"));
    store.applyFrame("m1", say("a3", "assistant", "And more"));
    draw();
    expect(rowOf(view, "And more")).toBeDefined();
    expect(motion.played).toHaveLength(0);

    store.applyFrame("m1", say("a4", "assistant", "Welcome back"));
    draw();
    expect(motion.played).toHaveLength(1);
    expect(motion.played[0]?.node === rowOf(view, "Welcome back")).toBe(true);
  } finally {
    motion.restore();
  }
});

test("an entry fades in once, though it draws a new root (its role changed)", () => {
  const motion = stubMotion();
  try {
    const { store, view, draw } = mountSession();
    replayHistory(store, draw);

    store.applyFrame("m1", {
      t: "msg",
      sessionId: "s1",
      msgId: "a2",
      role: "thinking",
      phase: "start",
      text: "Weighing it",
    });
    draw();
    expect(motion.played).toHaveLength(1);
    const thinking = rowOf(view, "Weighing it");

    store.applyFrame("m1", say("a2", "assistant", "Weighing it", "end"));
    draw();
    expect(rowOf(view, "Weighing it") === thinking).toBe(false);
    expect(motion.played).toHaveLength(1);
  } finally {
    motion.restore();
  }
});
