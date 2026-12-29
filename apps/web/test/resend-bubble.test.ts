import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { BTW_INJECT_KIND, type SessionMeta } from "@omp-remote/protocol";
import { tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import type { OverlayEntry } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import type { ResendOutcome } from "../src/core/resend";
import {
  type MessageEntry,
  type TranscriptState,
  emptyTranscript,
} from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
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
afterEach(() => {
  disposeViews();
  document.body.replaceChildren();
});

const onOverlay = (): OverlayEntry => ({ dismiss() {} });

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "s1",
  pid: 1,
  startedAt: 1,
};

const base: ControlHandlers = {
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

/** A prompt echo, not delivered unless `over` says otherwise. */
function echo(over: Partial<MessageEntry> = {}): MessageEntry {
  return {
    kind: "message",
    msgId: "local-1",
    role: "user",
    text: "run the tests",
    streaming: false,
    clientId: "c-1",
    failed: true,
    ...over,
  };
}

function transcript(entry: MessageEntry, ended = false): TranscriptState {
  return { ...emptyTranscript(), entries: [entry], ended };
}

/** onResend calls, each settled by the test with the outcome it chooses. */
function resender(): {
  handlers: ControlHandlers;
  calls: { sessionId: string; clientId: string }[];
  settle(outcome: ResendOutcome): void;
  settled(): Promise<void>;
} {
  const calls: { sessionId: string; clientId: string }[] = [];
  let pending: PromiseWithResolvers<ResendOutcome> | undefined;
  let last: Promise<ResendOutcome> | undefined;
  return {
    calls,
    handlers: {
      ...base,
      onResend: (sessionId, clientId) => {
        calls.push({ sessionId, clientId });
        pending = Promise.withResolvers<ResendOutcome>();
        last = pending.promise;
        return pending.promise;
      },
    },
    settle: (outcome) => pending?.resolve(outcome),
    // The view draws the outcome two promise hops after it resolves.
    settled: async () => {
      await last;
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function open(
  handlers: ControlHandlers,
  state: TranscriptState,
  machineOffline = false,
): SessionView {
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  view.update(
    META,
    state,
    handlers,
    [],
    { models: [], roles: [] },
    "tower",
    machineOffline,
  );
  return view;
}

function resendButton(view: SessionView): HTMLButtonElement | null {
  return view.node.querySelector<HTMLButtonElement>(
    ".message-user .resend-button",
  );
}

function label(view: SessionView): HTMLElement {
  const node = view.node.querySelector<HTMLElement>(
    ".message-user .role-label",
  );
  if (!node) throw new Error("no role label");
  return node;
}

function note(view: SessionView): HTMLElement | null {
  return view.node.querySelector<HTMLElement>(".message-user .resend-note");
}

function blockedNote(view: SessionView): HTMLElement | null {
  return view.node.querySelector<HTMLElement>(".message-user .resend-blocked");
}

test("a not-delivered prompt offers Resend, which resends it by its clientId", async () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  const button = resendButton(view);
  expect(button).not.toBeNull();
  expect(button?.hidden).toBe(false);
  expect(button?.disabled).toBe(false);
  button?.click();
  expect(r.calls).toEqual([{ sessionId: "s1", clientId: "c-1" }]);
  // In flight: one attempt at a time, and it says so.
  expect(button?.disabled).toBe(true);
  expect(button?.textContent).toBe("Sending…");
  button?.click();
  label(view).click();
  expect(r.calls).toHaveLength(1);
  r.settle("cancelled");
  await r.settled();
  expect(button?.disabled).toBe(false);
  expect(button?.textContent).toBe("Resend");
  expect(note(view)?.hidden).toBe(true);
});

test("tapping the not-delivered label resends too, and it is a keyboard button", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  const node = label(view);
  expect(node.textContent).toBe("not delivered");
  expect(node.getAttribute("role")).toBe("button");
  expect(node.tabIndex).toBe(0);
  node.click();
  expect(r.calls).toEqual([{ sessionId: "s1", clientId: "c-1" }]);
});

test("the label answers Enter like a button", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  label(view).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  expect(r.calls).toEqual([{ sessionId: "s1", clientId: "c-1" }]);
});

test("Resend is disabled, with a reason, while the machine is offline", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()), true);
  const button = resendButton(view);
  expect(button?.hidden).toBe(false);
  expect(button?.disabled).toBe(true);
  expect(button?.getAttribute("aria-label")).toContain("offline");
  // A phone has no tooltip: the reason is written in the bubble.
  expect(blockedNote(view)?.hidden).toBe(false);
  expect(blockedNote(view)?.textContent).toContain("offline");
  expect(label(view).getAttribute("aria-disabled")).toBe("true");
  label(view).click();
  expect(r.calls).toHaveLength(0);
});

test("Resend is disabled while the session is unreachable", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  view.update(
    { ...META, reachable: false },
    transcript(echo()),
    r.handlers,
    [],
    { models: [], roles: [] },
    "tower",
  );
  expect(resendButton(view)?.disabled).toBe(true);
  expect(blockedNote(view)?.textContent).toContain("not reachable");
});

test("an ended session offers no Resend", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo(), true));
  expect(resendButton(view)?.hidden ?? true).toBe(true);
  expect(label(view).hasAttribute("role")).toBe(false);
  label(view).click();
  expect(r.calls).toHaveLength(0);
});

test("without onResend there is no Resend", () => {
  const view = open(base, transcript(echo()));
  expect(resendButton(view)?.hidden ?? true).toBe(true);
  expect(label(view).textContent).toBe("not delivered");
  expect(label(view).hasAttribute("role")).toBe(false);
});

test("a resend the link did not take says so, until the next attempt", async () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  resendButton(view)?.click();
  r.settle("not-taken");
  await r.settled();
  expect(note(view)?.hidden).toBe(false);
  expect(note(view)?.textContent).toBe(
    "Not sent. Check the connection and try again.",
  );
  resendButton(view)?.click();
  expect(note(view)?.hidden).toBe(true);
  expect(r.calls).toHaveLength(2);
});

test("lost photos and a failed upload each say what happened", async () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo({ text: "" })));
  resendButton(view)?.click();
  r.settle("photos-lost");
  await r.settled();
  expect(note(view)?.textContent).toContain("no longer on this phone");
  resendButton(view)?.click();
  r.settle("upload-failed");
  await r.settled();
  expect(note(view)?.textContent).toContain("did not upload");
});

test("once the same bubble waits again, its Resend and note are gone", async () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo()));
  const bubble = view.node.querySelector(".message-user");
  resendButton(view)?.click();
  r.settle("not-taken");
  await r.settled();
  expect(note(view)?.hidden).toBe(false);
  view.update(
    META,
    transcript(echo({ failed: undefined, pending: "steer" })),
    r.handlers,
    [],
    { models: [], roles: [] },
    "tower",
  );
  // Keyed by msgId: the same node, back to waiting in place.
  expect(view.node.querySelector(".message-user") === bubble).toBe(true);
  expect(label(view).textContent).toBe("steering in…");
  expect(resendButton(view)?.hidden).toBe(true);
  expect(note(view)?.hidden).toBe(true);
  expect(label(view).hasAttribute("role")).toBe(false);
});

test("a not-delivered prompt offers Discard beside Resend, and alone once the session ended or its machine is offline; focus and the screen reader follow", async () => {
  const discarded: [string, string][] = [];
  const r = resender();
  const handlers: ControlHandlers = {
    ...r.handlers,
    onDiscard: (sessionId, clientId) => discarded.push([sessionId, clientId]),
  };
  const discardOf = (view: SessionView) =>
    view.node.querySelector<HTMLButtonElement>(".message-user .discard-button");
  const live = open(handlers, transcript(echo()));
  expect(discardOf(live)?.textContent).toBe("Discard");
  expect(resendButton(live)?.nextElementSibling === discardOf(live)).toBe(true);
  // Not while a resend is on its way.
  resendButton(live)?.click();
  expect(discardOf(live)?.disabled).toBe(true);
  r.settle("not-taken");
  await r.settled();
  expect(discardOf(live)?.disabled).toBe(false);
  discardOf(live)?.focus();
  discardOf(live)?.click();
  // The line empties, then says it.
  await tick();
  await tick();
  expect(discarded).toEqual([["s1", "c-1"]]);
  expect(document.activeElement === live.node.querySelector(".feed")).toBe(
    true,
  );
  expect(live.node.querySelector('[aria-atomic="true"]')?.textContent).toBe(
    "Message discarded.",
  );

  const ended = open(handlers, transcript(echo(), true));
  expect(resendButton(ended)?.hidden ?? true).toBe(true);
  expect(discardOf(ended)?.disabled).toBe(false);
  const offline = open(handlers, transcript(echo()), true);
  expect(discardOf(offline)?.disabled).toBe(false);
  const waiting = open(
    handlers,
    transcript(echo({ failed: undefined, pending: "followUp" })),
  );
  expect(discardOf(waiting)).toBeNull();
});

test("a /btw request passed to the session is the user's bubble labelled btw → main, its text as Markdown", () => {
  const view = open(
    resender().handlers,
    transcript(
      echo({
        msgId: "user-9",
        text: "Use the **v2** endpoint.",
        clientId: undefined,
        failed: undefined,
        msgKind: BTW_INJECT_KIND,
      }),
    ),
  );
  expect(label(view).textContent).toBe("btw → main");
  expect(resendButton(view)).toBeNull();
  const text = view.node.querySelector(".message-user.message-btw .text");
  expect(text?.querySelector("strong")?.textContent).toBe("v2");
});

test("a not-delivered prompt from before a restart says its attachments are gone, until it goes again", () => {
  const r = resender();
  const view = open(r.handlers, transcript(echo({ attached: "gone" })));
  expect(note(view)?.textContent).toBe(
    "Its attachments are no longer on this phone.",
  );
  const waiting = echo({
    attached: "gone",
    failed: undefined,
    pending: "followUp",
  });
  view.update(META, transcript(waiting), r.handlers, [], {
    models: [],
    roles: [],
  });
  expect(view.node.textContent).not.toContain("no longer on this phone");
  view.dispose();
});
