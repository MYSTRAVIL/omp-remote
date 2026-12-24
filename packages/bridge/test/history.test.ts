import { expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { branchMove, historyFrames } from "../src/history";

/** A stored session entry, with only the fields the backfill reads. */
function entry(fields: Record<string, unknown>): SessionEntry {
  // Test fake: omp's entries carry more (id, parent id, usage, model, ...).
  return fields as unknown as SessionEntry;
}
const user = (text: string, timestamp: number) =>
  entry({
    type: "message",
    message: { role: "user", content: text, timestamp },
  });
const assistant = (timestamp: number, ...content: unknown[]) =>
  entry({
    type: "message",
    message: { role: "assistant", content, timestamp },
  });
const answered = (toolCallId: string, text = "", isError = false) =>
  entry({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId,
      content: [{ type: "text", text }],
      isError,
      timestamp: 0,
    },
  });
const call = (
  id: string,
  name: string,
  args: unknown = {},
  intent?: string,
) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
  ...(intent === undefined ? {} : { intent }),
});

test("the branch comes back as the live feed showed it", () => {
  const frames = historyFrames("s1", [
    user("fix the flaky test", 1_000),
    assistant(
      2_000,
      { type: "thinking", thinking: "Where is it?" },
      { type: "text", text: "Reading it first." },
      call("c1", "read", { path: "a.test.ts" }, "Read the test"),
      call("c4", "bash", { command: "bun test a.test.ts" }),
      // The question surfaces as an interaction, never as a card.
      call("c2", "ask"),
    ),
    answered("c1", "1: test('flaky', ...)"),
    answered("c4", "1 fail", true),
    entry({ type: "model_change", model: "p/other" }),
    // A tool-call-only message is no row; its device call still runs.
    assistant(
      3_000,
      call("c3", "write", {
        path: "xd://lsp",
        content: JSON.stringify({ query: "findRefs" }),
      }),
    ),
  ]);

  expect(frames).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "user-1000",
      role: "user",
      text: "fix the flaky test",
      at: 1_000,
    },
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "assistant-2000",
      role: "assistant",
      text: "Reading it first.",
      at: 2_000,
    },
    {
      t: "tool",
      sessionId: "s1",
      phase: "end",
      callId: "c1",
      name: "read",
      status: "done",
      title: "Read the test",
      preview: "a.test.ts\n\n1: test('flaky', ...)",
    },
    {
      t: "tool",
      sessionId: "s1",
      phase: "end",
      callId: "c4",
      name: "bash",
      status: "error",
      title: "bun test a.test.ts",
      preview: "bun test a.test.ts\n\n1 fail",
    },
    {
      t: "tool",
      sessionId: "s1",
      phase: "start",
      callId: "c3",
      name: "lsp",
      status: "running",
      title: "findRefs",
      preview: "findRefs",
    },
  ]);
});

test("a /btw request passed to the session comes back as the user's message, labelled as one", () => {
  const custom = (fields: Record<string, unknown>) =>
    entry({
      type: "custom_message",
      display: true,
      timestamp: "1970-01-01T00:00:05.000Z",
      ...fields,
    });
  const frames = historyFrames("s1", [
    user("ship it", 1_000),
    custom({
      customType: "btw-inject",
      attribution: "user",
      content: [
        { type: "text", text: "Use the v2 endpoint." },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
    }),
    // Any other custom message stays out of the feed.
    custom({ customType: "session-stop-continuation", content: "go on" }),
  ]);
  expect(frames).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "user-1000",
      role: "user",
      text: "ship it",
      at: 1_000,
    },
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "user-5000",
      role: "user",
      text: "Use the v2 endpoint.",
      at: 5_000,
      kind: "btw-inject",
    },
  ]);
});

test("out:// replies come back as assistant prose, a reply write with no card", () => {
  const frames = historyFrames("s1", [
    assistant(
      2_000,
      call("o1", "write", { path: "out://", content: "Halfway there." }),
      call("b1", "bash", { command: "echo done > out://" }),
    ),
    answered("o1", "Shown to the user."),
    entry({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "b1",
        content: [{ type: "text", text: "" }],
        details: { replies: ["done\n"] },
        isError: false,
        timestamp: 0,
      },
    }),
  ]);
  expect(
    frames.map((f) =>
      f.t === "msg"
        ? [f.msgId, f.role, f.text]
        : [f.t, f.t === "tool" ? f.callId : ""],
    ),
  ).toEqual([
    ["o1:reply:0", "assistant", "Halfway there."],
    ["tool", "b1"],
    ["b1:reply:0", "assistant", "done\n"],
  ]);
});

test("only the newest rows since the last /clear go back, within the text budget", () => {
  const texts = historyFrames("s1", [
    user("before the clear", 0),
    entry({ type: "reset_boundary" }),
    ...Array.from({ length: 250 }, (_, i) => user(`m${i}`, i + 1)),
  ]).map((f) => (f.t === "msg" ? f.text : f.t));
  expect(texts).toEqual(Array.from({ length: 200 }, (_, i) => `m${i + 50}`));

  // The newest message goes even alone past the budget; nothing older does.
  const times = historyFrames("s1", [
    user("old", 1),
    assistant(2, { type: "text", text: "short" }),
    user("x".repeat(300 * 1024), 3),
  ]).map((f) => (f.t === "msg" ? f.at : f.t));
  expect(times).toEqual([3]);
});

test("tool cards' titles and bodies count against the text budget", () => {
  // 200 calls, each answered with more output than a card body holds.
  const calls = Array.from({ length: 200 }, (_, i) =>
    call(`c${i}`, "bash", { command: `step ${i}` }),
  );
  const frames = historyFrames("s1", [
    assistant(1, ...calls),
    ...calls.map((c) => answered(c.id, "o".repeat(4096))),
  ]);
  const bytes = frames.reduce(
    (sum, f) =>
      sum + (f.t === "tool" ? Buffer.byteLength(`${f.title}${f.preview}`) : 0),
    0,
  );
  expect(bytes).toBeLessThanOrEqual(256 * 1024);
  expect(frames.length).toBeLessThan(200);
  // The newest cards are the ones kept.
  expect(frames.at(-1)).toMatchObject({ callId: "c199", phase: "end" });
});

test("an answered ask comes back as a card with its question and answer; an open one stays out", () => {
  const frames = historyFrames("s1", [
    assistant(
      1_000,
      call("q1", "ask", { questions: [{ question: "Which track?" }] }),
      call("q2", "ask", { questions: [{ question: "Still open?" }] }),
    ),
    entry({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "q1",
        toolName: "ask",
        content: [{ type: "text", text: "User selected: Portfolio" }],
        details: {
          question: "Which track?",
          options: ["Portfolio", "Risk"],
          multi: false,
          selectedOptions: ["Portfolio"],
        },
        isError: false,
        timestamp: 0,
      },
    }),
  ]);
  expect(frames).toEqual([
    {
      t: "tool",
      sessionId: "s1",
      phase: "end",
      callId: "q1",
      name: "ask",
      status: "done",
      title: "Which track?",
      preview: "Which track?\n\u2192 Portfolio",
    },
  ]);
});

test("a rewind in place drops the rows past the cut and sends none again", () => {
  const ask = user("fix the flaky test", 1_000);
  const reply = assistant(
    2_000,
    { type: "text", text: "Reading it." },
    call("c1", "read", { path: "a.test.ts" }),
  );
  const result = answered("c1", "1: test('flaky')");
  const follow = user("now run it", 3_000);
  const ran = assistant(4_000, { type: "text", text: "It passes." });
  const before = [ask, reply, result, follow, ran];
  // Esc Esc on "now run it": the leaf goes back to the result before it.
  const move = branchMove("s1", before, [ask, reply, result]);
  expect(move.dropped.toSorted()).toEqual(["m:assistant-4000", "m:user-3000"]);
  expect(move.added).toEqual([]);
});

test("a /tree move onto another branch drops this one's rows and sends that one's", () => {
  const ask = user("pick a store", 1_000);
  const sqlite = assistant(2_000, { type: "text", text: "SQLite it is." });
  const redis = assistant(3_000, { type: "text", text: "Redis it is." });
  const tool = assistant(4_000, call("c9", "bash", { command: "redis-cli" }));
  const move = branchMove("s1", [ask, redis, tool], [ask, sqlite]);
  // The tool-call-only message showed no row, but its card did.
  expect(move.dropped.toSorted()).toEqual([
    "m:assistant-3000",
    "m:assistant-4000",
    "t:c9",
  ]);
  expect(move.added).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "assistant-2000",
      role: "assistant",
      text: "SQLite it is.",
      at: 2_000,
    },
  ]);
});

test("a cut copy of a message keeps its row and sends it again, cut", () => {
  const ask = user("explain", 1_000);
  const full = assistant(
    2_000,
    { type: "text", text: "First part. " },
    { type: "text", text: "Second part." },
  );
  const cut = assistant(2_000, { type: "text", text: "First part. " });
  const move = branchMove("s1", [ask, full], [ask, cut]);
  expect(move.dropped).toEqual([]);
  expect(move.added).toMatchObject([
    { msgId: "assistant-2000", text: "First part. " },
  ]);
});

const failed = (timestamp: number, errorMessage: string, extra = {}) =>
  entry({
    type: "message",
    message: {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage,
      timestamp,
      ...extra,
    },
  });
const ids = (branch: SessionEntry[]) =>
  historyFrames("s1", branch).map((frame) =>
    frame.t === "msg" ? frame.msgId : frame.t,
  );

test("a failed turn comes back with its error, one omp went on from without", () => {
  expect(
    historyFrames("s1", [
      user("first", 1_000),
      failed(1_100, "429 usage limit reached"),
    ]).at(-1),
  ).toEqual({
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: "assistant-1100:error",
    role: "system",
    kind: "turn-error",
    text: "429 usage limit reached",
    at: 1_100,
  });
  // Two queued prompts that failed one after the other.
  expect(
    ids([
      user("first", 1_000),
      failed(1_100, "429"),
      user("second", 1_200),
      failed(1_300, "429"),
    ]),
  ).toEqual([
    "user-1000",
    "assistant-1100:error",
    "user-1200",
    "assistant-1300:error",
  ]);
  expect(
    ids([
      user("first", 1_000),
      failed(1_100, "503"),
      assistant(1_200, { type: "text", text: "done" }),
      user("second", 1_300),
      failed(1_400, "503", { retryRecovery: { status: "superseded" } }),
    ]),
  ).toEqual(["user-1000", "assistant-1200", "user-1300"]);
});

test("a turn omp cut off comes back with why, one the user stopped or a rule interrupted without", () => {
  const cutOff = (timestamp: number, errorMessage: string) =>
    failed(timestamp, errorMessage, { stopReason: "aborted" });
  expect(
    ids([
      user("first", 1_000),
      cutOff(1_100, "Previous OMP process exited before completing the turn."),
      user("second", 1_200),
      cutOff(1_300, "Interrupted by user"),
      user("third", 1_400),
      failed(1_500, "", {
        stopReason: "length",
        content: [{ type: "text", text: "Half of" }],
      }),
    ]),
  ).toEqual([
    "user-1000",
    "assistant-1100:error",
    "user-1200",
    "user-1400",
    "assistant-1500",
    "assistant-1500:cut",
  ]);
});

test("a call whose background job outlived it comes back as that job ended, or running, with the notice of its result", () => {
  const left = (id: string, jobId: string) =>
    entry({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        content: [{ type: "text", text: "started" }],
        details: { async: { state: "running", jobId, type: "bash" } },
        isError: false,
        timestamp: 2_100,
      },
    });
  const frames = historyFrames(
    "s1",
    [
      assistant(
        2_000,
        call("c1", "bash", { command: "a" }),
        call("c2", "bash", { command: "b" }),
      ),
      left("c1", "bg_1"),
      left("c2", "bg_2"),
      entry({
        type: "custom_message",
        customType: "async-result",
        content: "Background job bg_1 completed",
        display: true,
        details: { jobs: [{ jobId: "bg_1", status: "cancelled" }] },
        timestamp: "1970-01-01T00:00:05.000Z",
      }),
    ],
    undefined,
    undefined,
    new Set(["bg_2"]),
  );
  expect(
    frames.map((f) =>
      f.t === "tool" ? [f.callId, f.status] : [f.msgId, f.kind, f.outcome],
    ),
  ).toEqual([
    ["c1", "cancelled"],
    ["c2", "running"],
    ["system-5000", "async-result", "cancelled"],
  ]);
});

test("a refusal, which omp stores beside the conversation, comes back as the turn's error", () => {
  const refusal = entry({
    type: "custom",
    customType: "provider_refusal",
    timestamp: new Date(1_150).toISOString(),
    data: { errorMessage: "Refusal (bio)", timestamp: 1_100, content: [] },
  });
  expect(ids([user("first", 1_000), refusal])).toEqual([
    "user-1000",
    "assistant-1100:error",
  ]);
  // A fallback model answered after it.
  expect(
    ids([
      user("first", 1_000),
      refusal,
      assistant(1_200, { type: "text", text: "done" }),
    ]),
  ).toEqual(["user-1000", "assistant-1200"]);
});

test("a move of the branch drops the error of a turn it left", () => {
  const first = user("first", 1_000);
  const { dropped } = branchMove("s1", [first, failed(1_100, "429")], [first]);
  expect(dropped).toContain("m:assistant-1100:error");
});
