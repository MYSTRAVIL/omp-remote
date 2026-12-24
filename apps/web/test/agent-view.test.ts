import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AgentRow, SessionMeta } from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { installSessionHistory } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import { AppStore } from "../src/core/store";
import type { MessageEntry } from "../src/core/transcript";
import { agentStatusText } from "../src/ui/conversation/running-work";
import {
  NO_HELD_PROMPTS,
  promptStatus,
} from "../src/ui/conversation/session-view";
import type { ControlHandlers } from "../src/ui/handlers";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import { ManualClock } from "./fixtures/manual-clock";
import { type Played, stubMotion } from "./fixtures/motion-stub";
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
});

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "Main session",
  pid: 1,
  startedAt: 0,
};

function agent(over: Partial<AgentRow> & { id: string }): AgentRow {
  return {
    name: over.id,
    kind: "sub",
    status: "running",
    createdAt: 0,
    lastActivity: 0,
    hasTranscript: true,
    ...over,
  };
}

/** One message the view sent a subagent; `reply` settles the send. */
interface ChatSent {
  sessionId: string;
  agentId: string;
  text: string;
  reply: PromiseWithResolvers<boolean>;
}

/** A session with a running subagent, drawn from a real store, with the
 *  app's history and the app's subagent fetch (main.ts) behind it.
 *  `features` is what the machine's agent says it supports, in a
 *  `replayStart`; none sends no `replayStart`. */
function mount(features?: string[], clock?: ManualClock) {
  const store = new AppStore(() => 1_000);
  if (features) store.applyFrame("m1", { t: "replayStart", features });
  store.applyFrame("m1", { t: "sessions", sessions: [META] });
  store.applyFrame("m1", {
    t: "agents",
    sessionId: "s1",
    agents: [
      agent({ id: "main", name: "main", kind: "main", hasTranscript: false }),
      agent({ id: "a1", name: "Scout", parentId: "main", lastActivity: 5 }),
    ],
  });
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  /** The fetches sent, as the app sends them: one out at a time per agent. */
  const sent: { agentId: string; reqId: string }[] = [];
  let fetched = Promise.withResolvers<void>();
  /** The messages sent to subagents, each waiting on its `reply`. */
  const chats: ChatSent[] = [];
  let chatted = Promise.withResolvers<void>();
  const handlers: ControlHandlers = {
    schedule: clock?.schedule,
    now: clock?.now,
    onSelect: () => {},
    onBack: () => {},
    onOverlay: (close) => nav.overlay(close),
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
    onAgentChat: (sessionId, agentId, text) => {
      const reply = Promise.withResolvers<boolean>();
      chats.push({ sessionId, agentId, text, reply });
      chatted.resolve();
      return reply.promise;
    },
    onAgentTranscriptFetch: (sessionId, agentId, lastActivity) => {
      const reqId = `r${sent.length + 1}`;
      if (
        !store.claimAgentTranscriptFetch(
          sessionId,
          agentId,
          reqId,
          lastActivity,
        )
      )
        return;
      sent.push({ agentId, reqId });
      fetched.resolve();
    },
  };
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  // The subagent's view is drawn beside the session's section.
  document.body.append(view.root);
  const draw = (): void => {
    const transcript = store.transcriptFor("s1");
    if (!transcript) throw new Error("no transcript");
    view.update(
      META,
      transcript,
      handlers,
      [],
      { models: [], roles: [] },
      undefined,
      false,
      undefined,
      undefined,
      false,
      store.machineFeatures("m1"),
    );
  };
  draw();
  /** Resolves at the next fetch the view sends. */
  const nextFetch = async (): Promise<{ agentId: string; reqId: string }> => {
    await fetched.promise;
    fetched = Promise.withResolvers<void>();
    const last = sent.at(-1);
    if (!last) throw new Error("no fetch");
    return last;
  };
  /** Resolves at the next message the view sends a subagent. */
  const nextChat = async (): Promise<ChatSent> => {
    await chatted.promise;
    chatted = Promise.withResolvers<void>();
    const last = chats.at(-1);
    if (!last) throw new Error("no message");
    return last;
  };
  return { store, history, view, draw, nextFetch, nextChat };
}

/** The subagent's view, or undefined while the session shows. */
function agentView(view: SessionView): HTMLElement | undefined {
  flushSync();
  return (
    view.root.querySelector<HTMLElement>("section.agent-view") ?? undefined
  );
}

/** Tap the strip's tile, then the subagent in the agent tree. */
async function openScout(
  view: SessionView,
  history: FakeHistory,
): Promise<HTMLElement> {
  flushSync();
  const tile = view.node.querySelector<HTMLButtonElement>(
    ".jobs-strip button.tile",
  );
  if (!tile) throw new Error("no subagent tile");
  tile.click();
  // The tree is a Hardpoint dialog: its layers mount, then it opens.
  await tick();
  await tick();
  flushSync();
  const tree = [
    ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
  ].at(-1);
  const scout = [
    ...(tree?.querySelectorAll<HTMLButtonElement>("button.agent") ?? []),
  ].find((node) => node.textContent?.includes("Scout"));
  if (!scout) throw new Error("Scout is not in the agent tree");
  scout.click();
  // The tree's entry goes as the view's takes its place.
  history.flush();
  const shown = agentView(view);
  if (!shown) throw new Error("the subagent's view did not open");
  return shown;
}

test("a subagent opens over its session, drawn as a session is, and Back returns to the session", async () => {
  const { store, history, view, draw, nextFetch } = mount(
    undefined,
    new ManualClock(),
  );
  const shown = await openScout(view, history);

  // It takes the session's place: its header names the subagent, the session
  // under it is out of reach, and one history entry stands for it.
  expect(shown.querySelector("h1")?.textContent).toBe("Scout");
  expect(
    shown
      .querySelector(".session-header .status")
      ?.textContent?.startsWith(`${agentStatusText({ status: "running" })} · `),
  ).toBe(true);
  expect(view.node.inert).toBe(true);
  expect(history.position()).toBe(1);
  // Nothing says "loading" yet: the line waits Hardpoint's delay.
  expect(shown.querySelector(".feed .agent-note")).toBeNull();

  // Its rows arrive in a feed like the session's.
  const { agentId, reqId } = await nextFetch();
  expect(agentId).toBe("a1");
  store.applyFrame("m1", {
    t: "agentTranscript",
    sessionId: "s1",
    agentId: "a1",
    reqId,
    frames: [
      {
        t: "msg",
        sessionId: "s1",
        phase: "end",
        msgId: "u1",
        role: "user",
        text: "Find the parser",
      },
      {
        t: "msg",
        sessionId: "s1",
        phase: "end",
        msgId: "x1",
        role: "assistant",
        text: "Reading src/parser.ts",
      },
    ],
    older: false,
  });
  draw();
  const column = agentView(view)?.querySelector(".feed > .conversation-column");
  expect(column?.textContent).toContain("Find the parser");
  expect(column?.textContent).toContain("Reading src/parser.ts");

  // Back: the session shows again, its entry is gone, and the conversation
  // takes the focus the view had.
  agentView(view)
    ?.querySelector<HTMLButtonElement>('button[aria-label="Back to session"]')
    ?.click();
  history.flush();
  expect(agentView(view)).toBeUndefined();
  expect(view.node.inert).toBe(false);
  expect(history.position()).toBe(0);
  await tick();
  expect(document.activeElement === view.node.querySelector(".feed")).toBe(
    true,
  );
});

test("the back gesture and Escape return to the session; another session showing closes the view", async () => {
  const { history, view } = mount();

  await openScout(view, history);
  pressBack(history);
  expect(agentView(view)).toBeUndefined();
  expect(view.node.inert).toBe(false);
  expect(history.leftApp).toBe(false);

  const shown = await openScout(view, history);
  shown
    .querySelector("h1")
    ?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  history.flush();
  expect(agentView(view)).toBeUndefined();
  expect(history.position()).toBe(0);

  await openScout(view, history);
  view.hide();
  history.flush();
  expect(agentView(view)).toBeUndefined();
  expect(history.position()).toBe(0);
});

/** The subagent view's status line over its feed ("Loading the transcript…",
 *  "No rows yet."), or undefined while it says nothing. */
function note(view: SessionView): string | undefined {
  return (
    agentView(view)?.querySelector(".feed .agent-note")?.textContent ??
    undefined
  );
}

/** `agentTranscript` frame answering fetch `reqId` with `texts` as the assistant's rows. */
function answer(store: AppStore, reqId: string, texts: string[]): void {
  store.applyFrame("m1", {
    t: "agentTranscript",
    sessionId: "s1",
    agentId: "a1",
    reqId,
    frames: texts.map((text, i) => ({
      t: "msg" as const,
      sessionId: "s1",
      phase: "end" as const,
      msgId: `x${i}`,
      role: "assistant" as const,
      text,
    })),
    older: false,
  });
}

test("the subagent's loading line shows after 300 ms, and rows arriving after it showed replace it at once", async () => {
  const clock = new ManualClock();
  const { store, history, view, draw, nextFetch } = mount(undefined, clock);
  await openScout(view, history);
  const { reqId } = await nextFetch();
  draw();

  clock.advance(299);
  expect(note(view)).toBeUndefined();
  clock.advance(1);
  expect(note(view)).toBe("Loading the transcript…");

  answer(store, reqId, ["Reading src/parser.ts"]);
  draw();
  expect(note(view)).toBeUndefined();
  expect(agentView(view)?.querySelector(".feed")?.textContent).toContain(
    "Reading src/parser.ts",
  );
});

test("an empty answer after the loading line showed waits out its 400 ms hold before saying there are no rows", async () => {
  const clock = new ManualClock();
  const { store, history, view, draw, nextFetch } = mount(undefined, clock);
  await openScout(view, history);
  const { reqId } = await nextFetch();
  draw();
  clock.advance(300);
  expect(note(view)).toBe("Loading the transcript…");

  // The answer lands at once, with the line 0 ms into its hold.
  answer(store, reqId, []);
  draw();
  expect(note(view)).toBe("Loading the transcript…");
  clock.advance(399);
  expect(note(view)).toBe("Loading the transcript…");
  clock.advance(1);
  expect(note(view)).toBe("No rows yet.");
});

test("an answer before 300 ms never shows the loading line", async () => {
  const clock = new ManualClock();
  const { store, history, view, draw, nextFetch } = mount(undefined, clock);
  await openScout(view, history);
  const { reqId } = await nextFetch();
  draw();
  clock.advance(299);
  expect(note(view)).toBeUndefined();

  answer(store, reqId, []);
  draw();
  expect(note(view)).toBe("No rows yet.");
  clock.advance(1_000);
  expect(note(view)).toBe("No rows yet.");
});

/** The panel's own animation on `node` (Svelte starts each transition with a
 *  zero-length one first), once Svelte has started it a few microtasks on. */
async function panelMove(
  played: Played[],
  node: Element,
  nth: number,
): Promise<Played | undefined> {
  const moves = (): Played[] =>
    played.filter(
      (item) =>
        item.node === node &&
        typeof item.options.duration === "number" &&
        item.options.duration > 0,
    );
  for (let turn = 0; turn < 20 && moves().length <= nth; turn += 1)
    await Promise.resolve();
  return moves()[nth];
}

test("the subagent's view comes in from the right and leaves to the right, on the page tokens; the conversation takes focus as it leaves", async () => {
  const motion = stubMotion();
  try {
    const { history, view } = mount();
    const shown = await openScout(view, history);
    const opening = await panelMove(motion.played, shown, 0);
    expect(opening?.options.duration).toBe(160);
    expect(opening?.keyframes[0]).toMatchObject({
      opacity: "0",
      transform: "translateX(16px)",
    });
    expect(opening?.keyframes.at(-1)).toMatchObject({
      opacity: "1",
      transform: "translateX(0px)",
    });
    opening?.finish();

    // Back pressed: it has the focus (a tap or a key gives it that).
    const back = shown.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to session"]',
    );
    back?.focus();
    back?.click();
    history.flush();
    const closing = await panelMove(motion.played, shown, 1);
    expect(closing?.options.duration).toBe(110);
    expect(closing?.keyframes[0]).toMatchObject({
      opacity: "1",
      transform: "translateX(0px)",
    });
    expect(closing?.keyframes.at(-1)).toMatchObject({
      opacity: "0",
      transform: "translateX(16px)",
    });
    // It covers the session until it is out, and the session is in reach
    // again: the conversation has the focus the leaving view had.
    expect(agentView(view) === shown).toBe(true);
    expect(view.node.inert).toBe(false);
    await tick();
    expect(document.activeElement === view.node.querySelector(".feed")).toBe(
      true,
    );
    closing?.finish();
    expect(agentView(view)).toBeUndefined();
  } finally {
    motion.restore();
  }
});

/** The subagent view's message bar, or undefined while it has none. */
function messageBar(
  shown: HTMLElement | undefined,
): HTMLFormElement | undefined {
  return shown?.querySelector<HTMLFormElement>("form") ?? undefined;
}

/** The bar's text box, found by its name. */
function messageInput(
  shown: HTMLElement | undefined,
): HTMLTextAreaElement | undefined {
  return (
    messageBar(shown)?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Scout"]',
    ) ?? undefined
  );
}

/** The bar's one button: Send. */
function sendButton(shown: HTMLElement | undefined): HTMLButtonElement {
  const button = messageBar(shown)?.querySelector<HTMLButtonElement>("button");
  if (!button) throw new Error("no Send button");
  return button;
}

/** Type `text` into `input` as the user does: the input event follows. */
function type(input: HTMLTextAreaElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

/** Let the promise chain a send awaits settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  flushSync();
}

/** What the bar says in its status lines now. */
function barStatus(shown: HTMLElement | undefined): string {
  return [...(messageBar(shown)?.querySelectorAll('[role="status"]') ?? [])]
    .map((node) => node.textContent?.trim() ?? "")
    .join(" ")
    .trim();
}

/** A message this phone sent, as its bubble's label words it in `state`. */
function echoLabel(state: Pick<MessageEntry, "pending" | "failed">): string {
  return promptStatus(
    {
      kind: "message",
      msgId: "echo",
      role: "user",
      text: "",
      streaming: false,
      clientId: "c1",
      ...state,
    },
    NO_HELD_PROMPTS,
  );
}

test("the message bar shows only where the session's machine takes messages for subagents", async () => {
  const { store, history, view, draw } = mount(["agents"]);
  const shown = await openScout(view, history);
  expect(messageBar(shown)).toBeUndefined();

  // The machine's agent says it takes them now: the bar shows under the feed.
  store.applyFrame("m1", {
    t: "replayStart",
    features: ["agents", "agentChat"],
  });
  draw();
  expect(messageInput(agentView(view))).toBeDefined();

  // A machine that names no features gets no bar.
  const other = mount();
  expect(
    messageBar(await openScout(other.view, other.history)),
  ).toBeUndefined();
});

test("Send sends the trimmed message: the input clears once the phone took it, and keeps it when not", async () => {
  const { store, history, view, draw, nextFetch, nextChat } = mount([
    "agentChat",
  ]);
  const shown = await openScout(view, history);
  const input = messageInput(shown);
  if (!input) throw new Error("no message bar");

  // Until its first rows are in, Send waits: a message sent now could not
  // tell its own row from an earlier one with the same words.
  type(input, "Check the lexer too");
  expect(sendButton(shown).disabled).toBe(true);
  const { reqId } = await nextFetch();
  store.applyFrame("m1", {
    t: "agentTranscript",
    sessionId: "s1",
    agentId: "a1",
    reqId,
    frames: [],
    older: false,
  });
  draw();
  flushSync();
  expect(sendButton(shown).disabled).toBe(false);

  // Nothing to send: Send does nothing.
  type(input, "  \n ");
  expect(sendButton(shown).disabled).toBe(true);

  input.focus();
  type(input, "  Check the lexer too \n");
  sendButton(shown).click();
  const first = await nextChat();
  expect([first.sessionId, first.agentId, first.text]).toEqual([
    "s1",
    "a1",
    "Check the lexer too",
  ]);
  flushSync();
  expect(sendButton(shown).getAttribute("aria-busy")).toBe("true");
  first.reply.resolve(true);
  await settle();
  expect(input.value).toBe("");
  expect(sendButton(shown).getAttribute("aria-busy")).toBe("false");
  expect(document.activeElement === input).toBe(true);

  // Not taken: the draft stays, and the bar says it was not sent.
  type(input, "And the parser");
  sendButton(shown).click();
  const second = await nextChat();
  second.reply.resolve(false);
  await settle();
  expect(input.value).toBe("And the parser");
  expect(barStatus(shown)).toContain("not sent");

  // Typing again clears that word.
  type(input, "And the parser, please");
  expect(barStatus(shown)).toBe("");
});

test("a message sent shows as the session's prompts do, and as not delivered once refused", async () => {
  const { store, history, view, draw } = mount(["agentChat"]);
  await openScout(view, history);
  const bubble = (): HTMLElement | undefined =>
    agentView(view)?.querySelector<HTMLElement>(".feed .message-user") ??
    undefined;

  // Before any row was fetched, the echo shows, steering in.
  store.addAgentChat("s1", "a1", "Check the lexer too", "c1");
  draw();
  expect(bubble()?.textContent).toContain("Check the lexer too");
  expect(bubble()?.querySelector(".role-label")?.textContent).toBe(
    echoLabel({ pending: "steer" }),
  );
  expect(
    messageBar(agentView(view))?.querySelector('[role="alert"]'),
  ).toBeNull();

  // The host refused it: the bar says why, and the bubble is not delivered.
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "agentChat",
    code: "control-failed",
    message:
      'agent a1: Error: Agent "a1" is idle and cannot be revived (no reviver registered).',
    clientId: "c1",
  });
  draw();
  expect(
    messageBar(agentView(view))?.querySelector('[role="alert"]')?.textContent,
  ).toContain("cannot be revived");
  expect(bubble()?.querySelector(".role-label")?.textContent).toBe(
    echoLabel({ failed: true }),
  );
  // Nothing here offers to resend it.
  expect(bubble()?.querySelector(".resend-button")).toBeNull();
});

test("the bar locks, saying why, once the session ended", async () => {
  const { store, history, view, draw } = mount(["agentChat"]);
  await openScout(view, history);
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  draw();
  const shown = agentView(view);
  const input = messageInput(shown);
  expect(input?.disabled).toBe(true);
  expect(sendButton(shown).disabled).toBe(true);
  const reason = input?.getAttribute("aria-describedby");
  expect(
    reason ? shown?.querySelector(`[id="${reason}"]`)?.textContent : "",
  ).not.toBe("");
});
