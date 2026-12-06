import { expect, test } from "bun:test";
import type { MsgFrame } from "@omp-remote/protocol";
import { AGENT_CHAT_DROPPED, AppStore } from "../src/core/store";
import type { AgentChat } from "../src/core/transcript";

const SESSION = {
  id: "s1",
  cwd: "/home/me/proj",
  project: "proj",
  model: "m",
  title: "T",
  pid: 1,
  startedAt: 0,
};

function storeWithSession(): AppStore {
  const store = new AppStore(() => 1_000);
  store.applyFrame("m1", { t: "sessions", sessions: [SESSION] });
  return store;
}

function chat(store: AppStore, agentId = "a1"): AgentChat | undefined {
  return store.transcriptFor("s1")?.agentChats?.get(agentId);
}

/** One row of a subagent's transcript, as the host sends it. */
function row(msgId: string, text: string, role = "user"): MsgFrame {
  return { t: "msg", sessionId: "s1", phase: "end", msgId, role, text };
}

let fetches = 0;

/** This phone fetches subagent `agentId`'s rows and the host answers `rows`. */
function fetched(
  store: AppStore,
  rows: readonly MsgFrame[],
  agentId = "a1",
): void {
  fetches += 1;
  const reqId = `r${fetches}`;
  if (!store.claimAgentTranscriptFetch("s1", agentId, reqId, 0))
    throw new Error("a fetch is out already");
  store.applyFrame("m1", {
    t: "agentTranscript",
    sessionId: "s1",
    agentId,
    reqId,
    frames: [...rows],
    older: false,
  });
}

test("a message to a subagent shows at once as an echo waiting in its chat", () => {
  const store = storeWithSession();
  let emits = 0;
  store.subscribe(() => {
    emits += 1;
  });
  store.addAgentChat("s1", "a1", "look at the tests", "c1");
  expect(emits).toBe(1);
  expect(chat(store)).toEqual({
    echoes: [
      {
        kind: "message",
        msgId: expect.stringMatching(/^pending-/),
        role: "user",
        text: "look at the tests",
        streaming: false,
        pending: "steer",
        clientId: "c1",
      },
    ],
  });
  // Each send is a new map and chat, keeping the echoes it had.
  const before = store.transcriptFor("s1")?.agentChats;
  const first = chat(store)?.echoes[0];
  store.addAgentChat("s1", "a1", "and the docs", "c2");
  expect(store.transcriptFor("s1")?.agentChats).not.toBe(before);
  expect(chat(store)?.echoes[0]).toBe(first);
  expect(chat(store)?.echoes.map((echo) => echo.clientId)).toEqual([
    "c1",
    "c2",
  ]);
  expect(chat(store, "a2")).toBeUndefined();
});

test("a fetched user row with its words takes the echo in, but not the same words fetched before the send", () => {
  const store = storeWithSession();
  // The subagent's rows hold an earlier "continue" when the phone sends one.
  fetched(store, [row("u1", "continue"), row("x1", "ok", "assistant")]);
  store.addAgentChat("s1", "a1", "continue", "c1");

  // The next answer still holds only that one, and a reply in the same words.
  fetched(store, [
    row("u1", "continue"),
    row("x1", "ok", "assistant"),
    row("x2", "continue", "assistant"),
  ]);
  expect(chat(store)?.echoes.map((echo) => echo.pending)).toEqual(["steer"]);

  // Then the subagent's session file holds the message steered in.
  fetched(store, [
    row("u1", "continue"),
    row("x1", "ok", "assistant"),
    row("u2", "continue\n"),
  ]);
  expect(chat(store)).toEqual({ echoes: [] });
});

test("one fetched row takes in one echo, the oldest first, and only once", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "go on", "c1");
  store.addAgentChat("s1", "a1", "go on", "c2");

  fetched(store, [row("u1", "go on")]);
  expect(chat(store)?.echoes.map((echo) => echo.clientId)).toEqual(["c2"]);

  // The row that took in the first is no proof of the second.
  fetched(store, [row("u1", "go on"), row("x1", "on it", "assistant")]);
  expect(chat(store)?.echoes.map((echo) => echo.clientId)).toEqual(["c2"]);

  fetched(store, [row("u1", "go on"), row("u2", "go on")]);
  expect(chat(store)?.echoes).toEqual([]);
});

test("a controlError for agentChat fails the echo it names and says why, in its agent's chat only", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "stop that", "c1");
  store.addAgentChat("s1", "a2", "keep going", "c2");
  const message =
    'agent a1: Error: Agent "a1" is idle and cannot be revived (no reviver registered).';
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "agentChat",
    code: "control-failed",
    message,
    clientId: "c1",
  });
  expect(chat(store)).toMatchObject({
    echoes: [{ clientId: "c1", failed: true, pending: undefined }],
    error: message,
  });
  expect(chat(store, "a2")).toMatchObject({
    echoes: [{ clientId: "c2", pending: "steer" }],
  });
  expect(chat(store, "a2")?.error).toBeUndefined();
  // The session's transcript keeps its notice too.
  expect(store.transcriptFor("s1")?.entries.at(-1)).toMatchObject({
    role: "system",
    text: message,
  });
});

test("a message the client dropped shows as not delivered, and the next send clears why", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "summarize", "c1");
  const before = store.transcriptFor("s1")?.agentChats;
  const waiting = chat(store);
  const echo = waiting?.echoes[0];

  store.failPrompt("c1");
  expect(chat(store)).toMatchObject({
    echoes: [{ clientId: "c1", failed: true, pending: undefined }],
    error: AGENT_CHAT_DROPPED,
  });
  // A new map, chat and echo: what a view holds already is left as it was.
  expect(store.transcriptFor("s1")?.agentChats).not.toBe(before);
  expect(chat(store)).not.toBe(waiting);
  expect(chat(store)?.echoes[0]).not.toBe(echo);
  expect(echo?.pending).toBe("steer");

  store.addAgentChat("s1", "a1", "summarize", "c2");
  expect(chat(store)?.error).toBeUndefined();
  expect(
    chat(store)?.echoes.map((each) => [each.clientId, each.failed === true]),
  ).toEqual([
    ["c1", true],
    ["c2", false],
  ]);
});

test("a failed echo a fetch shows after all goes, and why with it", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "rerun it", "c1");
  store.failPrompt("c1");
  fetched(store, [row("u1", "rerun it")]);
  expect(chat(store)).toEqual({ echoes: [] });
});

test("the same words sent again after a refusal: the new row takes in the resend, and the refused one stays failed", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "rerun it", "c1");
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "agentChat",
    code: "control-failed",
    message:
      "The session did not take your message: agent control is unavailable until the host finishes starting up",
    clientId: "c1",
  });
  store.addAgentChat("s1", "a1", "rerun it", "c2");
  fetched(store, [row("u1", "rerun it")]);
  expect(
    chat(store)?.echoes.map((each) => [each.clientId, each.failed === true]),
  ).toEqual([["c1", true]]);
  // A later answer with the same row changes nothing.
  fetched(store, [row("u1", "rerun it")]);
  expect(chat(store)?.echoes.map((each) => each.clientId)).toEqual(["c1"]);
});

test("a session that ends fails what its subagents had not shown yet", () => {
  const store = storeWithSession();
  store.addAgentChat("s1", "a1", "wrap up", "c1");
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  expect(chat(store)).toMatchObject({
    echoes: [{ clientId: "c1", failed: true, pending: undefined }],
  });
  expect(chat(store)?.error).toBeUndefined();
});
