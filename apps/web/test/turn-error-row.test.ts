import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  type SessionMeta,
  TURN_ERROR_KIND,
  type UplinkFrame,
  turnErrorRowId,
} from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import type { ResendOutcome } from "../src/core/resend";
import {
  type TranscriptState,
  buildTranscript,
  reduceTranscript,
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
  Reflect.deleteProperty(navigator, "clipboard");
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

const base: ControlHandlers = {
  onSelect: () => {},
  onBack: () => {},
  onOverlay: () => ({ dismiss() {} }),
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

const user = (msgId: string, text: string): UplinkFrame => ({
  t: "msg",
  sessionId: "s1",
  phase: "end",
  msgId,
  role: "user",
  text,
});
const error = (of: string, text: string): UplinkFrame => ({
  t: "msg",
  sessionId: "s1",
  phase: "end",
  msgId: turnErrorRowId(of),
  role: "system",
  kind: TURN_ERROR_KIND,
  text,
  at: 1_700_000_000_000,
});

const LIMIT = '429 {"error":{"message":"usage limit reached"}}';

/** onResendTurn calls, each settled by the test with the outcome it chooses. */
function resender() {
  const calls: string[] = [];
  let pending: PromiseWithResolvers<ResendOutcome> | undefined;
  return {
    calls,
    handlers: {
      ...base,
      onResendTurn: (_sessionId, errorId) => {
        calls.push(errorId);
        pending = Promise.withResolvers<ResendOutcome>();
        return pending.promise;
      },
    } satisfies ControlHandlers,
    /** The row draws the outcome two promise hops after it resolves. */
    settle: async (outcome: ResendOutcome) => {
      pending?.resolve(outcome);
      await pending?.promise;
      await Promise.resolve();
      await Promise.resolve();
      flushSync();
    },
  };
}

function open(
  handlers: ControlHandlers,
  state: TranscriptState,
  { offline = false, reachable = true, loading = false } = {},
) {
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  const draw = (next: TranscriptState, over = { offline, reachable }) =>
    view.update(
      over.reachable ? META : { ...META, reachable: false },
      next,
      handlers,
      [],
      { models: [], roles: [] },
      "tower",
      over.offline,
      undefined,
      undefined,
      loading,
    );
  draw(state);
  const all = <T extends HTMLElement>(selector: string) => [
    ...view.node.querySelectorAll<T>(selector),
  ];
  return {
    view,
    draw,
    rows: () => all<HTMLElement>(".turn-error"),
    buttons: () => all<HTMLButtonElement>(".turn-error .resend-button"),
    notes: () =>
      all<HTMLElement>(".turn-error .resend-note")
        .filter((note) => !note.hidden)
        .map((note) => note.textContent?.trim()),
  };
}

test("a failed turn's row says what went wrong; its raw text opens under it as text, never as markup", () => {
  const raw = '503 <!doctype html><b>**Bad**</b><img src="x">\n  next line';
  const { rows, view } = open(
    base,
    buildTranscript([user("u1", "go"), error("a1", raw)]),
  );
  const [row] = rows();
  expect(row?.querySelector(".tool-name")?.textContent).toBe(
    "Provider error (503)",
  );
  const card = row?.querySelector("details");
  expect(card?.open).toBe(false);
  const text = card?.querySelector("pre");
  expect(text?.textContent).toBe(raw);
  expect(text?.childElementCount).toBe(0);
  // It is this row, not the generic notice beside it.
  expect(view.node.textContent).not.toContain("Turn error");
  // No handler: nothing to resend with.
  expect(row?.querySelector(".resend-button")).toBeNull();
});

test("the row shows its time as other rows do, and its text can be copied", async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (text: string) => {
        written.push(text);
      },
    },
    configurable: true,
  });
  const { rows } = open(base, buildTranscript([error("a1", LIMIT)]));
  const [row] = rows();
  expect(row?.querySelector("time")?.dateTime).toBe(
    new Date(1_700_000_000_000).toISOString(),
  );
  row?.querySelector<HTMLButtonElement>(".message-copy")?.click();
  expect(written).toEqual([LIMIT]);
});

test("find in the conversation reads the raw text and opens the row", () => {
  const { rows, view } = open(base, buildTranscript([error("a1", LIMIT)]));
  view.node
    .querySelector<HTMLButtonElement>('button[aria-label^="Search"]')
    ?.click();
  const input = view.node.querySelector<HTMLInputElement>(
    'input[type="search"]',
  );
  if (!input) throw new Error("no search field");
  input.value = "usage limit reached";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(rows()[0]?.querySelector("details")?.open).toBe(true);
});

test("two queued prompts that failed in a row each have their own Resend, which names its prompt", () => {
  const r = resender();
  const { buttons } = open(
    r.handlers,
    buildTranscript([
      user("u1", "run the tests\nall of them"),
      error("a1", LIMIT),
      user("u2", "then deploy"),
      error("a2", LIMIT),
    ]),
  );
  expect(buttons().map((b) => b.textContent?.trim())).toEqual([
    "Resend",
    "Resend",
  ]);
  expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual([
    "Resend “run the tests”",
    "Resend “then deploy”",
  ]);
  buttons()[1]?.click();
  expect(r.calls).toEqual(["a2:error"]);
});

test("a double tap resends once; a resend that did not go says why, and the button goes once it did", async () => {
  const r = resender();
  const state = buildTranscript([user("u1", "go"), error("a1", LIMIT)]);
  const { buttons, notes, draw } = open(r.handlers, state);
  const [button] = buttons();
  button?.click();
  button?.click();
  expect(r.calls).toHaveLength(1);
  expect(button?.disabled).toBe(true);
  expect(button?.textContent?.trim()).toBe("Sending…");
  await r.settle("not-taken");
  expect(notes()).toEqual(["Not sent. Check the connection and try again."]);
  expect(button?.disabled).toBe(false);

  button?.focus();
  button?.click();
  expect(notes()).toEqual([]);
  state.entries.push({
    kind: "message",
    msgId: "pending-1",
    role: "user",
    text: "go",
    streaming: false,
    pending: "followUp",
    clientId: "c2",
  });
  await r.settle("sent");
  draw(state);
  expect(buttons()).toEqual([]);
  // The button went with the focus: the conversation has it.
  expect(document.activeElement?.classList.contains("feed")).toBe(true);
});

test("Resend waits, with the reason, while the machine is offline or the session unreachable; an ended session has none", () => {
  const r = resender();
  const state = buildTranscript([user("u1", "go"), error("a1", LIMIT)]);
  const { buttons, notes, draw } = open(r.handlers, state, { offline: true });
  expect(buttons()[0]?.disabled).toBe(true);
  expect(buttons()[0]?.getAttribute("aria-label")).toBe(
    "Resend “go”. Its machine is offline.",
  );
  expect(notes()).toEqual(["Resend is waiting. Its machine is offline."]);
  draw(state, { offline: false, reachable: false });
  expect(notes()).toEqual([
    "Resend is waiting. This session is not reachable.",
  ]);
  buttons()[0]?.click();
  expect(r.calls).toEqual([]);
  draw(state, { offline: false, reachable: true });
  expect(buttons()[0]?.disabled).toBe(false);
  reduceTranscript(state, { t: "bye", sessionId: "s1" });
  draw(state);
  expect(buttons()).toEqual([]);
});

test("a turn that did work has the row and no Resend", () => {
  const { rows, buttons } = open(
    resender().handlers,
    buildTranscript([
      user("u1", "go"),
      {
        t: "tool",
        sessionId: "s1",
        phase: "end",
        callId: "c1",
        name: "bash",
        status: "done",
        preview: "",
        title: "ls",
      },
      error("a1", LIMIT),
    ]),
  );
  expect(rows()).toHaveLength(1);
  expect(buttons()).toEqual([]);
});

test("a turn that fails while the conversation is open is said once; one in the history is not", () => {
  const state = buildTranscript([error("a0", LIMIT), user("u1", "go")]);
  const { view, draw } = open(base, state);
  const live = () =>
    view.node.querySelector(".visually-hidden")?.textContent ?? "";
  expect(live()).toBe("");
  reduceTranscript(state, error("a1", "refusal (bio): no"));
  draw(state);
  expect(live()).toBe("Turn failed: Refused (bio)");
});
