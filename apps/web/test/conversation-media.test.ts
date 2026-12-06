import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta, UplinkFrame } from "@omp-remote/protocol";
import { flushSync, unmount } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import type { OverlayEntry } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type MediaEntry,
  type TranscriptState,
  buildTranscript,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { islandProps } from "../src/ui/island-props.svelte";
import {
  type MediaIsland,
  type MediaProps,
  mountMedia,
} from "./fixtures/islands.svelte";
import { SessionView } from "./fixtures/session-view.svelte";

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

const islands: MediaIsland[] = [];
const views: SessionView[] = [];
afterEach(() => {
  for (const island of islands.splice(0)) void unmount(island);
  for (const view of views.splice(0)) view.dispose();
  flushSync();
  document.body.replaceChildren();
});

/** These tests never open the viewer, so its history entry stays inert. */
const onOverlay = (): OverlayEntry => ({ dismiss() {} });

function entry(over: Partial<MediaEntry>): MediaEntry {
  return {
    mediaId: "m:0",
    mimeType: "image/png",
    size: 1,
    totalChunks: 1,
    chunks: [],
    received: 1,
    status: "loading",
    ...over,
  };
}

/** The media island in a detached host; assign `props.entries` to redraw. */
function renderMedia(entries: readonly MediaEntry[]): {
  host: HTMLElement;
  props: MediaProps;
} {
  const host = document.createElement("div");
  const props = islandProps<MediaProps>({ entries, onOverlay });
  islands.push(mountMedia(host, props));
  return { host, props };
}

test("a ready entry renders an <img> from its data URL, framed, as the viewer's button", () => {
  const { host } = renderMedia([
    entry({ status: "ready", dataUrl: "data:image/png;base64,AAAA" }),
  ]);
  const img = host.querySelector<HTMLImageElement>("img.media-image");
  expect(img === null).toBe(false);
  expect(img?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  expect(img?.getAttribute("alt")).toBe("");
  expect(img?.parentElement?.tagName).toBe("BUTTON");
  expect(img?.parentElement?.getAttribute("aria-label")).toBe("Open image");
  expect(img?.closest(".hp-media-frame") === null).toBe(false);
});

test("a sent video plays in the bubble from its own copy, and a redraw keeps its player", () => {
  const video = entry({
    mediaId: "pending-1:0",
    mimeType: "video/mp4",
    name: "clip.mp4",
    status: "ready",
    dataUrl: "blob:clip",
    local: true,
  });
  const { host, props } = renderMedia([video]);
  const player = host.querySelector<HTMLVideoElement>("video.media-video");
  expect(player?.getAttribute("src")).toBe("blob:clip");
  expect(player?.controls).toBe(true);
  expect(player?.hasAttribute("playsinline")).toBe(true);
  expect(player?.preload).toBe("metadata");
  expect(player?.getAttribute("aria-label")).toBe("clip.mp4");
  expect(host.querySelector("img") === null).toBe(true);

  // The host's photo of the same prompt lands: the video's player stays.
  props.entries = [
    video,
    entry({ status: "ready", dataUrl: "data:image/png;base64,AAAA" }),
  ];
  flushSync();
  expect(host.querySelector("video.media-video") === player).toBe(true);
  expect(host.querySelector("img.media-image") === null).toBe(false);
});

test("loading and deferred hold the image's frame with a skeleton block, error and expired a marker, none an <img>", () => {
  const { host, props } = renderMedia([]);
  for (const status of ["loading", "deferred"] as const) {
    props.entries = [entry({ status })];
    flushSync();
    const block = host.querySelector(".hp-media-frame .hp-skeleton");
    expect(block?.getAttribute("data-variant")).toBe("block");
    expect(block?.getAttribute("aria-hidden")).toBe("true");
    // Screen readers still learn an image is coming.
    expect(
      host.querySelector(".hp-media-frame .hp-visually-hidden")?.textContent,
    ).toBeTruthy();
    expect(host.querySelector("img") === null).toBe(true);
  }
  props.entries = [entry({ status: "error" })];
  flushSync();
  expect(host.querySelector(".media-error")?.textContent).toBe(
    "[image unavailable]",
  );
  expect(host.querySelector("img") === null).toBe(true);
  props.entries = [entry({ status: "expired" })];
  flushSync();
  expect(host.querySelector(".media-error")?.textContent).toBe(
    "Image no longer available on the host",
  );
  expect(host.querySelector("img") === null).toBe(true);
});

test("an empty list clears the container", () => {
  const { host, props } = renderMedia([
    entry({ status: "ready", dataUrl: "data:image/png;base64,AAAA" }),
  ]);
  props.entries = [];
  flushSync();
  expect(host.children.length).toBe(0);
  expect(host.textContent).toBe("");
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

const handlers: ControlHandlers = {
  onSelect: () => {},
  onBack: () => {},
  onOverlay,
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

/** Image `mediaId` announced in session s1, anchored to message "m" or tool
 *  call "c1"; `deferred` marks a backfill announcement. */
function announce(
  mediaId: string,
  anchor: "message" | "tool",
  deferred?: true,
): UplinkFrame {
  return {
    t: "mediaInit",
    sessionId: "s1",
    mediaId,
    anchor:
      anchor === "tool"
        ? { kind: "tool", callId: "c1" }
        : { kind: "message", msgId: "m" },
    mimeType: "image/png",
    size: 1,
    totalChunks: 1,
    deferred,
  };
}

function sessionView(asking: ControlHandlers): SessionView {
  const view = new SessionView(
    META,
    asking,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  return view;
}

test("a drawn session asks its host for each deferred image and for no other", () => {
  const asked: string[] = [];
  const asking: ControlHandlers = {
    ...handlers,
    onMediaFetch: (sessionId, mediaId) => asked.push(`${sessionId} ${mediaId}`),
  };
  const view = sessionView(asking);
  const transcript = buildTranscript([
    announce("in-message", "message", true),
    announce("in-tool", "tool", true),
    announce("arriving", "message"),
    announce("gone", "message", true),
    { t: "mediaError", sessionId: "s1", mediaId: "gone", code: "expired" },
  ]);
  view.update(META, transcript, asking, [], { models: [], roles: [] });
  expect(asked.sort()).toEqual(["s1 in-message", "s1 in-tool"]);
});

test("a drawn message shows its image once its bytes land, under its markdown", () => {
  const view = sessionView(handlers);
  const transcript: TranscriptState = emptyTranscript();
  const draw = (frame: UplinkFrame): void => {
    reduceTranscript(transcript, frame);
    view.update(META, transcript, handlers, [], { models: [], roles: [] });
  };
  draw({
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: "m",
    role: "assistant",
    text: "**look**",
  });
  draw(announce("m:0", "message"));
  const message = view.node.querySelector(".message-assistant");
  expect(message?.querySelector(".text.hp-prose strong")?.textContent).toBe(
    "look",
  );
  expect(message?.querySelector(".message-media .hp-skeleton") === null).toBe(
    false,
  );
  draw({
    t: "mediaChunk",
    sessionId: "s1",
    mediaId: "m:0",
    index: 0,
    data: "AA==",
  });
  const img = message?.querySelector<HTMLImageElement>(
    ".message-media img.media-image",
  );
  expect(img?.getAttribute("src")).toBe("data:image/png;base64,AA==");
});

/** A PNG's header alone, which is all happy-dom reads: it loads a `data:`
 *  URL at once and takes the natural size from the header. */
function png(width: number, height: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6], 24);
  return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Lets the image's `decode()` settle and the view catch up. */
async function decoded(): Promise<void> {
  await Promise.resolve();
  flushSync();
}

test("bytes that land while the block shows fade in over it, in the same frame, and the block goes when the fade ends", async () => {
  // happy-dom has no Hardpoint tokens: --skeleton-delay reads as 0, so the
  // block shows once the mount's effects ran.
  const { host, props } = renderMedia([
    entry({ mediaId: "fade:0", status: "loading" }),
  ]);
  flushSync();
  const frame = host.querySelector(".hp-media-frame");
  const block = host.querySelector(".hp-skeleton");
  expect(block?.getAttribute("data-state")).toBe("visible");
  expect(host.querySelector(".media-box") === null).toBe(false);

  props.entries = [
    entry({ mediaId: "fade:0", status: "ready", dataUrl: png(640, 480) }),
  ];
  flushSync();
  await decoded();
  // The frame and its block stay: the image takes their place, not a new frame.
  expect(host.querySelector(".hp-media-frame") === frame).toBe(true);
  expect(host.querySelector(".hp-skeleton") === block).toBe(true);
  const img = host.querySelector<HTMLImageElement>("img.media-image");
  expect(img?.classList.contains("is-arriving")).toBe(true);
  // The image holds the frame's box now.
  expect(host.querySelector(".media-box") === null).toBe(true);

  img?.dispatchEvent(new Event("animationend"));
  flushSync();
  expect(host.querySelector(".hp-skeleton") === null).toBe(true);
  expect(img?.classList.contains("is-arriving")).toBe(false);
  expect(img?.parentElement?.getAttribute("aria-label")).toBe("Open image");
});

test("with reduced motion the image cuts in: no fade, and the block goes at once", async () => {
  // The device asks for reduced motion; every other query answers as before.
  const real = window.matchMedia;
  window.matchMedia = (query: string): MediaQueryList => {
    const list = real.call(window, query);
    if (query.includes("prefers-reduced-motion: reduce"))
      Object.defineProperty(list, "matches", { value: true });
    return list;
  };
  try {
    const { host, props } = renderMedia([
      entry({ mediaId: "still:0", status: "loading" }),
    ]);
    flushSync();
    expect(host.querySelector(".hp-skeleton")?.getAttribute("data-state")).toBe(
      "visible",
    );
    props.entries = [
      entry({ mediaId: "still:0", status: "ready", dataUrl: png(640, 480) }),
    ];
    flushSync();
    await decoded();
    const img = host.querySelector<HTMLImageElement>("img.media-image");
    expect(img?.className.includes("is-")).toBe(false);
    expect(host.querySelector(".hp-skeleton") === null).toBe(true);
  } finally {
    window.matchMedia = real;
  }
});

test("an image that fails to load drops the block and the 4:3 box: the browser draws it broken, as before", () => {
  const { host, props } = renderMedia([
    entry({ mediaId: "broken:0", status: "loading" }),
  ]);
  flushSync();
  expect(host.querySelector(".hp-skeleton")?.getAttribute("data-state")).toBe(
    "visible",
  );
  // happy-dom loads only `data:` URLs, so this one waits until the error below.
  props.entries = [
    entry({ mediaId: "broken:0", status: "ready", dataUrl: "blob:broken" }),
  ];
  flushSync();
  const img = host.querySelector<HTMLImageElement>("img.media-image");
  expect(host.querySelector(".hp-skeleton") === null).toBe(false);

  img?.dispatchEvent(new Event("error"));
  flushSync();
  expect(host.querySelector(".hp-skeleton") === null).toBe(true);
  expect(host.querySelector(".media-box") === null).toBe(true);
  expect(img?.className.includes("is-")).toBe(false);
});

test("an image drawn again takes the size it drew at from the start, and shows at once", async () => {
  const first = renderMedia([
    entry({ mediaId: "again:0", status: "ready", dataUrl: png(640, 480) }),
  ]);
  await decoded();
  void unmount(islands.splice(0, 1)[0] as MediaIsland);
  flushSync();
  expect(first.host.children.length).toBe(0);

  // Drawn again in a fresh view: the block has not shown yet when the image,
  // already loaded, is ready to draw.
  const host = document.createElement("div");
  document.body.append(host);
  islands.push(
    mountMedia(
      host,
      islandProps<MediaProps>({
        entries: [
          entry({
            mediaId: "again:0",
            status: "ready",
            dataUrl: png(640, 480),
          }),
        ],
        onOverlay,
      }),
    ),
  );
  flushSync();
  const img = host.querySelector<HTMLImageElement>("img.media-image");
  expect(img?.getAttribute("width")).toBe("640");
  expect(img?.getAttribute("height")).toBe("480");
  expect(host.querySelector(".media-box") === null).toBe(true);
  expect(host.querySelector(".hp-skeleton") === null).toBe(true);
  expect(img?.className.includes("is-")).toBe(false);
});
