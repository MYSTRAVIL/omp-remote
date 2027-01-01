import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  type CatalogModel,
  type InteractionFrame,
  type ModesFrame,
  type PromptCache,
  type SessionMeta,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import type { SessionCatalog } from "../src/core/store";
import {
  type ModeRequest,
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import { LONG_PRESS_MS } from "../src/ui/conversation/composer";
import type { ControlHandlers } from "../src/ui/handlers";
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
  flushSync();
  document.body.replaceChildren();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(navigator, "permissions");
});

/** What the page's clipboard is; undefined, as on a plain-HTTP page, has none. */
function setClipboard(read: (() => Promise<unknown[]>) | undefined): void {
  Object.defineProperty(navigator, "clipboard", {
    value: read && { read },
    configurable: true,
  });
}

/** The site's clipboard access, as the browser reports it; undefined refuses to say, as Safari does. */
function setClipboardPermission(state: PermissionState | undefined): void {
  Object.defineProperty(navigator, "permissions", {
    value: {
      query: async () => {
        if (state === undefined) throw new TypeError("unknown permission");
        return { state };
      },
    },
    configurable: true,
  });
}

/** A clipboard item that holds `types`, as `navigator.clipboard.read` lists it. */
const clipboardItem = (...types: string[]) => ({
  types,
  getType: async (type: string) => new Blob(["x"], { type }),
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

const OPUS: CatalogModel = {
  id: "anthropic/opus",
  name: "Opus",
  provider: "anthropic",
  efforts: ["low", "high"],
  acceptsImages: true,
};
const CODER: CatalogModel = {
  id: "local/coder",
  name: "Coder",
  provider: "local",
  efforts: [],
  acceptsImages: false,
};

const ASK: InteractionFrame = {
  t: "interaction",
  sessionId: "s1",
  id: "q1",
  payload: {
    kind: "ask",
    questions: [{ question: "Which one?", options: [{ label: "A" }] }],
  },
};

const CATALOG: SessionCatalog = {
  models: [OPUS, CODER],
  roles: [],
  currentId: OPUS.id,
};

interface Calls {
  prompts: { text: string; mode: string; attachments?: string[] }[];
  interrupts: number;
  models: string[];
  efforts: string[];
  tiers: boolean[];
  compacts: number;
  uploads: number;
  /** The mode switches asked for, in order. */
  modes: ModeRequest[];
}

/** The session's machine, as the workspace passes it to `update`. */
interface Machine {
  label: string;
  offline: boolean;
  id: string;
}

interface Harness {
  view: SessionView;
  calls: Calls;
  handlers: ControlHandlers;
  /** Fold `frames` into the transcript and redraw. */
  draw(
    frames?: UplinkFrame[],
    pending?: readonly InteractionFrame[],
    catalog?: SessionCatalog,
    machine?: Machine,
  ): void;
  root: HTMLElement;
}

function mount(
  overrides: Partial<ControlHandlers> = {},
  meta: SessionMeta = META,
  drafts = new ComposerDrafts(localStorage),
): Harness {
  const calls: Calls = {
    prompts: [],
    interrupts: 0,
    models: [],
    efforts: [],
    tiers: [],
    compacts: 0,
    uploads: 0,
    modes: [],
  };
  const transcript: TranscriptState = emptyTranscript();
  /** Draw the transcript again as last drawn, as a store change would. */
  let redraw = (): void => {};
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss: () => {} }),
    onPrompt: async (text, mode, attachments) => {
      calls.prompts.push({
        text,
        mode,
        ...(attachments ? { attachments } : {}),
      });
      return true;
    },
    onInterrupt: async () => {
      calls.interrupts += 1;
      return true;
    },
    onServiceTier: async (_id, enabled) => {
      calls.tiers.push(enabled);
      return true;
    },
    onSetModel: async (_id, model) => {
      calls.models.push(model);
      return true;
    },
    onSetThinkingLevel: async (_id, level) => {
      calls.efforts.push(level);
      return true;
    },
    onCompact: async () => {
      calls.compacts += 1;
      return true;
    },
    onCloseSession: async () => true,
    onUpload: async () => {
      calls.uploads += 1;
      return "resource-1";
    },
    onSpawn: async () => true,
    // As the app wires it: the switch waits on the session's next `modes`
    // frame (the store's `beginModeChange`), and the view redraws.
    onSetMode: async (_id, request) => {
      calls.modes.push(request);
      transcript.modeChange = { request, at: Date.now() };
      redraw();
      return true;
    },
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...overrides,
  };
  const view = new SessionView(
    meta,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    drafts,
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  const draw: Harness["draw"] = (frames, pending, catalog, machine) => {
    for (const frame of frames ?? []) reduceTranscript(transcript, frame);
    redraw = () =>
      view.update(
        meta,
        transcript,
        handlers,
        pending ?? [],
        catalog ?? CATALOG,
        machine?.label,
        machine?.offline,
        machine?.id,
      );
    redraw();
  };
  return { view, calls, handlers, draw, root: view.node };
}

function state(
  streaming: boolean,
  extra: {
    contextPct?: number;
    contextTokens?: number;
    fastMode?: boolean;
    busy?: "compacting" | "retrying";
  } = {},
): UplinkFrame {
  return {
    t: "state",
    sessionId: "s1",
    model: "m",
    streaming,
    title: "s1",
    ...extra,
  };
}

/** A reply streaming in: the same message with more text each time. */
function reply(text: string, phase: "update" | "end" = "update"): UplinkFrame {
  return {
    t: "msg",
    sessionId: "s1",
    phase,
    msgId: "a1",
    role: "assistant",
    text,
  };
}

/** The first element matching `selector` in `root`, once Svelte has drawn. */
function find<T extends Element>(root: ParentNode, selector: string): T {
  flushSync();
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`no ${selector}`);
  return node;
}

function query(root: ParentNode, selector: string): Element | null {
  flushSync();
  return root.querySelector(selector);
}

/** A button by its accessible name: its `aria-label`, else its text. */
function named(root: ParentNode, name: string): HTMLButtonElement | undefined {
  flushSync();
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
}

function button(root: ParentNode, name: string): HTMLButtonElement {
  const node = named(root, name);
  if (!node) throw new Error(`no button ${name}`);
  return node;
}

const SEND_LABELS = ["Send", "Queue", "Steer", "Sending…", "Uploading…"];

const input = (h: Harness) =>
  find<HTMLTextAreaElement>(h.root, 'textarea[aria-label="Message OMP"]');
const send = (h: Harness): HTMLButtonElement => {
  flushSync();
  const node = [
    ...find(h.root, '[aria-label="Message composer"]').querySelectorAll(
      "button",
    ),
  ].find((each) => SEND_LABELS.includes(each.textContent?.trim() ?? ""));
  if (!node) throw new Error("no Send");
  return node;
};
const status = (h: Harness) =>
  find<HTMLElement>(h.root, ".composer-status").textContent;
const liveNotice = (h: Harness) =>
  find<HTMLElement>(h.root, ".composer-live-notice");
const chip = (h: Harness) =>
  find<HTMLButtonElement>(h.root, 'button[aria-label^="Change model"]');
/** The fast mode switch in the open Model and effort sheet. */
const fast = (): HTMLButtonElement => {
  const sheet = dialog("Model and effort");
  if (!sheet) throw new Error("no model sheet");
  return find<HTMLButtonElement>(sheet, '[role="switch"]');
};

/** The open menu named `label`, portalled to the body; null while it is closed. */
function menu(label: string): HTMLElement | null {
  flushSync();
  return document.querySelector<HTMLElement>(
    `[role="menu"][aria-label="${label}"]`,
  );
}

function menuItem(label: string, text: string): HTMLElement | undefined {
  return [
    ...(menu(label)?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
  ].find((node) => (node.textContent ?? "").includes(text));
}

/** The open menu's checkbox item (`menuitemcheckbox`) that reads `text`. */
function menuCheckbox(label: string, text: string): HTMLElement | undefined {
  return [
    ...(menu(label)?.querySelectorAll<HTMLElement>(
      '[role="menuitemcheckbox"]',
    ) ?? []),
  ].find((node) => (node.textContent ?? "").includes(text));
}

/** Wait out Hardpoint's first-open ticks: the content mounts closed, then
 *  `ready` is set one tick later, then Bits UI sees the menu open on the
 *  update that follows. */
async function menuOpened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

/** Click a Menu trigger and wait for its menu to open. */
async function openMenu(trigger: HTMLElement): Promise<void> {
  trigger.click();
  await menuOpened();
}

/** Press `target`, hold it past `LONG_PRESS_MS`, and let go. The composer
 *  times the hold with `window.setTimeout`: while the press goes down, a stub
 *  keeps what it schedules for `LONG_PRESS_MS` (anything else still goes to
 *  the real timer), and the kept callback runs at once, as the clock would. */
function longPress(target: HTMLElement): void {
  const original = window.setTimeout;
  let held: (() => void) | undefined;
  Reflect.set(
    window,
    "setTimeout",
    (handler: TimerHandler, timeout?: number, ...rest: unknown[]): unknown => {
      if (timeout !== LONG_PRESS_MS || typeof handler !== "function")
        return Reflect.apply(original, window, [handler, timeout, ...rest]);
      held = () => handler();
      return 0;
    },
  );
  try {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  } finally {
    Reflect.set(window, "setTimeout", original);
  }
  if (held === undefined) throw new Error("the press started no long press");
  held();
  target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
}

/** The open dialog titled `title`, portalled to the body. */
function dialog(title: string): HTMLElement | undefined {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === title,
  );
}

/** An attachment's chip, named by its file; null once removed. */
function attachment(h: Harness, name: string): HTMLElement | null {
  flushSync();
  return h.root.querySelector<HTMLElement>(
    `[role="group"][aria-label="${name}"]`,
  );
}

function type(h: Harness, text: string): void {
  input(h).value = text;
  input(h).dispatchEvent(new Event("input", { bubbles: true }));
}

/** Let promise chains the composer awaits settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  flushSync();
}

function attach(h: Harness, name: string, type = "image/png"): void {
  const file = new File(["x"], name, { type });
  const field = find<HTMLInputElement>(h.root, ".attach-input");
  Object.defineProperty(field, "files", { value: [file], configurable: true });
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Wait out a Dialog's first open: its layers mount, then open one update later. */
async function dialogOpened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

function drawerRow(text: string): HTMLButtonElement {
  const drawer = dialog("Model and effort");
  if (!drawer) throw new Error("no model sheet");
  const row = [...drawer.querySelectorAll("button")].find((node) =>
    (node.textContent ?? "").startsWith(text),
  );
  if (!row) throw new Error(`no drawer row ${text}`);
  return row;
}

test("Stop is a visible button beside Send while a turn runs, and a pending question does not disable it", async () => {
  const h = mount();
  h.draw([state(false)]);
  expect(named(h.root, "Stop") === undefined).toBe(true);
  h.draw([state(true)], [ASK]);
  const stop = button(h.root, "Stop");
  expect(stop.disabled).toBe(false);
  expect(stop.parentElement === send(h).parentElement).toBe(true);
  stop.click();
  await settle();
  expect(h.calls.interrupts).toBe(1);
  expect(status(h)).toContain("Stop sent");
});

test("the composer takes a message while a question is pending, and it queues", async () => {
  const h = mount();
  h.draw([state(true)], [ASK]);
  expect(input(h).disabled).toBe(false);
  type(h, "also check the tests");
  expect(send(h).disabled).toBe(false);
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([
    { text: "also check the tests", mode: "followUp" },
  ]);
});

test("the + menu offers Steer and Aside while a turn runs, and Aside sends as an aside", async () => {
  const h = mount();
  h.draw([state(true)]);
  type(h, "redirect");
  await openMenu(button(h.root, "Message options"));
  expect(menuItem("Message options", "Steer") === undefined).toBe(false);
  const aside = menuItem("Message options", "Aside");
  if (!aside) throw new Error("no Aside");
  aside.click();
  await settle();
  expect(h.calls.prompts).toEqual([{ text: "redirect", mode: "aside" }]);
  expect(menu("Message options") === null).toBe(true);
});

test("Send ends the row: no button follows it, while a turn runs or idle with recent prompts", () => {
  new RecentPrompts(localStorage).add("deploy");
  const h = mount();
  for (const streaming of [true, false]) {
    h.draw([state(streaming)]);
    const buttons = find(
      h.root,
      '[aria-label="Message composer"]',
    ).querySelectorAll("button");
    expect([...buttons].at(-1) === send(h)).toBe(true);
  }
});

test("a failed photo upload says why, holds Send, and Retry sends it again", async () => {
  let attempts = 0;
  const h = mount({
    onUpload: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("too-large");
      return "resource-1";
    },
  });
  h.draw([state(false)]);
  type(h, "look at this");
  attach(h, "big.png");
  await settle();
  const thumb = attachment(h, "big.png");
  if (!thumb) throw new Error("no attachment");
  expect(named(thumb, "Retry") === undefined).toBe(false);
  expect(thumb.textContent).toContain("Too large");
  expect(send(h).disabled).toBe(true);
  expect(liveNotice(h).hidden).toBe(false);
  expect(liveNotice(h).textContent).toContain("did not upload");

  button(thumb, "Retry").click();
  await settle();
  expect(named(thumb, "Retry") === undefined).toBe(true);
  expect(liveNotice(h).hidden).toBe(true);
  expect(send(h).disabled).toBe(false);
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([
    { text: "look at this", mode: "followUp", attachments: ["resource-1"] },
  ]);
});

test("Send waits while a photo is still uploading, and says so", async () => {
  const gate = Promise.withResolvers<string>();
  const h = mount({ onUpload: () => gate.promise });
  h.draw([state(false)]);
  type(h, "wait for it");
  attach(h, "slow.png");
  await settle();
  expect(send(h).disabled).toBe(true);
  expect(liveNotice(h).textContent).toContain("Uploading");
  gate.resolve("resource-2");
  await settle();
  expect(send(h).disabled).toBe(false);
  expect(liveNotice(h).hidden).toBe(true);
});

test("a model that cannot read images gets Upload media for videos only, and no Camera", async () => {
  const h = mount();
  h.draw([state(false)], [], { ...CATALOG, currentId: CODER.id });
  const options = button(h.root, "Message options");
  expect(options.title).toContain("Coder can't read images");
  await openMenu(options);
  expect(menu("Message options") === null).toBe(false);
  expect(menuItem("Message options", "Camera") === undefined).toBe(true);
  expect(menuItem("Message options", "Upload file") === undefined).toBe(true);
  expect(menuItem("Message options", "Upload media") === undefined).toBe(false);
  expect(find<HTMLInputElement>(h.root, ".attach-input").accept).toBe(
    "video/*",
  );

  // Back on a model that can, the camera is offered again and media takes photos too.
  h.draw([], [], CATALOG);
  expect(menuItem("Message options", "Camera") === undefined).toBe(false);
  expect(find<HTMLInputElement>(h.root, ".attach-input").accept).toBe(
    "image/*,video/*",
  );
});

const menuEntries = (): string[] =>
  [
    ...(menu("Message options")?.querySelectorAll<HTMLElement>(
      '[role="menuitem"]',
    ) ?? []),
  ].map((node) => node.textContent?.trim() ?? "");

test("the + menu offers Upload media and Camera, and no Record video", async () => {
  setClipboard(undefined);
  const h = mount();
  h.draw([state(false)]);
  await openMenu(button(h.root, "Message options"));
  expect(menuEntries()).toEqual(["Upload media", "Camera"]);
  expect(find<HTMLInputElement>(h.root, ".attach-input").accept).toBe(
    "image/*,video/*",
  );
});

test("Paste image attaches the clipboard's picture, and the prompt carries it", async () => {
  setClipboard(async () => [
    clipboardItem("text/plain"),
    clipboardItem("text/html", "image/png"),
  ]);
  const h = mount();
  h.draw([state(false)]);
  await openMenu(button(h.root, "Message options"));
  expect(menuEntries()).toEqual(["Upload media", "Camera", "Paste image"]);
  menuItem("Message options", "Paste image")?.click();
  await settle();
  expect(attachment(h, "pasted-image.png") === null).toBe(false);
  expect(h.calls.uploads).toBe(1);
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([
    { text: "", mode: "followUp", attachments: ["resource-1"] },
  ]);
});

async function pasteImage(h: Harness): Promise<void> {
  await openMenu(button(h.root, "Message options"));
  menuItem("Message options", "Paste image")?.click();
  await settle();
}

test("Paste image says when the clipboard has no picture", async () => {
  setClipboardPermission("granted");
  setClipboard(async () => [clipboardItem("text/plain")]);
  const h = mount();
  h.draw([state(false)]);
  await pasteImage(h);
  expect(status(h)).toContain("no image on the clipboard");
  expect(h.calls.uploads).toBe(0);
});

test("a refused Paste image says whether it was blocked, dismissed or out of focus", async () => {
  let refusal = new DOMException("Read permission denied.", "NotAllowedError");
  setClipboard(async () => {
    throw refusal;
  });
  const h = mount();
  h.draw([state(false)]);
  setClipboardPermission("denied");
  await pasteImage(h);
  expect(status(h)).toContain("blocks the clipboard for this site");
  setClipboardPermission("prompt");
  await pasteImage(h);
  expect(status(h)).toContain("Tap Paste image again, then Allow");
  // Safari does not say: the browser's own words stand.
  setClipboardPermission(undefined);
  await pasteImage(h);
  expect(status(h)).toContain("Read permission denied.");
  setClipboardPermission("granted");
  refusal = new DOMException("Document is not focused.", "NotAllowedError");
  await pasteImage(h);
  expect(status(h)).toContain("not in focus");
  refusal = new DOMException("No valid data on clipboard.", "DataError");
  await pasteImage(h);
  expect(status(h)).toBe(
    "Could not read the clipboard: No valid data on clipboard.",
  );
  expect(h.calls.uploads).toBe(0);
});

test("Paste image says it waits for permission, and one Allow attaches the picture once", async () => {
  const allowed = Promise.withResolvers<unknown[]>();
  setClipboardPermission("prompt");
  setClipboard(() => allowed.promise);
  const h = mount();
  h.draw([state(false)]);
  await pasteImage(h);
  expect(status(h)).toContain("Waiting for the browser's clipboard permission");
  await pasteImage(h);
  expect(status(h)).toContain("Waiting for the browser's clipboard permission");
  allowed.resolve([clipboardItem("image/png")]);
  await settle();
  expect(status(h)).toBe("");
  expect(h.calls.uploads).toBe(1);
});

test("a model that cannot read images gets no Paste image", async () => {
  setClipboard(async () => []);
  const h = mount();
  h.draw([state(false)], [], { ...CATALOG, currentId: CODER.id });
  await openMenu(button(h.root, "Message options"));
  expect(menuEntries()).toEqual(["Upload media"]);
});

test("Upload file shows only where the session takes files, and takes any file", async () => {
  setClipboard(undefined);
  const h = mount({}, { ...META, controls: ["files"] });
  h.draw([state(false)]);
  await openMenu(button(h.root, "Message options"));
  expect(menuEntries()).toEqual(["Upload file", "Upload media", "Camera"]);
  expect(find<HTMLInputElement>(h.root, ".attach-file-input").accept).toBe("");
});

test("each attach entry in the + menu opens its own input", async () => {
  const h = mount({}, { ...META, controls: ["files"] });
  h.draw([state(false)]);
  const camera = find<HTMLInputElement>(h.root, ".attach-camera-input");
  expect(camera.getAttribute("capture")).toBe("environment");
  expect(camera.accept).toBe("image/*");
  const opened: string[] = [];
  for (const [name, cls] of [
    ["Upload file", ".attach-file-input"],
    ["Upload media", ".attach-input"],
    ["Camera", ".attach-camera-input"],
  ] as const) {
    find<HTMLInputElement>(h.root, cls).addEventListener("click", () => {
      opened.push(name);
    });
  }
  for (const name of ["Upload file", "Upload media", "Camera"]) {
    await openMenu(button(h.root, "Message options"));
    menuItem("Message options", name)?.click();
    await settle();
  }
  expect(opened).toEqual(["Upload file", "Upload media", "Camera"]);
});

test("a video shows a video thumb, says video while it goes up, and removing it cancels the upload", async () => {
  const gate = Promise.withResolvers<string>();
  let signal: AbortSignal | undefined;
  const h = mount({
    onUpload: (_sid, _file, _progress, upload) => {
      signal = upload;
      return gate.promise;
    },
  });
  h.draw([state(false)]);
  attach(h, "clip.mp4", "video/mp4");
  await settle();
  const chipNode = attachment(h, "clip.mp4");
  if (!chipNode) throw new Error("no attachment");
  const thumb = find<HTMLVideoElement>(chipNode, "video");
  expect(thumb.hasAttribute("muted")).toBe(true);
  expect(thumb.hasAttribute("playsinline")).toBe(true);
  expect(thumb.preload).toBe("metadata");
  expect(liveNotice(h).textContent).toContain("Uploading a video");
  expect(signal?.aborted).toBe(false);
  button(h.root, "Remove clip.mp4").click();
  expect(signal?.aborted).toBe(true);
  expect(attachment(h, "clip.mp4") === null).toBe(true);
});

test("a video for a model that cannot read images has no can't-read-images hint and sends", async () => {
  const h = mount({
    onUpload: async (_sid, file) => {
      if (file.type !== "video/mp4")
        throw new Error("expected the video as recorded");
      return "video-1";
    },
  });
  h.draw([state(false)], [], { ...CATALOG, currentId: CODER.id });
  attach(h, "clip.mp4", "video/mp4");
  await settle();
  expect(liveNotice(h).hidden).toBe(true);
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([
    { text: "", mode: "followUp", attachments: ["video-1"] },
  ]);
});

test("a failed video upload names the video and its limit", async () => {
  const h = mount({
    onUpload: async () => {
      throw new Error("too-large");
    },
  });
  h.draw([state(false)]);
  attach(h, "long.mp4", "video/mp4");
  await settle();
  expect(liveNotice(h).textContent).toContain("A video did not upload");
  expect(attachment(h, "long.mp4")?.textContent).toContain(
    "Videos can be up to 256 MB",
  );
});

test("picking a model shows it pending on the chip until the session shows it", async () => {
  const h = mount();
  h.draw([state(false)]);
  chip(h).click();
  await dialogOpened();
  drawerRow("Models").click();
  drawerRow("Coder").click();
  await settle();
  expect(h.calls.models).toEqual([CODER.id]);
  expect(chip(h).getAttribute("aria-busy")).toBe("true");
  expect(chip(h).textContent).toContain("Switching to Coder");

  h.draw([], [], { ...CATALOG, currentId: CODER.id });
  expect(chip(h).getAttribute("aria-busy")).toBe("false");
  expect(chip(h).textContent).toContain("Coder");
  expect(chip(h).textContent).not.toContain("Switching");
});

test("a change the host could not take stops waiting and says so", async () => {
  const h = mount({ onSetModel: async () => false });
  h.draw([state(false)]);
  chip(h).click();
  await dialogOpened();
  drawerRow("Models").click();
  drawerRow("Coder").click();
  await settle();
  expect(chip(h).getAttribute("aria-busy")).toBe("false");
  expect(status(h)).toContain("Change not sent");
});

test("a control error from the host ends the wait", async () => {
  const h = mount();
  h.draw([state(false)]);
  chip(h).click();
  await dialogOpened();
  drawerRow("Models").click();
  drawerRow("Coder").click();
  await settle();
  expect(chip(h).getAttribute("aria-busy")).toBe("true");
  h.draw([
    UplinkFrame.parse({
      t: "controlError",
      sessionId: "s1",
      action: "setModel",
      code: "control-failed",
      message: "No API key for that model.",
    }),
  ]);
  expect(chip(h).getAttribute("aria-busy")).toBe("false");
  expect(status(h)).toContain("refused");
});

test("fast mode waits for the session's own state", async () => {
  const h = mount();
  h.draw([state(false, { fastMode: false })]);
  expect(chip(h).getAttribute("aria-label")).not.toContain("fast mode");
  chip(h).click();
  await dialogOpened();
  fast().click();
  await settle();
  expect(h.calls.tiers).toEqual([true]);
  expect(fast().getAttribute("aria-busy")).toBe("true");
  expect(fast().getAttribute("aria-checked")).toBe("false");
  expect(fast().disabled).toBe(true);
  h.draw([state(false, { fastMode: true })]);
  expect(fast().getAttribute("aria-busy")).toBe("false");
  expect(fast().getAttribute("aria-checked")).toBe("true");
  expect(fast().disabled).toBe(false);
  // With the sheet closed, the model chip says that it is on.
  expect(chip(h).getAttribute("aria-label")).toContain("fast mode");
});

test("Compact asks first, then waits for the context to change", async () => {
  const h = mount();
  h.draw([state(false, { contextPct: 80, contextTokens: 160_000 })]);
  chip(h).click();
  await dialogOpened();
  drawerRow("Compact context").click();
  await dialogOpened();
  // Nothing goes until the confirm.
  expect(h.calls.compacts).toBe(0);
  // The confirm is a Hardpoint dialog, portalled to the body.
  const confirm = dialog("Compact context");
  if (!confirm) throw new Error("no confirm dialog");
  button(confirm, "Compact").click();
  await settle();
  expect(h.calls.compacts).toBe(1);
  expect(liveNotice(h).textContent).toContain("Compacting");
  h.draw([state(false, { contextPct: 12, contextTokens: 24_000 })]);
  expect(liveNotice(h).hidden).toBe(true);
});

test("the notice above the input says the session compacts or retries, and a prompt can still go", async () => {
  const h = mount();
  h.draw([state(false, { busy: "compacting" })]);
  expect(liveNotice(h).textContent).toBe("Compacting context…");
  h.draw([state(true, { busy: "retrying" })]);
  expect(liveNotice(h).textContent).toBe("Retrying…");
  h.draw([state(false)]);
  expect(liveNotice(h).hidden).toBe(true);
});

test("the interrupt note clears once the session reports it stopped", async () => {
  const h = mount();
  h.draw([state(true)]);
  button(h.root, "Stop").click();
  await settle();
  expect(status(h)).toContain("Stop sent");
  h.draw([state(false)]);
  expect(status(h)).toBe("");
});

/** The host says a control did nothing. */
function refused(
  action: "interrupt" | "serviceTier" | "setModel" | "setThinkingLevel",
  message: string,
): UplinkFrame {
  return {
    t: "controlError",
    sessionId: "s1",
    action,
    code: "control-failed",
    message,
  };
}

test("a Stop the host says did nothing shows why, never that it was sent, whether it hears so before the ack or long after", async () => {
  const ack = Promise.withResolvers<boolean>();
  const h = mount({ onInterrupt: () => ack.promise });
  h.draw([state(true)]);
  button(h.root, "Stop").click();
  h.draw([refused("interrupt", "This session is no longer running.")]);
  ack.resolve(true);
  await settle();
  expect(status(h)).toBe("This session is no longer running.");

  const later = mount();
  later.draw([state(true)]);
  button(later.root, "Stop").click();
  await settle();
  expect(status(later)).toContain("Stop sent");
  later.draw([refused("interrupt", "It stayed out of reach.")]);
  expect(status(later)).toBe("It stayed out of reach.");
});

test("a fast mode switch the host refuses stops waiting at once", async () => {
  const h = mount();
  h.draw([state(false, { fastMode: false })]);
  chip(h).click();
  await dialogOpened();
  fast().click();
  await settle();
  h.draw([refused("serviceTier", "No fast tier for this model.")]);
  expect(fast().getAttribute("aria-busy")).toBe("false");
  expect(status(h)).toContain("The host refused that change");
  expect(h.root.querySelector(".transcript")?.textContent).toContain(
    "No fast tier for this model.",
  );
});

test("typing clears a note about the last send", async () => {
  const h = mount({ onPrompt: async () => false });
  h.draw([state(false)]);
  type(h, "hello");
  send(h).click();
  await settle();
  expect(status(h)).toContain("Message not sent");
  type(h, "hello again");
  expect(status(h)).toBe("");
});

test("the model chip and fast mode are disabled once the session has ended", async () => {
  const h = mount();
  h.draw([state(false, { fastMode: false })]);
  expect(chip(h).disabled).toBe(false);
  chip(h).click();
  await dialogOpened();
  h.draw([UplinkFrame.parse({ t: "bye", sessionId: "s1" })]);
  expect(chip(h).disabled).toBe(true);
  expect(fast().disabled).toBe(true);
});

test("an idle session's header says how long its prompt cache lasts, and the model sheet what the next message costs", async () => {
  const h = mount();
  const cached = (
    streaming: boolean,
    promptCache: PromptCache,
  ): UplinkFrame => ({
    t: "state",
    sessionId: "s1",
    model: "m",
    title: "s1",
    streaming,
    promptCache,
  });
  const readout = () => query(h.root, ".session-header .cache");
  const warm = (minutes: number): PromptCache => ({
    state: "warm",
    expiresAt: Date.now() + minutes * 60_000 - 1000,
    ttlMs: 3_600_000,
    tokens: 412_000,
  });
  h.draw([cached(false, warm(43))]);
  expect(readout()?.textContent).toBe("Cache 43 min");
  expect(readout()?.classList.contains("is-soon")).toBe(false);
  h.draw([cached(false, warm(9))]);
  expect(readout()?.classList.contains("is-soon")).toBe(true);
  // Its time passed with no word from the host.
  h.draw([cached(false, warm(-5))]);
  expect(readout()?.textContent).toBe("Cache expired");
  h.draw([cached(false, { state: "cold", reason: "model", tokens: 412_000 })]);
  expect(readout()?.textContent).toBe("Not cached");
  chip(h).click();
  await dialogOpened();
  expect(dialog("Model and effort")?.textContent).toContain(
    "Not cached: the model changed. The next message sends up to 412k tokens again.",
  );
  // A running turn uses the cache: nothing to count down.
  h.draw([cached(true, warm(43))]);
  expect(readout()).toBeNull();
});

test("a streamed reply never moves the caret, drops the draft or blurs the input", () => {
  const h = mount();
  h.draw([state(true)]);
  const field = input(h);
  type(h, "rewrite the parser");
  field.focus();
  field.setSelectionRange(7, 7);
  let text = "";
  for (let frame = 0; frame < 50; frame++) {
    text += `word ${frame} `;
    h.draw(
      [
        reply(text),
        state(true, { contextPct: frame, contextTokens: frame * 1000 }),
      ],
      frame % 2 === 0 ? [ASK] : [],
    );
  }
  h.draw([reply(text, "end"), state(false)]);
  expect(input(h) === field).toBe(true);
  expect(field.value).toBe("rewrite the parser");
  expect(document.activeElement === field).toBe(true);
  expect(field.selectionStart).toBe(7);
  expect(field.selectionEnd).toBe(7);
});

test("a send that resolves late clears neither newer text nor another session's draft", async () => {
  const drafts = new ComposerDrafts(localStorage);
  const desk: Machine = { label: "desk", offline: false, id: "desk" };
  const gate = Promise.withResolvers<boolean>();
  const h = mount({ onPrompt: () => gate.promise }, META, drafts);
  const other = mount({}, { ...META, id: "s2", title: "s2" }, drafts);
  h.draw([state(false)], [], CATALOG, desk);
  other.draw([], [], CATALOG, desk);
  type(other, "the other session's draft");
  expect(other.view.hasDraft()).toBe(false);

  type(h, "first thought");
  send(h).click();
  flushSync();
  expect(send(h).textContent?.trim()).toBe("Sending…");
  type(h, "second thought");
  gate.resolve(true);
  await settle();
  expect(input(h).value).toBe("second thought");
  expect(input(other).value).toBe("the other session's draft");
  expect(drafts.get({ machineId: "desk", sessionId: "s1" })).toBe(
    "second thought",
  );
  expect(drafts.get({ machineId: "desk", sessionId: "s2" })).toBe(
    "the other session's draft",
  );
});

test("a send to an offline machine keeps the draft until the machine is back", async () => {
  const h = mount();
  h.draw([state(false)], [], CATALOG, {
    label: "desk",
    offline: true,
    id: "desk",
  });
  type(h, "keep me");
  const offline =
    "desk is offline. Messages can't be sent until it reconnects.";
  expect(h.root.textContent).toContain(offline);
  expect(send(h).disabled).toBe(true);
  expect(send(h).title).toBe(offline);
  input(h).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }),
  );
  await settle();
  expect(h.calls.prompts).toEqual([]);
  expect(input(h).value).toBe("keep me");

  h.draw([], [], CATALOG, { label: "desk", offline: false, id: "desk" });
  expect(h.root.textContent).not.toContain(offline);
  expect(input(h).value).toBe("keep me");
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([{ text: "keep me", mode: "followUp" }]);
});

/** A `modes` frame whose plan and goal omp's settings turn off. */
function modesOff(
  plan: "inactive" | "active",
  goal: "inactive" | "active",
): UplinkFrame {
  return {
    t: "modes",
    sessionId: "s1",
    plan: { status: plan, available: false },
    goal: {
      status: goal,
      available: false,
      ...(goal === "active" ? { objective: "ship the parser" } : {}),
    },
    controllable: true,
  };
}

test("a mode omp's settings turn off offers no chip, command, Start goal or typed /name; one somehow on shows its state without controls", async () => {
  const h = mount({}, { ...META, controls: ["setMode", "commands"] });
  h.draw([state(true), modesOff("inactive", "inactive")]);
  expect(named(h.root, "Plan") === undefined).toBe(true);
  expect(named(h.root, "Goal") === undefined).toBe(true);

  // The command list names neither.
  type(h, "/");
  const listed = [
    ...find(h.root, '[role="listbox"][aria-label="Commands"]').querySelectorAll(
      ".command-name",
    ),
  ].map((node) => node.textContent);
  expect(listed).toContain("/compact");
  expect(listed).not.toContain("/plan");
  expect(listed).not.toContain("/goal");

  // The + menu has no Start goal and no Plan mode.
  type(h, "ship the parser");
  const options = button(h.root, "Message options");
  await openMenu(options);
  expect(menuItem("Message options", "Steer") === undefined).toBe(false);
  expect(menuItem("Message options", "Start goal") === undefined).toBe(true);
  expect(menuCheckbox("Message options", "Plan mode") === undefined).toBe(true);
  options.click();

  // Typed and sent, each says why and asks the session nothing.
  for (const [typed, why] of [
    ["/plan", "Plan mode is off in this session's omp settings."],
    ["/goal ship it", "Goal mode is off in this session's omp settings."],
  ] as const) {
    type(h, typed);
    send(h).click();
    await settle();
    expect(status(h)).toBe(why);
  }
  expect(h.calls.modes).toEqual([]);
  expect(h.calls.prompts).toEqual([]);

  // On anyway (the setting turned on at the desk since): its state shows,
  // with nothing to switch.
  h.draw([modesOff("active", "active")]);
  expect(named(h.root, "Plan") === undefined).toBe(true);
  expect(query(h.root, ".chip.mode.static")?.textContent).toBe("Plan");
  button(h.root, "Goal").click();
  await dialogOpened();
  const goal = dialog("Goal");
  expect(goal?.textContent).toContain("ship the parser");
  for (const control of ["Pause", "Resume", "Drop"])
    expect(
      [...(goal?.querySelectorAll("button") ?? [])].some(
        (node) => node.textContent?.trim() === control,
      ),
    ).toBe(false);
});

/** A `modes` frame with `plan` as given and no goal; `controllable` false
 *  when omp refuses mode changes from the phone. */
function modesFrame(
  plan: ModesFrame["plan"],
  controllable = true,
): UplinkFrame {
  return {
    t: "modes",
    sessionId: "s1",
    plan,
    goal: { status: "inactive" },
    controllable,
  };
}

test("the + menu's Plan mode item asks to switch and shows only what the session says", async () => {
  const h = mount({}, { ...META, controls: ["setMode"] });
  h.draw([state(false), modesFrame({ status: "inactive" })]);
  const options = button(h.root, "Message options");
  await openMenu(options);
  const item = menuCheckbox("Message options", "Plan mode");
  if (!item) throw new Error("no Plan mode");
  expect(item.getAttribute("aria-checked")).toBe("false");
  item.click();
  await settle();
  expect(h.calls.modes).toEqual([{ mode: "plan", action: "enter" }]);
  expect(menu("Message options") === null).toBe(true);
  // The switch waits on the session: the row says so, and the item stays
  // unchecked until the session's modes say plan is on.
  expect(button(h.root, "Plan").getAttribute("aria-busy")).toBe("true");
  await openMenu(options);
  expect(
    menuCheckbox("Message options", "Plan mode")?.getAttribute("aria-checked"),
  ).toBe("false");

  h.draw([modesFrame({ status: "active" })]);
  const on = menuCheckbox("Message options", "Plan mode");
  expect(on?.getAttribute("aria-checked")).toBe("true");
  on?.click();
  await settle();
  expect(h.calls.modes).toEqual([
    { mode: "plan", action: "enter" },
    { mode: "plan", action: "exit" },
  ]);
});

test("the + menu has no Plan mode item where plan mode cannot switch", async () => {
  for (const [controls, frame] of [
    // omp's settings turn plan mode off.
    [["setMode"], modesFrame({ status: "inactive", available: false })],
    // The session's bridge takes no mode switch.
    [[], modesFrame({ status: "inactive" })],
    // omp refuses mode changes from the phone.
    [["setMode"], modesFrame({ status: "inactive" }, false)],
  ] as const) {
    const h = mount({}, { ...META, controls: [...controls] });
    h.draw([state(false), frame]);
    const options = button(h.root, "Message options");
    await openMenu(options);
    expect(menuItem("Message options", "Upload media") === undefined).toBe(
      false,
    );
    expect(menuCheckbox("Message options", "Plan mode") === undefined).toBe(
      true,
    );
    options.click();
    expect(menu("Message options") === null).toBe(true);
  }
});

test("a long press on Send opens the send options alone, and its click sends nothing", async () => {
  new RecentPrompts(localStorage).add("deploy");
  // Plan mode switches here, so the + menu would offer it.
  const h = mount({}, { ...META, controls: ["setMode"] });
  h.draw([state(true), modesFrame({ status: "inactive" })]);
  type(h, "redirect");
  longPress(send(h));
  await menuOpened();
  expect(menu("Send options") === null).toBe(false);
  expect(menu("Message options") === null).toBe(true);
  for (const entry of ["Steer", "Aside", "Recent"])
    expect(menuItem("Send options", entry) === undefined).toBe(false);
  for (const entry of ["Upload media", "Camera"])
    expect(menuItem("Send options", entry) === undefined).toBe(true);
  expect(menuCheckbox("Send options", "Plan mode") === undefined).toBe(true);

  // The click that ends the press only opened the menu.
  send(h).click();
  await settle();
  expect(h.calls.prompts).toEqual([]);
  expect(input(h).value).toBe("redirect");
});

test("the Plan chip shows only while plan mode is on, and a tap leaves it once the session says so", async () => {
  const h = mount({}, { ...META, controls: ["setMode"] });
  h.draw([state(false), modesFrame({ status: "inactive" })]);
  expect(named(h.root, "Plan") === undefined).toBe(true);

  h.draw([modesFrame({ status: "active" })]);
  const plan = button(h.root, "Plan");
  expect(plan.getAttribute("aria-pressed")).toBe("true");
  plan.click();
  await settle();
  expect(h.calls.modes).toEqual([{ mode: "plan", action: "exit" }]);
  // Never on the tap: it stays, waiting, until the session's modes say plan is off.
  expect(button(h.root, "Plan").getAttribute("aria-busy")).toBe("true");

  h.draw([modesFrame({ status: "inactive" })]);
  expect(named(h.root, "Plan") === undefined).toBe(true);
});

/** A `modes` frame with precise mode as given (omp 19.6+), plan and goal off. */
function preciseFrame(
  precise: "inactive" | "active",
  controllable = true,
): UplinkFrame {
  return {
    t: "modes",
    sessionId: "s1",
    plan: { status: "inactive" },
    precise: { status: precise },
    goal: { status: "inactive" },
    controllable,
  };
}

test("the Precise chip shows only while precise mode is on, and a tap leaves it once the session says so", async () => {
  const h = mount({}, { ...META, controls: ["setMode"] });
  // A session from before omp 19.6 reports no precise mode: no chip.
  h.draw([state(false), modesFrame({ status: "inactive" })]);
  expect(named(h.root, "Precise") === undefined).toBe(true);
  h.draw([preciseFrame("inactive")]);
  expect(named(h.root, "Precise") === undefined).toBe(true);

  h.draw([preciseFrame("active")]);
  const precise = button(h.root, "Precise");
  expect(precise.getAttribute("aria-pressed")).toBe("true");
  precise.click();
  await settle();
  expect(h.calls.modes).toEqual([{ mode: "precise", action: "exit" }]);
  // Never on the tap: it stays, waiting, until the session's modes say precise is off.
  expect(button(h.root, "Precise").getAttribute("aria-busy")).toBe("true");

  h.draw([preciseFrame("inactive")]);
  expect(named(h.root, "Precise") === undefined).toBe(true);
});

test("where omp lets the phone switch no mode, precise mode shows its state with nothing to tap", () => {
  const h = mount({}, { ...META, controls: ["setMode"] });
  h.draw([state(false), preciseFrame("active", false)]);
  expect(named(h.root, "Precise") === undefined).toBe(true);
  expect(query(h.root, ".chip.mode.static")?.textContent).toBe("Precise");
});
