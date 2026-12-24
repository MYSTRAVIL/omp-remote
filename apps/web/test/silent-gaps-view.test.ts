/// <reference lib="dom" />
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  OMP_ERROR_KIND,
  OMP_WARNING_KIND,
  REPLY_CUT_KIND,
  type SealedFrame,
  type SessionMeta,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import { AppStore } from "../src/core/store";
import { emptyTranscript } from "../src/core/transcript";
import type { ControlHandlers } from "../src/ui/handlers";
import { SessionView } from "./fixtures/session-view.svelte";

// What happened to the user's work reads on the open session: each test
// drives the view from the store, as the app does.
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
  flushSync();
  document.body.replaceChildren();
  localStorage.clear();
});

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "m",
  title: "T",
  pid: 1,
  startedAt: 1,
};

function open(over: Partial<ControlHandlers> = {}) {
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
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onContinue: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...over,
  };
  const store = new AppStore();
  store.setMachineList(["m1"]);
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
  const send = (...frames: SealedFrame[]): void => {
    for (const frame of frames) store.applyFrame("m1", frame);
    view.update(
      store.selectedSession() ?? META,
      store.transcriptFor("s1") ?? emptyTranscript(),
      handlers,
      store.pendingInteractions("s1"),
      { models: [], roles: [] },
      "tower",
    );
  };
  store.applyFrame("m1", { t: "sessions", sessions: [META] });
  store.select("s1");
  send();
  const text = (selector: string): string =>
    view.node.querySelector(selector)?.textContent?.trim() ?? "";
  return { view, send, text };
}

const state = (
  extra: Partial<Extract<SealedFrame, { t: "state" }>> = {},
): SealedFrame => ({
  t: "state",
  sessionId: "s1",
  model: "m",
  streaming: false,
  title: "T",
  contextPct: 80,
  ...extra,
});
const notice = (
  msgId: string,
  text: string,
  over: Partial<Extract<SealedFrame, { t: "msg" }>>,
): SealedFrame => ({
  t: "msg",
  sessionId: "s1",
  phase: "end",
  msgId,
  role: "system",
  text,
  ...over,
});

test("the line above the message box says why the session does not go on, and a message can still be written", () => {
  const { view, send, text } = open();
  const line = () => text(".composer-live-notice");
  const input = view.node.querySelector("textarea");
  send(
    state({
      busy: "retrying",
      busyReason: "Usage limit reached",
      busyUntil: Date.now() + 3 * 3_600_000,
    }),
  );
  expect(line()).toMatch(/^Usage limit reached, retries .*\d/);
  send(state({ deskWait: "confirm the deploy" }));
  expect(line()).toBe("Waiting at the desk: confirm the deploy");
  expect(input?.disabled).toBe(false);
  // Its last word said it works; that is old now.
  send(state({ streaming: true }), {
    t: "sessions",
    sessions: [{ ...META, relinking: true }],
  });
  expect(line()).toBe("Reconnecting to the session…");
  expect(input?.disabled).toBe(false);
  send({ t: "sessions", sessions: [META] });
  expect(line()).toBe("");
});

test("a session whose omp died says so, with Continue where it can reopen", () => {
  const died = open();
  died.send(state(), { t: "bye", sessionId: "s1", unexpected: true });
  expect(died.text(".ended")).toStartWith(
    "omp stopped unexpectedly. Continue reopens it on its machine;",
  );
  const alone = open({ onContinue: undefined });
  alone.send(state(), { t: "bye", sessionId: "s1", unexpected: true });
  expect(alone.text(".ended")).toStartWith(
    "omp stopped unexpectedly. Start a new session",
  );
  // An exit is not a crash.
  const left = open();
  left.send(state(), { t: "bye", sessionId: "s1" });
  expect(left.text(".ended")).toStartWith("This session has ended.");
});

test("omp's own errors and warnings are read without a tap", () => {
  const { view, send } = open();
  send(
    notice("e", "Paused: the cost cap of $5 is reached.", {
      kind: OMP_ERROR_KIND,
    }),
    notice("w", "The config has an unknown key.", { kind: OMP_WARNING_KIND }),
    notice("c", "The reply hit the output limit.", { kind: REPLY_CUT_KIND }),
  );
  const rows = [...view.node.querySelectorAll(".turn-error details")];
  expect(
    rows.map((row) => [
      row.hasAttribute("open"),
      row.querySelector(".tool-name")?.textContent,
      row.querySelector("pre")?.textContent,
    ]),
  ).toEqual([
    [true, "omp error", "Paused: the cost cap of $5 is reached."],
    [true, "omp warning", "The config has an unknown key."],
    [true, "Reply cut off", "The reply hit the output limit."],
  ]);
});

test("a background job that failed never reads as completed", () => {
  const { view, send } = open();
  const result = (id: string) =>
    `<system-notice>\nBackground job ${id} (bun test) has completed.\nResume your work using the result below.\n3 tests failed\n</system-notice>`;
  send(
    notice("n1", result("b1"), { kind: "async-result", outcome: "failed" }),
    notice("n2", result("b2"), { kind: "async-result", outcome: "cancelled" }),
    notice("n3", result("b3"), { kind: "async-result" }),
    notice(
      "n4",
      "<system-notice>\n2 background jobs have completed. Resume your work using the results below.\n\n── Job b4 (lint) ──\nno\n</system-notice>",
      { kind: "async-result", outcome: "failed" },
    ),
  );
  expect(
    [...view.node.querySelectorAll(".notice-card")].map((card) => [
      card.querySelector(".tool-name")?.textContent,
      card.querySelector(".tool-detail")?.textContent,
      card.classList.contains("failed"),
    ]),
  ).toEqual([
    ["Background job failed", "3 tests failed", true],
    ["Background job cancelled", "3 tests failed", false],
    ["Background result", "Background job b3 (bun test) has completed.", false],
    ["Background job failed", "── Job b4 (lint) ──", true],
  ]);
});

test("an edit that skipped a file lists it with the reason, and its card is not done", () => {
  const { view, send, text } = open();
  send({
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId: "c1",
    name: "edit",
    status: "done",
    preview: "",
    diff: [
      { path: "src/a.ts", lines: [{ kind: "add", line: 1, text: "x" }] },
      {
        path: "src/b.ts",
        lines: [],
        failed: "The text to replace was not found.",
      },
    ],
  });
  expect(text(".tool-detail")).toBe("2 files, 1 not applied");
  expect(
    view.node.querySelector(".tool-status")?.getAttribute("aria-label"),
  ).toBe("1 of 2 files not applied");
  expect(text(".tool-diff-file:last-child")).toBe(
    "src/b.tsNot applied: The text to replace was not found.",
  );
});

/** Open the ⋯ menu and run its item `name`, then confirm it. */
async function endSession(view: SessionView): Promise<void> {
  view.node
    .querySelector<HTMLButtonElement>('button[aria-label="Session options"]')
    ?.click();
  for (let i = 0; i < 2; i += 1) await tick();
  flushSync();
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.includes("End session"))
    ?.click();
  for (let i = 0; i < 3; i += 1) await tick();
  flushSync();
  const confirm = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[role="alertdialog"] button, [role="dialog"] button',
    ),
  ].findLast((button) => button.textContent?.trim() === "End session");
  if (confirm === undefined) throw new Error("no confirm");
  confirm.click();
  for (let i = 0; i < 3; i += 1) await tick();
  flushSync();
}

test("an End session that did not go says so", async () => {
  const { view, send, text } = open({ onCloseSession: async () => false });
  send(state());
  await endSession(view);
  expect(text(".composer-status")).toBe(
    "End session not sent. Check the connection and try again.",
  );
});
