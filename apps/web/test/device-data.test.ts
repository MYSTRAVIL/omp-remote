import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ASK_DRAFTS_KEY, AskDrafts } from "../src/core/ask-drafts";
import {
  COMPOSER_DRAFTS_KEY,
  ComposerDrafts,
} from "../src/core/composer-drafts";
import {
  ORPHAN_KEYS,
  clearPromptData,
  removeOrphanKeys,
} from "../src/core/device-data";
import { LaunchPreferences } from "../src/core/launch-preferences";
import { RECENT_PROMPTS_KEY, RecentPrompts } from "../src/core/recent-prompts";
import { UNSENT_PROMPTS_KEY, UnsentPrompts } from "../src/core/unsent-prompts";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => localStorage.clear());

const keys = (): string[] =>
  Array.from(
    { length: localStorage.length },
    (_, i) => localStorage.key(i) ?? "",
  ).sort();

test("signing out ends the device's recent prompts, drafts and project paths, and keeps its other settings", () => {
  new RecentPrompts(localStorage).add("rotate the production key");
  new ComposerDrafts(localStorage).set(
    { machineId: "desk", sessionId: "s1" },
    "half a prompt",
  );
  new UnsentPrompts(localStorage).put({
    clientId: "c1",
    machineId: "desk",
    sessionId: "s1",
    text: "a message that never went",
    mode: "followUp",
    attachments: false,
  });
  new AskDrafts(localStorage).set(
    { sessionId: "s1", id: "q1" },
    { kind: "ask", questions: [{ question: "Which key?" }] },
    { step: 0, answers: [{ picks: [], text: "the old one" }], cards: [] },
  );
  const launch = new LaunchPreferences();
  launch.rememberProject("desk", "/work/secret-app");
  launch.setApprovalMode("yolo");
  localStorage.setItem("omp-remote.appearance", "dark");
  expect(keys()).toContain(RECENT_PROMPTS_KEY);
  expect(keys()).toContain(COMPOSER_DRAFTS_KEY);
  expect(keys()).toContain(ASK_DRAFTS_KEY);
  expect(keys()).toContain(UNSENT_PROMPTS_KEY);
  expect(keys()).toContain("omp-remote.launch.projects");

  clearPromptData(localStorage);

  expect(keys()).toEqual([
    "omp-remote.appearance",
    "omp-remote.launch.approval-mode",
  ]);
  expect(new RecentPrompts(localStorage).list()).toEqual([]);
  expect(
    new ComposerDrafts(localStorage).get({
      machineId: "desk",
      sessionId: "s1",
    }),
  ).toBeUndefined();
  expect(new LaunchPreferences().projectsFor("desk")).toEqual([]);
});

test("a browser that refuses one removal still lets the rest go", () => {
  localStorage.setItem(RECENT_PROMPTS_KEY, "[]");
  localStorage.setItem(COMPOSER_DRAFTS_KEY, "{}");
  clearPromptData({
    removeItem: (key) => {
      if (key === RECENT_PROMPTS_KEY) throw new Error("denied");
      localStorage.removeItem(key);
    },
  });
  expect(keys()).toEqual([RECENT_PROMPTS_KEY]);
});

test("boot removes the keys earlier builds left and nothing reads", () => {
  for (const key of ORPHAN_KEYS) localStorage.setItem(key, "{}");
  localStorage.setItem("omp-remote.seen-waits", "{}");
  removeOrphanKeys(localStorage);
  expect(keys()).toEqual(["omp-remote.seen-waits"]);
  expect(ORPHAN_KEYS).toEqual([
    "omp-remote.attention.held",
    "omp-remote.unread.seen",
  ]);
});
