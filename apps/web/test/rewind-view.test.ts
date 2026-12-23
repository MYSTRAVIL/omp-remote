import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  BTW_INJECT_KIND,
  type ControlFrame,
  type DownlinkFrame,
  type MsgFrame,
  type SealedFrame,
  type SessionMeta,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { installSessionHistory } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import { rewindHandlers } from "../src/core/rewind";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { FakeHistory } from "./fixtures/fake-history";
import { ManualClock } from "./fixtures/manual-clock";
import { SessionView } from "./fixtures/session-view.svelte";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => {
  GlobalRegistrator.register();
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

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "Main session",
  pid: 1,
  startedAt: 0,
  controls: ["rewind"],
};

interface MountOptions {
  meta?: Partial<SessionMeta>;
  features?: string[];
}

interface App {
  store: AppStore;
  clock: ManualClock;
  /** The frames that went out. */
  sent: (ControlFrame | DownlinkFrame)[];
  view: SessionView;
  /** Draw the session as the store has it now. */
  draw(): void;
  /** The host sends `frames`; the view draws what they changed. */
  host(...frames: SealedFrame[]): void;
  msg(msgId: string, role: string, text: string, kind?: string): MsgFrame;
  /** The `clientId` of the last frame of type `t` that went out. */
  idOf(t: "rewindTo" | "treeFetch"): string;
  /** The message box. */
  input: HTMLTextAreaElement;
}

/** A session of two turns, drawn from a real store with the app's rewind
 *  handlers behind it, on a clock the test moves. */
function mount(options: MountOptions = {}): App {
  const meta = { ...META, ...options.meta };
  const store = new AppStore(() => 1_000);
  const clock = new ManualClock();
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const sent: (ControlFrame | DownlinkFrame)[] = [];
  const handlers: ControlHandlers = {
    schedule: clock.schedule,
    now: clock.now,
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
    rewind: rewindHandlers({
      store,
      control: async (_sessionId, frame) => {
        sent.push(frame);
        return true;
      },
      read: (_sessionId, frame) => {
        sent.push(frame);
        return true;
      },
      schedule: clock.schedule,
    }),
  };
  const view = new SessionView(
    meta,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.root);
  const draw = (): void => {
    const transcript = store.transcriptFor("s1");
    if (!transcript) throw new Error("no transcript");
    view.update(
      meta,
      transcript,
      handlers,
      [],
      { models: [], roles: [] },
      undefined,
      false,
      "m1",
      undefined,
      false,
      store.machineFeatures("m1"),
    );
  };
  const host = (...frames: SealedFrame[]): void => {
    for (const frame of frames) store.applyFrame("m1", frame);
    draw();
  };
  const msg: App["msg"] = (msgId, role, text, kind) => ({
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId,
    role,
    text,
    ...(kind === undefined ? {} : { kind }),
  });
  host(
    { t: "replayStart", features: options.features ?? ["rewind"] },
    { t: "sessions", sessions: [meta] },
    msg("u1", "user", "First task"),
    msg("a1", "assistant", "Done"),
    msg("u2", "user", "Second task"),
    msg("a2", "assistant", "Done too"),
  );
  const idOf = (t: "rewindTo" | "treeFetch"): string => {
    const frame = sent.findLast((each) => each.t === t);
    if (frame?.t !== t || frame.clientId === undefined)
      throw new Error(`no ${t} sent`);
    return frame.clientId;
  };
  const input = view.root.querySelector<HTMLTextAreaElement>("textarea.input");
  if (!input) throw new Error("no message box");
  return { store, clock, sent, view, draw, host, msg, idOf, input };
}

/** Hardpoint's overlays draw their content one update after a first open. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    flushSync();
    await tick();
  }
  flushSync();
}

function named(name: string, root: ParentNode = document): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(
      'button, [role="menuitem"], [role="treeitem"], [role="checkbox"]',
    ),
  ].filter(
    (node) =>
      node.getAttribute("aria-label") === name ||
      node.textContent?.trim().replace(/\s+/g, " ") === name,
  );
}

async function press(name: string, root?: ParentNode): Promise<void> {
  const node = named(name, root).at(-1);
  if (!node) throw new Error(`nothing is called ${name}`);
  node.click();
  await settle();
}

/** Open the menu of the message `text` and choose its rewind. */
async function rewindTo(view: SessionView, text: string): Promise<void> {
  const bubble = [...view.root.querySelectorAll(".message-user")].find((node) =>
    node.textContent?.includes(text),
  );
  if (!bubble) throw new Error(`no message ${text}`);
  await press("Message actions", bubble);
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent?.includes("Rewind to here"));
  if (!item) throw new Error("no rewind in the menu");
  item.click();
  await settle();
}

function dialogText(): string {
  return [...document.querySelectorAll('[role="dialog"]')]
    .map((node) => node.textContent?.replace(/\s+/g, " "))
    .join(" | ");
}

const TREE = {
  t: "sessionTree" as const,
  sessionId: "s1",
  leaf: "e2",
  nodes: [
    { id: "e1", parentId: null, kind: "user" as const, text: "First task" },
    { id: "e2", parentId: "e1", kind: "assistant" as const, text: "Done" },
    { id: "e3", parentId: "e2", kind: "user" as const, text: "Second task" },
    { id: "e4", parentId: "e3", kind: "assistant" as const, text: "Done too" },
  ],
};

/** Open the tree from the session's menu and let its answer land. */
async function openTree(app: App): Promise<void> {
  await press("Session options");
  await press("Session tree");
  app.draw();
  app.host({ ...TREE, clientId: app.idOf("treeFetch") });
  await settle();
}

test("rewind is offered only where the bridge and the agent both do it and the session can be reached", async () => {
  const offered = (options: MountOptions): number =>
    named("Message actions", mount(options).view.root).length;
  expect(offered({})).toBe(2);
  expect(offered({ meta: { controls: ["setMode"] } })).toBe(0);
  expect(offered({ features: ["agentChat"] })).toBe(0);
  expect(offered({ meta: { reachable: false } })).toBe(0);
  const app = mount();
  app.host({ t: "bye", sessionId: "s1" });
  expect(named("Message actions", app.view.root)).toHaveLength(0);
});

test("a message omp does not have, and a /btw request, offer no rewind", () => {
  const app = mount();
  app.host(app.msg("b1", "user", "From the side", BTW_INJECT_KIND));
  app.store.addPendingPrompt("s1", "Not there yet", "followUp", "c1");
  app.draw();
  expect(app.view.root.querySelectorAll(".message-user")).toHaveLength(4);
  expect(named("Message actions", app.view.root)).toHaveLength(2);
});

test("an idle session goes back at once, and the message lands in the empty message box", async () => {
  const app = mount();
  await rewindTo(app.view, "Second task");
  expect(app.sent).toEqual([
    {
      t: "rewindTo",
      sessionId: "s1",
      target: { row: "m:u2" },
      clientId: app.idOf("rewindTo"),
    },
  ]);
  app.host(
    { t: "transcriptRewound", sessionId: "s1", dropped: ["m:u2", "m:a2"] },
    {
      t: "rewound",
      sessionId: "s1",
      clientId: app.idOf("rewindTo"),
      draft: "Second task",
    },
  );
  await settle();
  expect(app.input.value).toBe("Second task");
  expect(app.store.transcriptFor("s1")?.rewound).toBeUndefined();
});

test("a draft stays, and the status line says the message was not put back", async () => {
  const app = mount();
  app.input.value = "my own words";
  app.input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  await rewindTo(app.view, "Second task");
  app.host({
    t: "rewound",
    sessionId: "s1",
    clientId: app.idOf("rewindTo"),
    draft: "Second task",
  });
  await settle();
  expect(app.input.value).toBe("my own words");
  expect(
    app.view.root.querySelector(".composer-status")?.textContent,
  ).toContain("not put back");
});

test("a message put back and left untouched gives way to the next move", async () => {
  const app = mount();
  await rewindTo(app.view, "Second task");
  app.host({
    t: "rewound",
    sessionId: "s1",
    clientId: app.idOf("rewindTo"),
    draft: "Second task",
  });
  await settle();
  app.draw();
  await openTree(app);
  await press("Go to the end of this branch");
  await press("Move here");
  expect(app.sent.at(-1)).toMatchObject({ target: { entry: "e4" } });
  app.draw();
  app.host({
    t: "rewound",
    sessionId: "s1",
    clientId: app.idOf("rewindTo"),
  });
  await settle();
  expect(app.input.value).toBe("");
});

test("a working session asks first, names what stops, and Cancel sends nothing", async () => {
  const app = mount();
  const job = (id: string) => ({
    id,
    type: "bash",
    label: id,
    status: "running",
    startMs: 0,
  });
  app.host(
    {
      t: "state",
      sessionId: "s1",
      model: "m",
      streaming: true,
      title: "Main session",
    },
    { t: "jobs", sessionId: "s1", running: [job("a"), job("b")], recent: 0 },
  );
  await rewindTo(app.view, "Second task");
  expect(dialogText()).toContain(
    "This stops the running turn and 2 background jobs.",
  );
  await press("Cancel");
  expect(app.sent).toEqual([]);
  await rewindTo(app.view, "Second task");
  await press("Stop and rewind");
  expect(app.sent).toMatchObject([{ t: "rewindTo", stop: true }]);
});

test("the message says Rewinding… past 300 ms, and that it failed", async () => {
  const app = mount();
  await rewindTo(app.view, "Second task");
  app.draw();
  const label = (): string =>
    [...app.view.root.querySelectorAll(".message-user .role-label")]
      .map((node) => node.textContent)
      .join("");
  app.clock.advance(299);
  flushSync();
  expect(label()).toBe("");
  app.clock.advance(1);
  flushSync();
  expect(label()).toBe("rewinding…");
  app.host({
    t: "controlError",
    sessionId: "s1",
    action: "rewindTo",
    code: "control-failed",
    message: "An extension stopped it.",
    clientId: app.idOf("rewindTo"),
  });
  // Once shown it holds 400 ms.
  app.clock.advance(399);
  flushSync();
  expect(label()).toBe("rewinding…");
  app.clock.advance(1);
  flushSync();
  expect(label()).toBe("not rewound");
  expect(app.view.root.textContent).toContain("An extension stopped it.");
});

test("the tree opens where the session is, with the branch it left unfolded", async () => {
  const app = mount();
  await openTree(app);
  const rows = [...document.querySelectorAll('[role="treeitem"]')];
  expect(
    rows.map((row) => [
      row.getAttribute("aria-level"),
      row.getAttribute("aria-selected"),
      row.getAttribute("aria-expanded"),
    ]),
  ).toEqual([
    ["1", "false", null],
    ["1", "true", null],
    ["1", "false", "true"],
    ["2", "false", null],
    ["2", "false", null],
    ["2", "false", null],
  ]);
  // One stop for Tab, where the session is; the arrows move it.
  const stops = [
    ...document.querySelectorAll<HTMLElement>(
      '[role="treeitem"][tabindex="0"]',
    ),
  ];
  expect(stops.map((row) => row.getAttribute("aria-selected"))).toEqual([
    "true",
  ]);
  stops[0]?.focus();
  const key = (name: string): void => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true }),
    );
    flushSync();
  };
  key("ArrowDown");
  expect(document.activeElement?.getAttribute("aria-expanded")).toBe("true");
  key("ArrowLeft");
  expect(document.activeElement?.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelectorAll('[role="treeitem"]')).toHaveLength(3);
});

test("the tree waits 300 ms to say it loads, and offers Try again on an error", async () => {
  const app = mount();
  await press("Session options");
  await press("Session tree");
  app.draw();
  await settle();
  app.clock.advance(299);
  flushSync();
  expect(dialogText()).not.toContain("Loading the session tree…");
  app.clock.advance(1);
  flushSync();
  expect(dialogText()).toContain("Loading the session tree…");
  app.clock.advance(400);
  app.host({
    t: "controlError",
    sessionId: "s1",
    action: "treeFetch",
    code: "control-failed",
    message: "The file is gone.",
    clientId: app.idOf("treeFetch"),
  });
  await settle();
  expect(dialogText()).toContain("The file is gone.");
  const first = app.idOf("treeFetch");
  await press("Try again");
  expect(app.idOf("treeFetch")).not.toBe(first);
});

test("the session's own place is no move; a message of the user is one, to before it", async () => {
  const app = mount();
  await openTree(app);
  const rows = [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  rows[1]?.click();
  await settle();
  expect(named("Move here")).toHaveLength(0);
  rows[0]?.click();
  await settle();
  expect(dialogText()).toContain("goes back to before this message");
  // The summary is a model call: off until chosen.
  await press("Move here");
  expect(app.sent.at(-1)).toEqual({
    t: "rewindTo",
    sessionId: "s1",
    target: { entry: "e1" },
    clientId: app.idOf("rewindTo"),
  });
});

test("a summary can be asked for and given up; a move leaving nothing offers none", async () => {
  const app = mount();
  await openTree(app);
  await press("Go to the end of this branch");
  expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
  await press("Cancel");
  document.querySelector<HTMLElement>('[role="treeitem"]')?.click();
  await settle();
  document.querySelector<HTMLElement>('[role="checkbox"]')?.click();
  flushSync();
  await press("Move here");
  expect(app.sent.at(-1)).toMatchObject({ summarize: true });
  app.draw();
  app.clock.advance(300);
  await settle();
  expect(dialogText()).toContain("Summarizing the branch you leave…");
  await press("Cancel");
  expect(app.sent.at(-1)?.t).toBe("rewindCancel");
  app.host({
    t: "controlError",
    sessionId: "s1",
    action: "rewindTo",
    code: "control-failed",
    message: "Cancelled.",
    clientId: app.idOf("rewindTo"),
  });
  app.clock.advance(400);
  await settle();
  expect(dialogText()).toContain("Cancelled. The session did not move.");
});

test("the tree closes once the session moved, and when rewinding is no longer offered", async () => {
  const app = mount();
  await openTree(app);
  await press("Go to the end of this branch");
  await press("Move here");
  app.draw();
  app.host({ t: "rewound", sessionId: "s1", clientId: app.idOf("rewindTo") });
  await settle();
  expect(document.querySelectorAll('[role="tree"]')).toHaveLength(0);
  await openTree(app);
  expect(document.querySelectorAll('[role="tree"]')).toHaveLength(1);
  app.host({ t: "bye", sessionId: "s1" });
  await settle();
  expect(document.querySelectorAll('[role="tree"]')).toHaveLength(0);
});
