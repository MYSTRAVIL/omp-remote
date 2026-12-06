import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick, unmount } from "svelte";
import type { OverlayEntry } from "../src/core/history-nav";
import type { MediaEntry } from "../src/core/transcript";
import { downloadFileName } from "../src/ui/conversation/image-save";
import { mountMessages, statusText } from "./app-messages";
import { type MediaIsland, mountMedia } from "./fixtures/islands.svelte";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
const islands: MediaIsland[] = [];
afterEach(() => {
  for (const island of islands.splice(0)) void unmount(island);
  flushSync();
  messages?.end();
  messages = undefined;
  document.body.replaceChildren();
});

/** The app's toast and notice dock, mounted on the body as main.ts does. */
let messages: { end(): void } | undefined;

const IMAGE = "data:image/png;base64,AAAA";

/** Stands in for `nav.overlay`: `back` plays the browser back gesture, and
 *  `dismissals` counts the history entries the viewer popped by itself. */
function historyStub() {
  let close = () => {};
  let opened = 0;
  let dismissals = 0;
  return {
    onOverlay(onClose: () => void): OverlayEntry {
      close = onClose;
      opened += 1;
      return {
        dismiss() {
          dismissals += 1;
        },
      };
    },
    back: () => close(),
    opened: () => opened,
    dismissals: () => dismissals,
  };
}

/**
 * A transcript image named `name` on the page, as the media island draws it;
 * returns the island and the button that opens its viewer.
 */
function image(
  name: string | undefined,
  onOverlay: (close: () => void) => OverlayEntry,
): { island: MediaIsland; opener: HTMLButtonElement } {
  const entry: MediaEntry = {
    mediaId: "m:0",
    name,
    mimeType: "image/png",
    size: 3,
    totalChunks: 1,
    chunks: [],
    received: 1,
    status: "ready",
    dataUrl: IMAGE,
  };
  const host = document.createElement("div");
  document.body.append(host);
  const island = mountMedia(host, { entries: [entry], onOverlay });
  islands.push(island);
  const opener = host.querySelector("img.media-image")?.closest("button");
  if (!opener) throw new Error("no image button");
  return { island, opener };
}

/** Open the viewer the way a reader does: a tap on the image. */
async function open(
  name: string | undefined,
  onOverlay: (close: () => void) => OverlayEntry,
): Promise<{ island: MediaIsland; opener: HTMLButtonElement }> {
  const shown = image(name, onOverlay);
  shown.opener.focus();
  shown.opener.click();
  flushSync();
  await tick();
  return shown;
}

function viewer(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function buttonNamed(name: string): HTMLButtonElement | undefined {
  return [...(viewer()?.querySelectorAll("button") ?? [])].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
}

/** A tap at (`x`, `y`), as a finger makes it. */
function tapAt(target: Element, x: number, y: number): void {
  const init = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "touch",
    isPrimary: true,
    clientX: x,
    clientY: y,
  };
  target.dispatchEvent(new PointerEvent("pointerdown", init));
  target.dispatchEvent(new PointerEvent("pointerup", init));
}

test("downloadFileName keeps the source name with an extension matching the bytes", () => {
  expect(downloadFileName("image/png", "save-error.png")).toBe(
    "save-error.png",
  );
  expect(downloadFileName("image/webp", "desktop.png")).toBe("desktop.webp");
  expect(downloadFileName("image/png")).toBe("omp-image.png");
});

test("tapping an image opens Hardpoint's viewer on it, with one history entry", async () => {
  const history = historyStub();
  await open("x.png", history.onOverlay);
  const img = viewer()?.querySelector<HTMLImageElement>(
    "img.hp-image-viewer-image",
  );
  expect(img?.getAttribute("src")).toBe(IMAGE);
  expect(buttonNamed("Download") === undefined).toBe(false);
  expect(buttonNamed("Close") === undefined).toBe(false);
  expect(history.opened()).toBe(1);
});

test("the close button dismisses the viewer and pops its history entry", async () => {
  const history = historyStub();
  await open(undefined, history.onOverlay);
  buttonNamed("Close")?.click();
  flushSync();
  await tick();
  expect(viewer() === null).toBe(true);
  expect(history.dismissals()).toBe(1);
});

test("a tap on the backdrop dismisses the viewer and pops its history entry", async () => {
  const history = historyStub();
  await open(undefined, history.onOverlay);
  const stage = viewer()?.querySelector(".hp-image-viewer-stage");
  if (!stage) throw new Error("no stage");
  tapAt(stage, 5, 5);
  flushSync();
  await tick();
  expect(viewer() === null).toBe(true);
  expect(history.dismissals()).toBe(1);
});

test("Escape dismisses the viewer and pops its history entry", async () => {
  const history = historyStub();
  await open(undefined, history.onOverlay);
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  flushSync();
  await tick();
  expect(viewer() === null).toBe(true);
  expect(history.dismissals()).toBe(1);
});

test("the back gesture closes the viewer", async () => {
  const history = historyStub();
  await open(undefined, history.onOverlay);
  history.back();
  flushSync();
  await tick();
  expect(viewer() === null).toBe(true);
  // Back popped the entry itself: the viewer pops none.
  expect(history.dismissals()).toBe(0);
});

test("the viewer is a modal dialog named by the file name, focused on Close; closing returns focus to the image", async () => {
  const history = historyStub();
  const { opener } = await open("shot.png", history.onOverlay);
  const dialog = viewer();
  expect(dialog?.getAttribute("aria-modal")).toBe("true");
  const titleId = dialog?.getAttribute("aria-labelledby") ?? "";
  expect(document.getElementById(titleId)?.textContent).toBe("shot.png");
  expect(dialog?.querySelector("img")?.alt).toBe("shot.png");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");

  history.back();
  flushSync();
  await tick();
  expect(document.activeElement === opener).toBe(true);
});

test("a viewer without a file name is named Image viewer", async () => {
  await open(undefined, historyStub().onOverlay);
  expect(viewer()?.getAttribute("aria-label")).toBe("Image viewer");
  expect(viewer()?.querySelector("img")?.alt).toBe("Image");
});

test("Tab stays between Download and Close", async () => {
  await open(undefined, historyStub().onOverlay);
  const download = buttonNamed("Download");
  const close = buttonNamed("Close");
  expect(document.activeElement === close).toBe(true);
  close?.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    }),
  );
  flushSync();
  expect(document.activeElement === download).toBe(true);
  download?.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  flushSync();
  expect(document.activeElement === close).toBe(true);
});

test("an image that leaves the transcript closes its open viewer and pops its entry", async () => {
  const history = historyStub();
  const { island } = await open("x.png", history.onOverlay);
  void unmount(island);
  islands.splice(islands.indexOf(island), 1);
  flushSync();
  await tick();
  expect(viewer() === null).toBe(true);
  expect(history.dismissals()).toBe(1);
});

/** Records the anchors the viewer clicks, instead of navigating to them. */
function recordDownloads(): {
  downloads: { href: string; download: string }[];
  restore(): void;
} {
  const downloads: { href: string; download: string }[] = [];
  const click = HTMLAnchorElement.prototype.click;
  const create = URL.createObjectURL;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    downloads.push({ href: this.href, download: this.download });
  };
  URL.createObjectURL = () => "blob:omp-test";
  return {
    downloads,
    restore() {
      HTMLAnchorElement.prototype.click = click;
      URL.createObjectURL = create;
    },
  };
}

/** Yields until `done`, one microtask at a time (no wall-clock wait). */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await Promise.resolve();
}

test("without the File System Access API, Download is an anchor download of an object URL, and no Saved is claimed", async () => {
  const recorded = recordDownloads();
  try {
    messages = mountMessages();
    await open("x.png", historyStub().onOverlay);
    buttonNamed("Download")?.click();
    await until(() => recorded.downloads.length > 0);
    expect(recorded.downloads).toEqual([
      { href: "blob:omp-test", download: "x.png" },
    ]);
    expect(statusText()).toBe("");
  } finally {
    recorded.restore();
  }
});

test("Saved shows only after a real picker write; a dismissed picker saves nothing", async () => {
  const recorded = recordDownloads();
  const picker = window as unknown as { showSaveFilePicker?: unknown };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    blob: async () => new Blob(),
  })) as unknown as typeof fetch; // a data: URL needs no network
  try {
    // The toast is up before the viewer, as in the app; nothing the viewer
    // does takes its live line out of reach, so "Saved" is heard.
    messages = mountMessages();
    await open("x.png", historyStub().onOverlay);
    expect(
      document.querySelector('[role="status"]')?.closest("[inert]") ?? null,
    ).toBeNull();
    const download = buttonNamed("Download");

    picker.showSaveFilePicker = async () => {
      throw Object.assign(new Error("dismissed"), { name: "AbortError" });
    };
    download?.click();
    await until(() => false);
    expect(statusText()).toBe("");
    expect(recorded.downloads).toEqual([]);

    picker.showSaveFilePicker = async () => ({
      createWritable: async () => ({
        write: async () => {},
        close: async () => {},
      }),
    });
    download?.click();
    await until(() => statusText() === "Saved");
    expect(statusText()).toBe("Saved");
    expect(recorded.downloads).toEqual([]);
  } finally {
    Reflect.deleteProperty(picker, "showSaveFilePicker");
    globalThis.fetch = realFetch;
    recorded.restore();
  }
});
