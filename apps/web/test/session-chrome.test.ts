import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  type InteractionFrame,
  type SessionMeta,
  type SessionsFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import type { SessionPref } from "../src/core/session-prefs";
import { AppStore } from "../src/core/store";
import {
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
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
  // Disposing stops the strip's elapsed-time ticker.
  for (const view of views.splice(0)) view.dispose();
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

/** Handlers that record every `closeSession`, pin and rename the view asks for. */
function recordingHandlers(): {
  handlers: ControlHandlers;
  closed: string[];
  pinned: [string, boolean][];
  renamed: [string, string][];
} {
  const closed: string[] = [];
  const pinned: [string, boolean][] = [];
  const renamed: [string, string][] = [];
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
    onCloseSession: async (sessionId) => {
      closed.push(sessionId);
      return true;
    },
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    onPinSession: (id, pin) => pinned.push([id, pin]),
    onRenameSession: (id, name) => renamed.push([id, name]),
  };
  return { handlers, closed, pinned, renamed };
}

/** A session view on screen, redrawn with `frames` folded into its transcript. */
function mount(meta: SessionMeta = META) {
  const { handlers, closed } = recordingHandlers();
  const view = new SessionView(
    meta,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  const transcript: TranscriptState = emptyTranscript();
  const draw = (...frames: UplinkFrame[]): void => {
    for (const frame of frames) reduceTranscript(transcript, frame);
    view.update(meta, transcript, handlers, [], { models: [], roles: [] });
  };
  return { view, draw, closed };
}

function tool(
  callId: string,
  name: string,
  phase: "start" | "end",
  title?: string,
): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase,
    callId,
    name,
    status: phase === "end" ? "ok" : "running",
    preview: "",
    title,
  };
}

function streaming(on: boolean): UplinkFrame {
  return {
    t: "state",
    sessionId: "s1",
    model: "m",
    streaming: on,
    title: "s1",
  };
}

/** What the strip shows, row by row, or undefined while it is hidden. */
function strip(
  view: SessionView,
): { label: string; type: string; elapsed?: string }[] | undefined {
  flushSync();
  const node = view.node.querySelector<HTMLElement>(".jobs-strip");
  if (!node) throw new Error("no jobs strip");
  if (node.hidden) return undefined;
  return [...node.querySelectorAll(".tile-item:not(.tile-empty)")].map(
    (row) => {
      const elapsed = row.querySelector(".tile-meta")?.textContent ?? "";
      return {
        label: row.querySelector(".tile-name")?.textContent ?? "",
        type: (row.querySelector(".tile-line")?.textContent ?? "")
          .replace("✓", "")
          .trim(),
        ...(elapsed === "" ? {} : { elapsed }),
      };
    },
  );
}

/** The open Session options menu's items, portalled to the body; [] while it is closed. */
function menuItems(): HTMLElement[] {
  flushSync();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) return [];
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

function menuItem(pattern: RegExp): HTMLElement {
  const match = menuItems().find((item) =>
    pattern.test(item.textContent ?? ""),
  );
  if (!match) throw new Error(`no menu item ${pattern}`);
  return match;
}

/** Click a Menu trigger and wait out Hardpoint's first-open ticks: the content
 *  mounts closed, then `ready` is set one tick later, then Bits UI sees the
 *  menu open on the update that follows. */
async function openMenu(trigger: HTMLElement): Promise<void> {
  trigger.click();
  await tick();
  await tick();
  flushSync();
}

/** Session options' End session item, opening the menu first; undefined
 *  when the menu does not offer it (or there is no menu at all). */
async function endItem(view: SessionView): Promise<HTMLElement | undefined> {
  flushSync();
  const more = view.node.querySelector<HTMLButtonElement>(
    'button[aria-label="Session options"]',
  );
  if (!more) return undefined;
  if (menuItems().length === 0) await openMenu(more);
  return menuItems().find(
    (item) => item.getAttribute("title") === "End this session",
  );
}

async function endButton(view: SessionView): Promise<HTMLElement> {
  const node = await endItem(view);
  if (!node) throw new Error("no End session action");
  return node;
}

function pressEscape(target: EventTarget = document): void {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  flushSync();
}

/** Wait out a Dialog's first open: its layers mount, then open one update later. */
async function dialogOpened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

/** The open confirm dialog, portalled to the body. */
function confirm(): HTMLElement | null {
  flushSync();
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

/** A button in `dialog` by its accessible name: aria-label, else its text. */
function dialogButton(dialog: HTMLElement | null, label: string) {
  const match = [
    ...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? []),
  ].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label,
  );
  if (!match) throw new Error(`no "${label}" button`);
  return match;
}

test("the strip lists async jobs and running task calls, and marks finished work done", () => {
  const { view, draw } = mount();
  draw(streaming(true));
  expect(strip(view)).toBeUndefined();

  const startMs = Date.now() - 125_000;
  draw(
    {
      t: "jobs",
      sessionId: "s1",
      recent: 0,
      running: [
        {
          id: "j1",
          type: "bash",
          label: "bun test",
          status: "running",
          startMs,
        },
      ],
    },
    tool("c1", "task", "start", "Scout the reducer"),
    // Neither a finished task nor another running tool is running work here.
    tool("c2", "task", "end", "Already done"),
    tool("c3", "bash", "start", "ls"),
  );
  const rows = strip(view);
  expect(rows?.map(({ label, type }) => ({ label, type }))).toEqual([
    { label: "bun test", type: "bash" },
    { label: "Scout the reducer", type: "task" },
  ]);
  // Time since the job's start; the task call has no start time to count from.
  expect(rows?.[0]?.elapsed).toMatch(/^2m 0\ds$/);
  expect(rows?.[1]?.elapsed).toBeUndefined();

  // The strip sits outside the scrolling feed, above the composer.
  const node = view.node.querySelector(".jobs-strip");
  expect(node?.closest(".feed")).toBeNull();
  expect(node?.nextElementSibling?.classList.contains("composer")).toBe(true);

  draw(
    { t: "jobs", sessionId: "s1", recent: 1, running: [] },
    tool("c1", "task", "end"),
  );
  // Finished work stays a moment, marked done, before it fades: the strip
  // never jumps as a call ends.
  expect(strip(view)?.map(({ label, type }) => ({ label, type }))).toEqual([
    { label: "bun test", type: "Done" },
    { label: "Scout the reducer", type: "Done" },
  ]);
});

test("an ended session shows no running work", () => {
  const { view, draw } = mount();
  draw(tool("c1", "task", "start", "Scout"));
  expect(strip(view)).toHaveLength(1);
  draw({ t: "bye", sessionId: "s1" });
  expect(strip(view)).toBeUndefined();
});

test("confirming End session sends one closeSession for this session", async () => {
  const { view, draw, closed } = mount();
  draw(streaming(true));
  (await endButton(view)).click();
  await dialogOpened();
  const dialog = confirm();
  expect(dialog?.textContent).toContain("End session");
  // A running turn is named: ending the session stops it.
  expect(dialog?.textContent).toContain("A turn is running");
  expect(closed).toEqual([]);

  dialogButton(dialog, "End session").click();
  await tick();
  expect(closed).toEqual(["s1"]);
  expect(confirm()).toBeNull();
});

test("an idle session's confirm does not mention a running turn", async () => {
  const { view, draw } = mount();
  draw(streaming(false));
  (await endButton(view)).click();
  await dialogOpened();
  expect(confirm()?.textContent).not.toContain("A turn is running");
});

test("cancelling End session sends nothing", async () => {
  const { view, draw, closed } = mount();
  draw(streaming(false));
  (await endButton(view)).click();
  await dialogOpened();
  dialogButton(confirm(), "Cancel").click();
  await tick();
  expect(confirm()).toBeNull();
  // Closing another way (Esc, back, the Close button) confirms nothing either.
  (await endButton(view)).click();
  await dialogOpened();
  dialogButton(confirm(), "Close").click();
  await tick();
  expect(confirm()).toBeNull();
  expect(closed).toEqual([]);
});

test("End session is offered only while the session can be reached and has not ended", async () => {
  const { view, draw } = mount();
  draw(streaming(false));
  expect((await endItem(view)) !== undefined).toBe(true);
  draw({ t: "bye", sessionId: "s1" });
  expect((await endItem(view)) === undefined).toBe(true);
  pressEscape();

  const unreachable = mount({ ...META, reachable: false });
  unreachable.draw(streaming(false));
  expect((await endItem(unreachable.view)) === undefined).toBe(true);
});

test("a host that cannot close the session says so in the conversation", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const sessions: SessionsFrame = { t: "sessions", sessions: [META] };
  store.applyFrame("m1", sessions);
  // The same schema every inbound frame is checked against.
  const frame = UplinkFrame.parse({
    t: "controlError",
    sessionId: "s1",
    action: "closeSession",
    code: "close-unsupported",
    message: "This omp session cannot be ended from the phone.",
  });
  store.applyFrame("m1", frame);
  const transcript = store.transcriptFor("s1");
  if (!transcript) throw new Error("no transcript");

  const { handlers } = recordingHandlers();
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  view.update(META, transcript, handlers, [], { models: [], roles: [] });
  expect(view.node.querySelector(".feed")?.textContent).toContain(
    "This omp session cannot be ended from the phone.",
  );
});

test("an ended session offers Continue, which asks to reopen it and says when it cannot", async () => {
  const asked: string[] = [];
  const answer = Promise.withResolvers<boolean>();
  const { handlers: base } = recordingHandlers();
  const handlers: ControlHandlers = {
    ...base,
    onContinue: (sessionId) => {
      asked.push(sessionId);
      return answer.promise;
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
  document.body.append(view.node);
  const transcript = emptyTranscript();
  const draw = (): void =>
    view.update(META, transcript, handlers, [], { models: [], roles: [] });
  /** Continue session, or undefined while the composer offers none. */
  const button = (): HTMLButtonElement | undefined => {
    flushSync();
    return [...view.node.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Continue session",
    );
  };
  draw();
  // A live session has nothing to continue.
  expect(button() === undefined).toBe(true);
  reduceTranscript(transcript, { t: "bye", sessionId: "s1" });
  draw();
  expect(button() === undefined).toBe(false);
  button()?.click();
  // One tap sends once, even when tapped again while it is on its way.
  button()?.click();
  expect(asked).toEqual(["s1"]);
  expect(button()?.disabled).toBe(true);
  answer.resolve(false);
  await answer.promise;
  expect(button()?.disabled).toBe(false);
  expect(view.node.querySelector(".composer-status")?.textContent).toContain(
    "Continue not sent",
  );
  // An unreachable session is still running: there is nothing to continue.
  view.update({ ...META, reachable: false }, emptyTranscript(), handlers, [], {
    models: [],
    roles: [],
  });
  expect(button() === undefined).toBe(true);
});

test("without a host to answer, an ended session offers no Continue", () => {
  const { draw, view } = mount();
  draw({ t: "bye", sessionId: "s1" });
  flushSync();
  expect(
    [...view.node.querySelectorAll("button")].some(
      (node) => node.textContent?.trim() === "Continue session",
    ),
  ).toBe(false);
});

// --- The session header ---------------------------------------------------

/** A session view titled "Own title" on machine "tower"; `draw(pref)` redraws
 *  it with this device's pin and name for it. */
function mountHeader(overrides: Partial<ControlHandlers> = {}) {
  const meta: SessionMeta = { ...META, title: "Own title" };
  const recorded = recordingHandlers();
  const handlers: ControlHandlers = { ...recorded.handlers, ...overrides };
  const view = new SessionView(
    meta,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  const draw = (
    pref?: SessionPref,
    transcript: TranscriptState = emptyTranscript(),
    pending: InteractionFrame[] = [],
  ): void =>
    view.update(
      meta,
      transcript,
      handlers,
      pending,
      { models: [], roles: [] },
      "tower",
      false,
      "tower",
      pref,
    );
  return { view, draw, calls: recorded };
}

function title(view: SessionView): string {
  flushSync();
  const id = view.node.getAttribute("aria-labelledby") ?? "";
  return view.node.querySelector(`#${id}`)?.textContent ?? "";
}

function moreButton(view: SessionView): HTMLButtonElement {
  flushSync();
  const node = view.node.querySelector<HTMLButtonElement>(
    'button[aria-label="Session options"]',
  );
  if (!node) throw new Error("no Session options button");
  return node;
}

/** The open rename dialog, portalled to the body; undefined while it is closed. */
function renameDialog(): HTMLElement | undefined {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (dialog) =>
      document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")
        ?.textContent === "Rename this session",
  );
}

/** The open rename dialog's text field, or undefined while it is closed. */
function renameInput(): HTMLInputElement | undefined {
  return renameDialog()?.querySelector<HTMLInputElement>("input") ?? undefined;
}

/** A button of the rename dialog: Save is its submit button; the others by label. */
function formButton(label: string): HTMLButtonElement {
  const buttons = [
    ...(renameDialog()?.querySelectorAll<HTMLButtonElement>("button") ?? []),
  ];
  const match =
    label === "Save"
      ? buttons.find((node) => node.type === "submit")
      : buttons.find((node) => node.textContent?.trim() === label);
  if (!match) throw new Error(`no "${label}" button`);
  return match;
}

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openRename(view: SessionView): Promise<HTMLInputElement> {
  await openMenu(moreButton(view));
  menuItem(/rename/i).click();
  await dialogOpened();
  const input = renameInput();
  if (!input) throw new Error("rename form did not open");
  return input;
}

test("the header shows this device's name over the session's own title", () => {
  const { view, draw } = mountHeader();
  draw();
  expect(title(view)).toBe("Own title");
  draw({ name: "Release work" });
  expect(title(view)).toBe("Release work");
});

test("Session options pins an unpinned session and unpins a pinned one", async () => {
  const { view, draw, calls } = mountHeader();
  draw();
  const more = moreButton(view);
  expect(more.getAttribute("aria-haspopup")).toBe("menu");
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await openMenu(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(menuItems()).toHaveLength(3);
  menuItem(/pin/i).click();
  expect(calls.pinned).toEqual([["s1", true]]);
  expect(menuItems().length).toBe(0);
  // Element comparisons as booleans: a failing DOM diff prints the whole tree.
  expect(document.activeElement === more).toBe(true);

  draw({ pinned: true });
  await openMenu(more);
  menuItem(/unpin/i).click();
  expect(calls.pinned).toEqual([
    ["s1", true],
    ["s1", false],
  ]);
});

test("the menu closes on Escape and on a tap outside, without a call", async () => {
  const { view, draw, calls } = mountHeader();
  draw();
  const more = moreButton(view);
  await openMenu(more);
  expect(menuItems().length).toBe(3);
  pressEscape();
  expect(menuItems().length).toBe(0);
  expect(document.activeElement === more).toBe(true);
  await openMenu(more);
  expect(menuItems().length).toBe(3);
  // A tap outside: Bits UI dismisses a touch press on the click that ends it.
  const outside = { bubbles: true, clientX: 100, clientY: 100 };
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { ...outside, pointerType: "touch" }),
  );
  document.body.dispatchEvent(new MouseEvent("click", outside));
  expect(menuItems().length).toBe(0);
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect(calls.pinned).toEqual([]);
  expect(calls.renamed).toEqual([]);
});

test("Rename saves the typed name, prefilled with the current one", async () => {
  const { view, draw, calls } = mountHeader();
  draw({ name: "Old name" });
  const input = await openRename(view);
  expect(input.value).toBe("Old name");
  expect(input.placeholder).toBe("Own title");
  expect(document.activeElement === input).toBe(true);
  typeInto(input, "  New name ");
  formButton("Save").click();
  expect(calls.renamed).toEqual([["s1", "New name"]]);
  expect(renameInput() === undefined).toBe(true);
  expect(document.activeElement === moreButton(view)).toBe(true);
});

test("Enter in the name field saves it", async () => {
  const { view, draw, calls } = mountHeader();
  draw();
  const input = await openRename(view);
  typeInto(input, "Typed");
  input.form?.requestSubmit();
  expect(calls.renamed).toEqual([["s1", "Typed"]]);
  expect(renameInput() === undefined).toBe(true);
});

test("saving a blank name resets to the session's own title", async () => {
  const { view, draw, calls } = mountHeader();
  draw({ name: "Old name" });
  const input = await openRename(view);
  typeInto(input, "   ");
  formButton("Save").click();
  expect(calls.renamed).toEqual([["s1", ""]]);
});

test("Use session title is offered only while a name is set, and resets it", async () => {
  const { view, draw, calls } = mountHeader();
  draw();
  await openRename(view);
  expect(() => formButton("Use session title")).toThrow();
  formButton("Cancel").click();
  expect(renameInput() === undefined).toBe(true);
  draw({ name: "Old name" });
  await openRename(view);
  formButton("Use session title").click();
  expect(calls.renamed).toEqual([["s1", ""]]);
});

test("Escape cancels a rename without a call and returns focus to Session options", async () => {
  const { view, draw, calls } = mountHeader();
  draw({ name: "Old name" });
  const input = await openRename(view);
  typeInto(input, "Something else");
  pressEscape(input);
  expect(renameInput() === undefined).toBe(true);
  expect(calls.renamed).toEqual([]);
  expect(document.activeElement === moreButton(view)).toBe(true);
});

test("back closes the open menu and the open rename dialog", async () => {
  // A fake history: back pops the newest live entry and runs its close.
  const entries: { close: () => void; live: boolean }[] = [];
  const live = () => entries.filter((entry) => entry.live);
  const back = () => {
    const top = live().at(-1);
    if (!top) throw new Error("no overlay entry to pop");
    top.live = false;
    top.close();
  };
  const { view, draw } = mountHeader({
    onOverlay: (close) => {
      const entry = { close, live: true };
      entries.push(entry);
      return {
        dismiss: () => {
          entry.live = false;
        },
      };
    },
  });
  draw();
  await openMenu(moreButton(view));
  expect(menuItems().length).toBe(3);
  expect(live()).toHaveLength(1);
  back();
  expect(menuItems().length).toBe(0);

  // Rename… pops the menu's entry; the dialog holds its own.
  await openRename(view);
  expect(live()).toHaveLength(1);
  back();
  expect(renameInput() === undefined).toBe(true);

  // Closing another way pops the entry too.
  await openRename(view);
  formButton("Cancel").click();
  expect(renameInput() === undefined).toBe(true);
  expect(live()).toEqual([]);
});

test("Session options is offered only while it has an item, and opens the End session confirm", async () => {
  const { view, draw, calls } = mountHeader({
    onPinSession: undefined,
    onRenameSession: undefined,
  });
  draw();
  await openMenu(moreButton(view));
  expect(menuItems().map((item) => item.textContent?.trim())).toEqual([
    "End session",
  ]);
  menuItem(/end session/i).click();
  await dialogOpened();
  const dialog = confirm();
  expect(dialog?.textContent).toContain("omp exits on its machine");
  dialogButton(dialog, "Cancel").click();
  await tick();
  expect(calls.closed).toEqual([]);
  // Focus comes back to the button the menu opened from.
  expect(document.activeElement === moreButton(view)).toBe(true);

  const ended = emptyTranscript();
  reduceTranscript(ended, { t: "bye", sessionId: "s1" });
  draw(undefined, ended);
  flushSync();
  expect(
    view.node.querySelector('button[aria-label="Session options"]') === null,
  ).toBe(true);
});

test("the search toggle says whether the search bar is open, and gets focus back as it closes", () => {
  const { view, draw } = mountHeader();
  draw();
  const toggle = view.node.querySelector<HTMLButtonElement>(
    'button[aria-label="Search this conversation"]',
  );
  if (!toggle) throw new Error("no search toggle");
  const bar = view.node.querySelector<HTMLElement>('[role="search"]');
  expect(toggle.getAttribute("aria-controls")).toBe(bar?.id ?? "");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  flushSync();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(bar?.hidden).toBe(false);
  pressEscape(view.node.querySelector(".session-search-input") ?? document);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(bar?.hidden).toBe(true);
  expect(document.activeElement === toggle).toBe(true);
});

test("opening search fades its row in where it stands; closing it cuts", () => {
  const motion = stubMotion();
  try {
    const { view, draw } = mountHeader();
    draw();
    const toggle = view.node.querySelector<HTMLButtonElement>(
      'button[aria-label="Search this conversation"]',
    );
    const bar = view.node.querySelector<HTMLElement>('[role="search"]');
    expect(motion.played).toEqual([]);
    toggle?.click();
    flushSync();
    const opened = motion.played.filter((item) => item.node === bar);
    // Only its opacity moves, over Hardpoint's --dur-expand on --settle.
    expect(opened.map((item) => item.keyframes[0])).toEqual([{ opacity: 0 }]);
    expect(opened[0]?.options).toMatchObject({
      duration: 120,
      easing: "cubic-bezier(0.2, 0.7, 0.2, 1)",
    });
    pressEscape(view.node.querySelector(".session-search-input") ?? document);
    expect(bar?.hidden).toBe(true);
    expect(motion.played.filter((item) => item.node === bar)).toHaveLength(1);
  } finally {
    motion.restore();
  }
});

test("N to answer shows while requests wait and moves to the first one", () => {
  const ask: InteractionFrame = {
    t: "interaction",
    sessionId: "s1",
    id: "q1",
    payload: {
      kind: "ask",
      questions: [{ question: "Which one?", options: [{ label: "A" }] }],
    },
  };
  const { view, draw } = mountHeader();
  const attention = () => {
    flushSync();
    return [
      ...view.node.querySelectorAll<HTMLButtonElement>("header button"),
    ].find((node) => /to answer/.test(node.textContent ?? ""));
  };
  draw();
  expect(attention() === undefined).toBe(true);
  draw(undefined, emptyTranscript(), [ask]);
  expect(attention()?.textContent?.trim()).toBe("1 to answer");
  attention()?.click();
  expect(
    view.node
      .querySelector(".interaction-queue")
      ?.contains(document.activeElement),
  ).toBe(true);
  draw();
  expect(attention() === undefined).toBe(true);
});
