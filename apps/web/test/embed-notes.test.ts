import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import {
  ComposerDrafts,
  DRAFT_MAX_AGE_MS,
  type DraftStorage,
} from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import {
  EMBED_NOTES_KEY,
  EmbedNotes,
  markText,
  moment,
  notesText,
  quoted,
} from "../src/core/embed-notes";
import { RecentPrompts } from "../src/core/recent-prompts";
import { emptyTranscript } from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";

beforeAll(() => {
  GlobalRegistrator.register();
  if (!Reflect.has(document, "fonts"))
    Object.defineProperty(document, "fonts", {
      value: { ready: Promise.resolve() },
      configurable: true,
    });
});
afterAll(unregisterDom);
afterEach(() => {
  disposeViews();
  localStorage.clear();
});

function memory(): DraftStorage & { denied: boolean } {
  const kept = new Map<string, string>();
  return {
    denied: false,
    getItem: (key) => kept.get(key) ?? null,
    setItem(key, value) {
      if (this.denied) throw new Error("QuotaExceededError");
      kept.set(key, value);
    },
    removeItem: (key) => void kept.delete(key),
  };
}

test("the agent gets the lines omp-manager's tabs send", () => {
  const notes = new EmbedNotes(memory());
  const clip = { name: "out/clip.mp4", width: 1920, height: 1080, fps: 30 };
  // A copy of 640x360 that starts at 1:03.
  const shown = { width: 640, height: 360 };
  const spot = { x1: 213.4, y1: 120, x2: 213.4, y2: 120 };
  notes.add(
    "s",
    `${quoted(clip.name)} ${moment(3.2, { ...clip, from: 63 })}${markText(spot, false, shown, clip)}`,
    " too\ndark ",
  );
  // Drawn from the lower right corner to the upper left one.
  const area = { x1: 170.4, y1: 186, x2: 90, y2: 55.6 };
  notes.add(
    "s",
    `${clip.name} ${moment(122.766, { name: "", fps: 30 })}${markText(area, true, shown, clip)}`,
    "",
  );
  notes.add("s", quoted("looks/look 1.webp"), "a note on the whole picture");
  notes.add("s", `voice.mp3 ${moment(3600, { name: "", from: 5 })}`, "");
  notes.pick("s", "looks/b.webp", true);
  notes.pick("s", "looks/c d.webp", true);
  expect(notesText(notes.list("s")).split("\n")).toEqual([
    "out/clip.mp4 at 1:06.20 (frame 1986), spot 640,360 in 1920x1080: too dark",
    "out/clip.mp4 at 2:02.77 (frame 3683), area 270,167 to 511,558 in 1920x1080",
    '"looks/look 1.webp": a note on the whole picture',
    "voice.mp3 at 1:00:05.00",
    "Pick: looks/b.webp",
    'Pick: "looks/c d.webp"',
  ]);
});

test("notes wait per session over a reload, and two tabs keep each other's", () => {
  const storage = memory();
  let now = 1;
  const tab = new EmbedNotes(storage, () => now);
  const other = new EmbedNotes(storage, () => now);
  let told = 0;
  tab.subscribe(() => told++);
  tab.add("a", "a.png", "one");
  other.add("a", "b.png", "two");
  other.pick("b", "c.png", true);
  tab.reload();
  expect(told).toBe(2);
  expect(tab.list("a").map((note) => note.text)).toEqual(["one", "two"]);
  const [one] = tab.list("a");
  if (!one) throw new Error("no note");
  tab.edit("a", one.id, "changed");
  tab.pick("b", "c.png", false);
  expect(tab.picked("b", "c.png")).toBe(false);
  tab.remove("a", tab.list("a").slice(1));
  const reloaded = new EmbedNotes(storage, () => now);
  expect(reloaded.list("a").map((note) => note.text)).toEqual(["changed"]);
  expect(reloaded.list("b")).toEqual([]);
  now += DRAFT_MAX_AGE_MS + 1;
  expect(new EmbedNotes(storage, () => now).list("a")).toEqual([]);
});

test("without storage notes wait in memory, and say that a reload loses them", () => {
  const storage = memory();
  storage.denied = true;
  const notes = new EmbedNotes(storage);
  notes.add("a", "a.png", "one");
  notes.add("a", "a.png", "two");
  expect(notes.list("a")).toHaveLength(2);
  expect(notes.unsaved("a")).toBe(true);
  expect(notes.unsaved("b")).toBe(false);
});

test("a full list takes no more, and a note being written counts as unsaved", () => {
  const notes = new EmbedNotes(memory());
  for (let n = 0; n < 200; n++)
    expect(notes.add("a", `${n}.png`, "")).toBe(true);
  expect(notes.add("a", "one-too-many.png", "")).toBe(false);
  expect(notes.pick("a", "b.png", true)).toBe(false);
  expect(notes.list("a")).toHaveLength(200);
  expect(notes.unsaved("a")).toBe(false);
  const written = notes.taker("a").writing();
  expect(notes.unsaved("a")).toBe(true);
  written();
  expect(notes.unsaved("a")).toBe(false);
});

// ---- The composer -----------------------------------------------------------

const SESSION: SessionMeta = {
  id: "s",
  cwd: "/p",
  project: "p",
  model: "host/model",
  title: "s",
  pid: 1,
  startedAt: 1,
  controls: ["commands"],
};

/** The open session with two notes waiting; `taken` says whether the link takes a send. */
function open({ streaming = false, taken = true } = {}) {
  new EmbedNotes(localStorage).add("s", "a.png", "darker");
  new EmbedNotes(localStorage).pick("s", "b.png", true);
  const prompts: [string, string][] = [];
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss() {} }),
    onPrompt: async (text, mode) => {
      if (taken) prompts.push([text, mode]);
      return taken;
    },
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
  const view = new SessionView(
    SESSION,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  const transcript = emptyTranscript();
  if (streaming)
    transcript.footer = { model: "m", streaming: true, title: "s" };
  view.update(SESSION, transcript, handlers, [], { models: [], roles: [] });
  document.body.append(view.root);
  const input = view.root.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message OMP"]',
  );
  if (!input) throw new Error("no composer");
  const button = (label: string) =>
    [...view.root.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
  const settled = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    flushSync();
  };
  return {
    prompts,
    input,
    type(text: string) {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flushSync();
    },
    async press(label: string) {
      button(label)?.click();
      await settled();
    },
    bar: () =>
      view.root
        .querySelector(".notes-open")
        ?.textContent?.replace(/\s+/g, " ")
        .trim(),
  };
}
const LINES = "a.png: darker\nPick: b.png";

test("the next message takes the notes along, under the reader's own words", async () => {
  const { prompts, type, press, bar, input } = open();
  expect(bar()).toBe("1 note, 1 pick");
  type("Use this one");
  await press("Send");
  expect(prompts).toEqual([[`Use this one\n\n${LINES}`, "followUp"]]);
  expect(input.value).toBe("");
  expect(bar()).toBeUndefined();
  expect(localStorage.getItem(EMBED_NOTES_KEY)).toBeNull();
  // Recall brings back what was typed, not the notes.
  expect(new RecentPrompts(localStorage).list()).toEqual(["Use this one"]);
});

test("notes go without a word of the reader's, and while the agent works", async () => {
  const { prompts, press, bar } = open({ streaming: true });
  await press("Queue");
  expect(prompts).toEqual([[LINES, "followUp"]]);
  expect(bar()).toBeUndefined();
});

test("a slash command leaves the notes waiting", async () => {
  const { prompts, type, press, bar } = open();
  type("/unknown thing");
  await press("Send");
  expect(prompts).toEqual([["/unknown thing", "followUp"]]);
  expect(bar()).toBe("1 note, 1 pick");
});

test("a message that starts with a path is no command", async () => {
  const { prompts, type, press } = open();
  type("/home/me/out.png is too dark");
  await press("Send");
  expect(prompts).toEqual([
    [`/home/me/out.png is too dark\n\n${LINES}`, "followUp"],
  ]);
});

test("Send now sends the notes alone and leaves the draft", async () => {
  const { prompts, type, press, bar, input } = open({ streaming: true });
  type("half a thou");
  await press("Send now");
  expect(prompts).toEqual([[LINES, "steer"]]);
  expect(input.value).toBe("half a thou");
  expect(bar()).toBeUndefined();
});

test("a send the link did not take keeps the notes", async () => {
  const { type, press, bar } = open({ taken: false });
  type("hello");
  await press("Send");
  await press("Send now");
  expect(bar()).toBe("1 note, 1 pick");
});
