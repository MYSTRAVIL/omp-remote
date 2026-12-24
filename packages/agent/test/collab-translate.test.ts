import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuestFrame } from "@oh-my-pi/pi-wire";
import {
  type AgentRow,
  type BranchLeafFrame,
  type DownlinkFrame,
  type FormFieldAnswer,
  type TodosFrame,
  UplinkFrame,
  transcriptRowKey,
} from "@omp-remote/protocol";
// A real host-frame trace captured live (scripts/parity/collab-capture-trace.ts):
// a prompt that triggers a bash tool call and a "done" reply. Cast once here — a
// JSON module is untyped; every frame is Zod-parsed before use below.
import rawTrace from "../src/collab/__fixtures__/collab-trace.json";
import {
  type CollabHostFrame,
  CollabHostFrameSchema,
} from "../src/collab/schema";
import { CollabTranslator } from "../src/collab/translate";

const trace = rawTrace as unknown[];

type Msg = Extract<UplinkFrame, { t: "msg" }>;
type Tool = Extract<UplinkFrame, { t: "tool" }>;
type State = Extract<UplinkFrame, { t: "state" }>;
type Attention = Extract<UplinkFrame, { t: "attention" }>;

function replayTrace(): UplinkFrame[] {
  const translator = new CollabTranslator("sess-1");
  const out: UplinkFrame[] = [];
  for (const frame of trace) {
    const parsed = CollabHostFrameSchema.safeParse(frame);
    if (parsed.success) out.push(...translator.host(parsed.data));
  }
  return out;
}

const msgs = (frames: UplinkFrame[]): Msg[] =>
  frames.filter((f): f is Msg => f.t === "msg");
const tools = (frames: UplinkFrame[]): Tool[] =>
  frames.filter((f): f is Tool => f.t === "tool");
const states = (frames: UplinkFrame[]): State[] =>
  frames.filter((f): f is State => f.t === "state");

test("the fixture trace parses to at least the frames we translate", () => {
  const parsedCount = trace.filter(
    (f) => CollabHostFrameSchema.safeParse(f).success,
  ).length;
  // welcome + snapshot + events + entries + states; only genuinely unknown types (e.g. a notice-free bus frame) may drop.
  expect(parsedCount).toBeGreaterThanOrEqual(trace.length - 1);
});

test("every emitted frame is a schema-valid UplinkFrame", () => {
  for (const frame of replayTrace()) {
    expect(UplinkFrame.safeParse(frame).success).toBe(true);
  }
});

test("msg frames carry the Collab source time, one per message across its phases", () => {
  const out = msgs(replayTrace());
  // The prompt entry carries only an ISO `timestamp`.
  expect(out.find((m) => m.role === "user")?.at).toBe(
    Date.parse("2026-09-14T15:11:47.898Z"),
  );
  // The streamed "done" reply takes its message's numeric ms `timestamp`.
  expect(out.at(-1)?.at).toBe(1789398710759);
  const atByMsg = new Map<string, Set<number | undefined>>();
  for (const m of out) {
    const seen = atByMsg.get(m.msgId) ?? new Set();
    seen.add(m.at);
    atByMsg.set(m.msgId, seen);
  }
  for (const seen of atByMsg.values()) {
    expect(seen.size).toBe(1);
    expect(seen.has(undefined)).toBe(false);
  }
});

test("a streamed reply keys its row by its timestamp, the same row its snapshot entry lands on after a reconnect", () => {
  const assistant = (text: string, timestamp: number) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp,
  });
  const live = new CollabTranslator("s");
  const event = (type: string, text: string, timestamp: number) =>
    live.host({
      t: "event",
      event: { type, message: assistant(text, timestamp) },
    });
  const frames = msgs([
    // omp can send an update before its start; every event shares the time.
    ...event("message_update", "Hi", 1_000),
    ...event("message_start", "Hi", 1_000),
    ...event("message_end", "Hi there", 1_000),
    ...event("message_start", "Next", 4_000),
  ]);
  expect(frames.map((m) => [m.phase, m.msgId, m.at])).toEqual([
    ["start", "assistant-1000", 1_000],
    ["update", "assistant-1000", 1_000],
    ["end", "assistant-1000", 1_000],
    ["start", "assistant-4000", 4_000],
  ]);
  // A restarted translator replays the history as a snapshot: the reply lands
  // on the row it streamed into, not a second one.
  const reconnected = new CollabTranslator("s");
  const snapshot = msgs(
    reconnected.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        { type: "message", id: "e1", message: assistant("Hi there", 1_000) },
      ],
    }),
  );
  expect(snapshot.map((m) => [m.phase, m.msgId, m.text])).toEqual([
    ["end", "assistant-1000", "Hi there"],
  ]);
});

test("omp's trailing update after a reply ends opens no second row; a new reply in that millisecond still does", () => {
  const live = new CollabTranslator("s");
  const event = (type: string, text: string) =>
    live.host({
      t: "event",
      event: {
        type,
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          timestamp: 1_000,
        },
      },
    });
  const frames = msgs([
    ...event("message_update", "Hi"),
    ...event("message_end", "Hi there"),
    // omp's final snapshot, repeating the ended reply.
    ...event("message_update", "Hi there"),
    // A genuinely new reply sharing the millisecond starts from other text.
    ...event("message_update", "Also"),
  ]);
  expect(frames.map((m) => [m.phase, m.msgId, m.text])).toEqual([
    ["start", "assistant-1000", "Hi"],
    ["end", "assistant-1000", "Hi there"],
    ["start", "assistant-1000-2", "Also"],
  ]);
});

test("the injected prompt appears exactly once, as the user's message", () => {
  const out = replayTrace();
  const userMsgs = msgs(out).filter((m) => m.role === "user");
  expect(userMsgs).toHaveLength(1);
  expect(userMsgs[0]?.text).toContain("echo pong");
  // toolResult / custom roles must never leak through as chat messages.
  expect(
    msgs(out).some((m) => m.role === "toolResult" || m.role === "custom"),
  ).toBe(false);
});

test("a custom_message notice is a system message labelled by its customType", () => {
  const translator = new CollabTranslator("s");
  const notice =
    "<system-notice>\nBackground job bg_5 has completed. Resume your work using the result below.\nomp/18.1.13\nEXIT=0\n</system-notice>";
  const out = msgs(
    translator.host(
      CollabHostFrameSchema.parse({
        t: "snapshot-chunk",
        final: true,
        entries: [
          {
            type: "custom_message",
            id: "c1",
            customType: "async-result",
            content: notice,
            display: true,
          },
          {
            type: "custom_message",
            id: "c2",
            customType: "collab-prompt",
            content: "run it",
            display: true,
          },
        ],
      }),
    ),
  );
  expect(out).toEqual([
    {
      t: "msg",
      sessionId: "s",
      phase: "end",
      msgId: "c1",
      role: "system",
      text: notice,
      kind: "async-result",
    },
    // The injected remote prompt stays the user's message, unlabelled.
    {
      t: "msg",
      sessionId: "s",
      phase: "end",
      msgId: "c2",
      role: "user",
      text: "run it",
    },
  ]);
});

test("a /btw request passed to the session is the user's message, labelled as one, with its photos live", () => {
  const translator = new CollabTranslator("s");
  const entry = {
    type: "custom_message",
    id: "b1",
    customType: "btw-inject",
    display: true,
    attribution: "user",
    content: [
      { type: "text", text: "Use the v2 endpoint." },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
    timestamp: "2026-12-21T10:00:00.000Z",
  };
  const out = translator.host({ t: "entry", entry });
  expect(msgs(out)).toEqual([
    {
      t: "msg",
      sessionId: "s",
      phase: "end",
      msgId: "b1",
      role: "user",
      text: "Use the v2 endpoint.",
      at: Date.parse("2026-12-21T10:00:00.000Z"),
      kind: "btw-inject",
    },
  ]);
  expect(out.find((f) => f.t === "mediaInit")).toMatchObject({
    anchor: { kind: "message", msgId: "b1" },
  });
  // A snapshot sends the row again, without the photos.
  const again = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [entry],
  });
  expect(msgs(again)).toMatchObject([
    { msgId: "b1", role: "user", kind: "btw-inject" },
  ]);
  expect(again.some((f) => f.t === "mediaInit")).toBe(false);
});

test("an injected developer reminder is a system notice labelled by its reason", () => {
  const translator = new CollabTranslator("s");
  const reminder =
    '<system-reminder reason="rule_violation" rule="ts-no-test-timers">\nAvoid real timers.\n</system-reminder>';
  const out = msgs(
    translator.host(
      CollabHostFrameSchema.parse({
        t: "snapshot-chunk",
        final: true,
        entries: [
          {
            type: "message",
            id: "d1",
            message: {
              role: "developer",
              content: [{ type: "text", text: reminder }],
            },
          },
          {
            type: "message",
            id: "d2",
            message: { role: "developer", content: "plain note" },
          },
        ],
      }),
    ),
  );
  expect(out).toEqual([
    {
      t: "msg",
      sessionId: "s",
      phase: "end",
      msgId: "d1",
      role: "system",
      text: reminder,
      kind: "rule_violation",
    },
    {
      t: "msg",
      sessionId: "s",
      phase: "end",
      msgId: "d2",
      role: "system",
      text: "plain note",
    },
  ]);
});

test("the assistant reply streams under one stable msgId and never emits an empty bubble", () => {
  const out = replayTrace();
  const assistant = msgs(out).filter((m) => m.role === "assistant");
  expect(assistant.length).toBeGreaterThan(0);
  const ids = new Set(assistant.map((m) => m.msgId));
  expect(ids.size).toBe(1); // one assistant message this turn, not collapsed and not split
  expect(assistant.at(-1)?.phase).toBe("end");
  expect(assistant.every((m) => m.text.length > 0)).toBe(true);
  // distinct from the user prompt's id (no cross-message collapse)
  const userId = msgs(out).find((m) => m.role === "user")?.msgId;
  expect(ids.has(userId ?? "")).toBe(false);
});

test("the bash tool round-trips as start -> end under a single callId", () => {
  const out = tools(replayTrace());
  const byCall = new Map<string, Tool[]>();
  for (const t of out)
    byCall.set(t.callId, [...(byCall.get(t.callId) ?? []), t]);
  const bash = [...byCall.values()].find((frames) =>
    frames.some((f) => f.name === "bash"),
  );
  expect(bash).toBeDefined();
  expect(bash?.[0]?.phase).toBe("start");
  expect(bash?.at(-1)?.phase).toBe("end");
  expect(bash?.at(-1)?.status).toBe("done");
});

test("state frames track streaming start and stop", () => {
  const out = states(replayTrace());
  expect(out.length).toBeGreaterThanOrEqual(2);
  expect(out.some((s) => s.streaming)).toBe(true);
  expect(out.at(-1)?.streaming).toBe(false);
  expect(out.at(-1)?.model).toBe("Claude Opus 4.8");
});

test("agent lifecycle drives the working flag immediately, reusing the footer", () => {
  const translator = new CollabTranslator("s");
  // Establish the footer (model/effort/context) from a real state.
  translator.host({
    t: "state",
    state: {
      isStreaming: false,
      model: { name: "Opus" },
      thinkingLevel: "xhigh",
      contextUsage: { percent: 12 },
    },
  });
  // A turn begins before any output (initial thinking): the footer must flip to
  // working at once and keep the last model/effort/context.
  const started = states(
    translator.host({ t: "event", event: { type: "agent_start" } }),
  );
  expect(started.at(-1)).toMatchObject({
    streaming: true,
    model: "Opus",
    thinkingLevel: "xhigh",
    contextPct: 12,
  });
  // The agent finishing flips back to idle and raises one idle attention.
  const ended = translator.host({ t: "event", event: { type: "agent_end" } });
  expect(states(ended).at(-1)?.streaming).toBe(false);
  expect(ended.some((f) => f.t === "attention" && f.reason === "idle")).toBe(
    true,
  );
});

test("the footer says when omp compacts or retries, and the word goes with the next state, a new turn, the run's end or a rejoin", () => {
  const translator = new CollabTranslator("s");
  const send = (raw: unknown) =>
    states(translator.host(CollabHostFrameSchema.parse(raw))).at(-1)?.busy;
  const state = (extra: Record<string, unknown>) =>
    send({ t: "state", state: { isStreaming: false, ...extra } });
  const event = (raw: Record<string, unknown>) =>
    send({ t: "event", event: raw });

  expect(state({ isCompacting: true })).toBe("compacting");
  expect(state({ isCompacting: false })).toBeUndefined();
  expect(state({ isRetrying: true })).toBe("retrying");
  expect(state({ isRetrying: false })).toBeUndefined();

  // The state that would clear a compaction never came: the next turn does.
  state({ isCompacting: true });
  expect(event({ type: "turn_start" })).toBeUndefined();

  // A failed loop pauses its run for the retry; only the run's end clears it.
  state({ isRetrying: true });
  expect(event({ type: "agent_end", isTerminal: false })).toBe("retrying");
  expect(event({ type: "agent_start" })).toBe("retrying");
  expect(event({ type: "agent_end" })).toBeUndefined();

  state({ isCompacting: true });
  expect(states(translator.host(welcome(false))).at(-1)?.busy).toBeUndefined();

  // An omp before 19.4.10 names neither in its state: its events tell.
  event({ type: "auto_retry_start", delayMs: 60_000, errorMessage: "529" });
  expect(state({})).toBe("retrying");
  expect(event({ type: "auto_retry_end", success: true })).toBeUndefined();
});

test("a footer names its model's catalog id and display name, and a model the room names without them none of the last one's", () => {
  const translator = new CollabTranslator("s");
  // Two providers can serve one id: the catalog id tells them apart.
  const model = {
    provider: "litellm-local",
    id: "qwen3.8:27b",
    name: "Qwen3.8 27B",
  };
  const named = states(
    translator.host({ t: "state", state: { isStreaming: false, model } }),
  ).at(-1);
  expect(named).toMatchObject({
    model: "Qwen3.8 27B",
    modelId: "litellm-local/qwen3.8:27b",
    modelName: "Qwen3.8 27B",
  });
  const bare = states(
    translator.host({
      t: "state",
      state: { isStreaming: false, model: { id: "other" } },
    }),
  ).at(-1);
  expect(bare?.model).toBe("other");
  expect(bare?.modelId).toBeUndefined();
  expect(bare?.modelName).toBeUndefined();
});

test("ordering: prompt precedes the tool which precedes the reply", () => {
  const out = replayTrace();
  const promptAt = out.findIndex((f) => f.t === "msg" && f.role === "user");
  const toolAt = out.findIndex((f) => f.t === "tool");
  const replyAt = out.findIndex((f) => f.t === "msg" && f.role === "assistant");
  expect(promptAt).toBeGreaterThanOrEqual(0);
  expect(promptAt).toBeLessThan(toolAt);
  expect(toolAt).toBeLessThan(replyAt);
});

test("prompt stays off Collab while interrupt maps to its native guest frame", () => {
  const translator = new CollabTranslator("s");
  const prompt: DownlinkFrame = {
    t: "prompt",
    sessionId: "s",
    text: "hello",
    mode: "followUp",
  };
  expect(translator.downlink(prompt)).toBeNull();
  expect(translator.downlink({ t: "interrupt", sessionId: "s" })).toEqual({
    t: "abort",
  });
});

test("spawn and sync downlink frames are ignored", () => {
  const translator = new CollabTranslator("s");
  expect(
    translator.downlink({
      t: "spawn",
      machineId: "m",
      cwd: "/tmp",
      approvalMode: "write",
      spawnId: "spawn-nonce-1",
    }),
  ).toBeNull();
  expect(translator.downlink({ t: "sync" })).toBeNull();
});

test("a select ui-request becomes an ask interaction and its reply maps back to ui-response", () => {
  const translator = new CollabTranslator("s");
  const [interaction] = translator.host({
    t: "ui-request",
    request: {
      reqId: 7,
      kind: "select",
      title: "Pick one",
      options: ["Allow", { label: "Deny", description: "block it" }],
      initialIndex: 1,
    },
  });
  if (!interaction || interaction.t !== "interaction")
    throw new Error("expected an interaction frame");
  expect(interaction.id).toBe("ui-7");
  expect(interaction.payload.kind).toBe("ask");
  if (interaction.payload.kind !== "ask")
    throw new Error("expected ask payload");
  expect(interaction.payload.questions[0]?.question).toBe("Pick one");
  expect(interaction.payload.questions[0]?.options).toEqual([
    { label: "Allow" },
    { label: "Deny", description: "block it" },
  ]);
  expect(interaction.payload.questions[0]?.recommended).toBe(1);

  const guest = translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: interaction.id,
    response: { kind: "ask", answers: ["Deny"] },
  });
  expect(guest).toEqual({ t: "ui-response", reqId: 7, value: "Deny" });
});

/** omp's own ask-dialog entries, as its collab delegation offers them. */
const OTHER = "Other (type your own)";
const NEXT = "Next \u2192";

function askSelect(
  translator: CollabTranslator,
  reqId: number,
  multi = false,
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId,
      kind: "select",
      title: "Which track?",
      options: [
        { label: "Portfolio, risk", description: "a" },
        { label: "Portfolio", description: "b" },
        OTHER,
        ...(multi ? [NEXT] : []),
        "Chat about this",
      ],
      selectionMarker: multi ? "checkbox" : "radio",
    },
  });
}

test("only omp's ask dialog carries its chat-redirect label as the skip answer", () => {
  const translator = new CollabTranslator("s");
  const payload = (frames: UplinkFrame[]) => {
    const [frame] = frames;
    if (frame?.t !== "interaction") throw new Error("expected an interaction");
    return frame.payload;
  };
  expect(payload(askSelect(translator, 1))).toMatchObject({
    kind: "ask",
    skipLabel: "Chat about this",
  });
  expect(payload(askSelect(translator, 2, true))).toMatchObject({
    skipLabel: "Chat about this",
  });
  // A plain select (no `Other`), even one offering the same label, and an
  // editor cannot be skipped.
  const unskippable: CollabHostFrame[] = [
    {
      t: "ui-request",
      request: {
        reqId: 3,
        kind: "select",
        title: "OK?",
        options: ["yes", "no"],
      },
    },
    {
      t: "ui-request",
      request: {
        reqId: 4,
        kind: "select",
        title: "Next?",
        options: ["Chat about this", "Go"],
      },
    },
    {
      t: "ui-request",
      request: { reqId: 5, kind: "editor", title: "Edit message" },
    },
  ];
  for (const frame of unskippable) {
    const asked = payload(translator.host(frame));
    expect(asked.kind).toBe("ask");
    expect("skipLabel" in asked).toBe(false);
  }
});

test("a free-text answer to a single select goes through Other and its editor, not as a cancelling label", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-1",
      response: { kind: "ask", answers: ["Neither, do both"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 1, value: OTHER });
  expect(translator.host({ t: "ui-request-end", reqId: 1 })).toHaveLength(1);

  // omp's follow-up editor is answered for the phone, which never sees it.
  const editor = translator.host({
    t: "ui-request",
    request: { reqId: 2, kind: "editor", title: "Custom answer: Which track?" },
  });
  expect(editor).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "Neither, do both" },
  ]);
  expect(translator.host({ t: "ui-request-end", reqId: 2 })).toEqual([]);

  // The next question surfaces to the phone as usual.
  expect(askSelect(translator, 3)[0]?.t).toBe("interaction");
});

test("an exact option label on a single select still answers directly", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-1",
      response: { kind: "ask", answers: ["Portfolio"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 1, value: "Portfolio" });
  expect(askSelect(translator, 2)[0]?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

test("a joined multi-select answer toggles each label, then finishes with Next", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1, true);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-1",
      response: { kind: "ask", answers: ["Portfolio, risk, Portfolio"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 1, value: "Portfolio, risk" });
  expect(askSelect(translator, 2, true)).toEqual([]);
  expect(askSelect(translator, 3, true)).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "Portfolio" },
    { t: "ui-response", reqId: 3, value: NEXT },
  ]);
});

test("a multi-select answer with custom text ends through Other and its editor", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1, true);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-1",
      response: { kind: "ask", answers: ["Portfolio, also spot"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 1, value: "Portfolio" });
  expect(askSelect(translator, 2, true)).toEqual([]);
  expect(
    translator.host({
      t: "ui-request",
      request: { reqId: 3, kind: "editor", title: "Custom answer" },
    }),
  ).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: OTHER },
    { t: "ui-response", reqId: 3, value: "also spot" },
  ]);
});

/** omp 19's form dialog (the `ask` tool) as its collab delegation sends a
 *  checkbox group: the form's labels, `Other`, and `Next` while it may finish;
 *  no chat redirect. `checkedIndices` are the boxes checked so far. */
function formSelect(
  translator: CollabTranslator,
  reqId: number,
  checkedIndices: number[],
  options: string[] = ["Alpha, one", "Beta", "Gamma", OTHER, NEXT],
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId,
      kind: "select",
      title: "Which calls?",
      options,
      selectionMarker: "checkbox",
      checkedIndices,
    },
  });
}

function reply(
  translator: CollabTranslator,
  answer: string,
): GuestFrame | null {
  return translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "ask", answers: [answer] },
  });
}

test("a form's preselected boxes reach the phone checked, and keeping them all sends only Next", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  const [frame] = formSelect(translator, 1, [0, 1, 2]);
  if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(frame.payload.questions[0]).toMatchObject({
    multi: true,
    checked: [0, 1, 2],
  });
  expect(reply(translator, "Alpha, one, Beta, Gamma")).toEqual({
    t: "ui-response",
    reqId: 1,
    value: NEXT,
  });
  expect(sent).toEqual([]);
});

test("a multi-select answer toggles only the boxes whose state it changes", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  formSelect(translator, 1, [0, 1]);
  // Alpha stays, Beta is unchecked, Gamma is checked.
  expect(reply(translator, "Alpha, one, Gamma")).toEqual({
    t: "ui-response",
    reqId: 1,
    value: "Beta",
  });
  expect(formSelect(translator, 2, [0])).toEqual([]);
  expect(formSelect(translator, 3, [0, 2])).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "Gamma" },
    { t: "ui-response", reqId: 3, value: NEXT },
  ]);
});

test("custom text on a form's multi-select goes through Other and its editor, then Next", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  formSelect(translator, 1, [0]);
  expect(reply(translator, "Alpha, one, and more")).toEqual({
    t: "ui-response",
    reqId: 1,
    value: OTHER,
  });
  expect(
    translator.host({
      t: "ui-request",
      request: { reqId: 2, kind: "editor", title: "Which calls?" },
    }),
  ).toEqual([]);
  // omp asks the select again with `Other` checked.
  expect(formSelect(translator, 3, [0, 3])).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "and more" },
    { t: "ui-response", reqId: 3, value: NEXT },
  ]);
});

test("a plan step the next request does not offer drops the plan and asks the phone", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  formSelect(translator, 1, []);
  expect(reply(translator, "Beta")).toEqual({
    t: "ui-response",
    reqId: 1,
    value: "Beta",
  });
  // omp moved on to another group, which offers no `Next` yet.
  const [frame] = formSelect(translator, 2, [], ["Delta", "Epsilon", OTHER]);
  expect(frame?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

/** A form field omp asks without its `Other` row: a `<select>`, or a radio
 *  group with its own "Other…" option (omp 19 `other: false`). */
function selectWithoutOther(
  translator: CollabTranslator,
  reqId: number,
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId,
      kind: "select",
      title: "Region",
      options: ["eu", "us", "Other\u2026"],
      initialIndex: 0,
      selectionMarker: "radio",
    },
  });
}

test("only a select offering Other takes a typed answer on the phone", () => {
  const translator = new CollabTranslator("s");
  const question = (frames: UplinkFrame[]) => {
    const [frame] = frames;
    if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
      throw new Error("expected an ask");
    return frame.payload.questions[0];
  };
  expect(question(selectWithoutOther(translator, 1))?.optionsOnly).toBe(true);
  expect(
    question(formSelect(translator, 2, [], ["A", NEXT]))?.optionsOnly,
  ).toBe(true);
  expect(question(askSelect(translator, 3))?.optionsOnly).toBeUndefined();
  expect(question(formSelect(translator, 4, []))?.optionsOnly).toBeUndefined();
  expect(question(editorRequest(translator, 5))?.optionsOnly).toBeUndefined();
});

test("typed text to a select without Other reaches no request: the phone is asked that question again", () => {
  const sent: GuestFrame[] = [];
  const emitted: UplinkFrame[] = [];
  const translator = new CollabTranslator(
    "s",
    (frame) => sent.push(frame),
    () => 0,
    () => false,
    (frame) => emitted.push(frame),
  );
  const [asked] = selectWithoutOther(translator, 1);
  if (asked === undefined) throw new Error("expected an interaction");
  expect(reply(translator, "somewhere else")).toBeNull();
  expect(emitted).toEqual([
    {
      t: "controlError",
      sessionId: "s",
      action: "interactionReply",
      code: "control-failed",
      message:
        "That question takes only its own options, not a typed answer. Pick one and send again.",
    },
    asked,
  ]);
  // No editor reply waits for omp's next text field: it reaches the phone.
  expect(editorRequest(translator, 2)[0]?.t).toBe("interaction");
  expect(sent).toEqual([]);
  // The question asked again still takes one of its labels.
  expect(reply(translator, "us")).toEqual({
    t: "ui-response",
    reqId: 1,
    value: "us",
  });
});

test("typed text left over on a multi-select without Other sends no toggle and asks the phone again", () => {
  const sent: GuestFrame[] = [];
  const emitted: UplinkFrame[] = [];
  const translator = new CollabTranslator(
    "s",
    (frame) => sent.push(frame),
    () => 0,
    () => false,
    (frame) => emitted.push(frame),
  );
  formSelect(translator, 1, [], ["Alpha, one", "Beta", NEXT]);
  expect(reply(translator, "Beta, and more")).toBeNull();
  expect(emitted.map((frame) => frame.t)).toEqual([
    "controlError",
    "interaction",
  ]);
  expect(sent).toEqual([]);
});

test("a form reply with typed text for a field omp asks without Other goes to no request and asks that field alone", () => {
  const emitted: UplinkFrame[] = [];
  const translator = new CollabTranslator(
    "s",
    () => {},
    () => 0,
    () => false,
    (frame) => emitted.push(frame),
  );
  startForm(translator);
  selectWithoutOther(translator, 1);
  expect(
    formReply(translator, [
      {
        kind: "choice",
        title: "Region",
        options: ["eu", "us", "Other\u2026"],
        multi: false,
        picks: [],
        text: "asia",
      },
      { kind: "text", title: "Name", value: "Bob" },
    ]),
  ).toBeNull();
  const asked = emitted.find((frame) => frame.t === "interaction");
  if (asked?.t !== "interaction" || asked.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(asked.id).toBe("ui-1");
  expect(asked.payload.form).toBeUndefined();
  // The text field's answer is not queued for omp's next editor.
  expect(editorRequest(translator, 2)[0]?.t).toBe("interaction");
});

const FORM_HTML = "<form><p>Context</p>…</form>";

/** omp 19 runs an `ask` whose arguments are one HTML form. The assistant
 *  message's end holds the call's arguments; the call's start may reach the
 *  guest only after the form's first field (seen on omp 19.0.1), so it is
 *  left out here. */
function startForm(translator: CollabTranslator, callId = "f1"): void {
  translator.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: callId,
              name: "ask",
              arguments: { i: "Asking", html: FORM_HTML },
            },
          ],
          timestamp: 5_000,
        },
      },
    }),
  );
}

function radioSelect(
  translator: CollabTranslator,
  reqId: number,
  title = "Pick one",
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId,
      kind: "select",
      title,
      options: ["A", "B", OTHER],
      initialIndex: 0,
      selectionMarker: "radio",
    },
  });
}

function editorRequest(
  translator: CollabTranslator,
  reqId: number,
  title = "Name",
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: { reqId, kind: "editor", title, prefill: "Ann" },
  });
}

function formReply(
  translator: CollabTranslator,
  fields: FormFieldAnswer[],
): GuestFrame | null {
  return translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "form", fields },
  });
}

const PICK_B: FormFieldAnswer = {
  kind: "choice",
  title: "Pick one",
  options: ["A", "B"],
  multi: false,
  picks: [1],
};

test("a field of an HTML form reaches the phone with the form", () => {
  const translator = new CollabTranslator("s");
  startForm(translator);
  const [frame] = radioSelect(translator, 1);
  if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(frame.payload.form).toEqual({ id: "f1", html: FORM_HTML });
  // A plain question carries none.
  const plain = new CollabTranslator("s");
  const [question] = radioSelect(plain, 1);
  if (question?.t !== "interaction" || question.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(question.payload.form).toBeUndefined();
});

test("a form reply answers every field as omp asks for it, without asking the phone again", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  radioSelect(translator, 1);
  expect(
    formReply(translator, [
      PICK_B,
      {
        kind: "choice",
        title: "Which calls?",
        options: ["Alpha, one", "Beta", "Gamma"],
        multi: true,
        picks: [0, 2],
        text: "more",
      },
      { kind: "text", title: "Name", value: "Bob" },
    ]),
  ).toEqual({ t: "ui-response", reqId: 1, value: "B" });
  // omp checks Alpha and Beta by default: Beta goes, Gamma comes, then the
  // custom text and Next.
  expect(formSelect(translator, 2, [0, 1])).toEqual([]);
  expect(formSelect(translator, 3, [0])).toEqual([]);
  expect(formSelect(translator, 4, [0, 2])).toEqual([]);
  expect(
    translator.host({
      t: "ui-request",
      request: { reqId: 5, kind: "editor", title: "Which calls?" },
    }),
  ).toEqual([]);
  expect(formSelect(translator, 6, [0, 2, 3])).toEqual([]);
  expect(editorRequest(translator, 7)).toEqual([]);
  expect(sent.map((frame) => frame.t === "ui-response" && frame.value)).toEqual(
    ["Beta", "Gamma", OTHER, "more", NEXT, "Bob"],
  );
});

test("a field omp asks differently from the phone's reading reaches the phone alone, and so does the rest", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  radioSelect(translator, 1);
  formReply(translator, [
    PICK_B,
    { kind: "text", title: "Name", value: "Bob" },
    { kind: "text", title: "Notes", value: "none" },
  ]);
  // omp asks a title the phone did not compute.
  const [frame] = editorRequest(translator, 2, "Full name");
  if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(frame.payload.form).toBeUndefined();
  expect(sent).toEqual([]);
  // The next field is asked on the phone too, still without the form.
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-2",
    response: { kind: "ask", answers: ["Bob"] },
  });
  const [notes] = editorRequest(translator, 3, "Notes");
  if (notes?.t !== "interaction" || notes.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(notes.payload.form).toBeUndefined();
});

test("a form reply whose first field is not the one omp asks answers that question alone", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  radioSelect(translator, 1, "Choose");
  expect(
    formReply(translator, [
      PICK_B,
      { kind: "text", title: "Name", value: "Bob" },
    ]),
  ).toEqual({ t: "ui-response", reqId: 1, value: "B" });
  const [frame] = editorRequest(translator, 2);
  expect(frame?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

test("the form's end drops the answers still queued for it", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  radioSelect(translator, 1);
  formReply(translator, [PICK_B, { kind: "text", title: "Name", value: "x" }]);
  translator.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "f1",
        toolName: "ask",
        result: { content: [] },
      },
    }),
  );
  // A later question named like the dropped field reaches the phone.
  expect(editorRequest(translator, 2)[0]?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

/** omp 19.4's select for one `<booldeck>` card of a form: its two sides,
 *  then Skip, with no selection marker. */
function cardSelect(
  translator: CollabTranslator,
  reqId: number,
  title: string,
  sides: [string, string] = ["Fix", "Ignore"],
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId,
      kind: "select",
      title,
      options: [...sides, "Skip"],
      helpText: "↑↓ navigate  enter select  esc cancel",
    },
  });
}

function card(
  title: string,
  verdict: boolean | undefined,
  sides: [string, string] = ["Fix", "Ignore"],
): FormFieldAnswer {
  const [yes, no] = sides;
  return verdict === undefined
    ? { kind: "card", title, yes, no }
    : { kind: "card", title, yes, no, verdict };
}

test("a form reply answers each yes/no card after the fields with its side, or Skip", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  editorRequest(translator, 1);
  expect(
    formReply(translator, [
      { kind: "text", title: "Name", value: "Bob" },
      card("N+1 queries in /orders", true),
      card("Badge count lags", false, ["Fix", "Keep"]),
      card("New logo", undefined),
    ]),
  ).toEqual({ t: "ui-response", reqId: 1, value: "Bob" });
  expect(cardSelect(translator, 2, "N+1 queries in /orders")).toEqual([]);
  expect(
    cardSelect(translator, 3, "Badge count lags", ["Fix", "Keep"]),
  ).toEqual([]);
  expect(cardSelect(translator, 4, "New logo")).toEqual([]);
  expect(sent.map((frame) => frame.t === "ui-response" && frame.value)).toEqual(
    ["Fix", "Keep", "Skip"],
  );
});

test("a form of cards alone opens on its first card and answers the rest from the phone's reply", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  const [frame] = cardSelect(translator, 1, "N+1 queries in /orders");
  if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(frame.payload.form).toEqual({ id: "f1", html: FORM_HTML });
  expect(frame.payload.questions).toEqual([
    {
      question: "N+1 queries in /orders",
      options: [{ label: "Fix" }, { label: "Ignore" }, { label: "Skip" }],
      optionsOnly: true,
    },
  ]);
  expect(
    formReply(translator, [
      card("N+1 queries in /orders", false),
      card("Skip (2)?", true, ["Skip (2)", "No"]),
    ]),
  ).toEqual({ t: "ui-response", reqId: 1, value: "Ignore" });
  expect(cardSelect(translator, 2, "Skip (2)?", ["Skip (2)", "No"])).toEqual(
    [],
  );
  expect(sent).toEqual([{ t: "ui-response", reqId: 2, value: "Skip (2)" }]);
});

test("a card omp asks with other labels, or as a field, reaches the phone alone", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(translator);
  cardSelect(translator, 1, "First");
  formReply(translator, [card("First", true), card("Second", true)]);
  // omp labels the card Yes/No, not the phone's Fix/Ignore.
  const [frame] = cardSelect(translator, 2, "Second", ["Yes", "No"]);
  if (frame?.t !== "interaction" || frame.payload.kind !== "ask")
    throw new Error("expected an ask");
  expect(frame.payload.form).toBeUndefined();
  expect(sent).toEqual([]);
  // A radio field offering the same labels is no card.
  const field = new CollabTranslator("s", (frame) => sent.push(frame));
  startForm(field);
  cardSelect(field, 1, "First");
  formReply(field, [card("First", true), card("Second", true)]);
  const [radio] = field.host({
    t: "ui-request",
    request: {
      reqId: 2,
      kind: "select",
      title: "Second",
      options: ["Fix", "Ignore", "Skip"],
      selectionMarker: "radio",
    },
  });
  expect(radio?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

/** The guest rejoins with the phone's answer held: omp greets it, sends its
 *  snapshot and re-sends the open request before it reads the held reply. */
function rejoin(translator: CollabTranslator): void {
  translator.host(welcome(false));
  translator.host({ t: "snapshot-chunk", final: true, entries: [] });
}

test("a free-text answer held over a rejoin keeps its editor step for omp's follow-up", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-1",
      response: { kind: "ask", answers: ["Neither, do both"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 1, value: OTHER });
  rejoin(translator);
  // The re-sent request was answered already: the phone is not asked again.
  expect(askSelect(translator, 1)).toEqual([]);
  expect(translator.host({ t: "ui-request-end", reqId: 1 })).toHaveLength(1);
  expect(
    translator.host({
      t: "ui-request",
      request: { reqId: 2, kind: "editor", title: "Custom answer" },
    }),
  ).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "Neither, do both" },
  ]);
  expect(translator.settleRejoin()).toEqual([]);
});

test("a multi-select answer held over a rejoin still toggles every label", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1, true);
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "ask", answers: ["Portfolio, risk, Portfolio"] },
  });
  rejoin(translator);
  expect(askSelect(translator, 1, true)).toEqual([]);
  translator.host({ t: "ui-request-end", reqId: 1 });
  expect(askSelect(translator, 2, true)).toEqual([]);
  expect(askSelect(translator, 3, true)).toEqual([]);
  expect(sent).toEqual([
    { t: "ui-response", reqId: 2, value: "Portfolio" },
    { t: "ui-response", reqId: 3, value: NEXT },
  ]);
  // The next question reaches the phone as usual.
  expect(askSelect(translator, 4)[0]?.t).toBe("interaction");
});

test("an answer that never reached omp lets its re-sent request reach the phone again", () => {
  const translator = new CollabTranslator("s");
  askSelect(translator, 1);
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "ask", answers: ["Portfolio"] },
  });
  // The held reply expired before the guest rejoined.
  translator.answerLost(1);
  rejoin(translator);
  expect(askSelect(translator, 1)[0]?.t).toBe("interaction");
});

test("each reply omp has not ended waits to be sent again on a rejoin, the plan's follow-ups too, and leaves once omp ends its request or no longer asks it", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  const editor = (reqId: number) =>
    translator.host({
      t: "ui-request",
      request: { reqId, kind: "editor", title: "Custom answer" },
    });
  askSelect(translator, 1);
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "ask", answers: ["Neither, do both"] },
  });
  expect(translator.unsettledReplies()).toEqual([
    { t: "ui-response", reqId: 1, value: OTHER },
  ]);
  translator.host({ t: "ui-request-end", reqId: 1 });
  expect(editor(2)).toEqual([]);
  const text: GuestFrame = {
    t: "ui-response",
    reqId: 2,
    value: "Neither, do both",
  };
  expect(sent).toEqual([text]);
  expect(translator.unsettledReplies()).toEqual([text]);
  // The host shed the guest before it took the text: it asks again on the
  // rejoin, and the phone, which never saw the editor, is not asked.
  rejoin(translator);
  expect(editor(2)).toEqual([]);
  expect(translator.settleRejoin()).toEqual([]);
  expect(sent).toEqual([text]);
  expect(translator.unsettledReplies()).toEqual([text]);
  expect(translator.host({ t: "ui-request-end", reqId: 2 })).toEqual([]);
  expect(translator.unsettledReplies()).toEqual([]);
  // Answered, then taken while the guest was away: omp does not ask it again.
  askSelect(translator, 3);
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-3",
    response: { kind: "ask", answers: ["Portfolio"] },
  });
  rejoin(translator);
  expect(translator.settleRejoin()).toEqual([
    { t: "interactionEnd", sessionId: "s", id: "ui-3", reason: "resolved" },
  ]);
  expect(translator.unsettledReplies()).toEqual([]);
});

test("a follow-up of an unexpected kind drops the plan and surfaces to the phone", () => {
  const sent: GuestFrame[] = [];
  const translator = new CollabTranslator("s", (frame) => sent.push(frame));
  askSelect(translator, 1);
  translator.downlink({
    t: "interactionReply",
    sessionId: "s",
    id: "ui-1",
    response: { kind: "ask", answers: ["free text"] },
  });
  expect(askSelect(translator, 2)[0]?.t).toBe("interaction");
  expect(sent).toEqual([]);
});

test("an editor ui-request becomes a free-text ask, and ui-request-end resolves it", () => {
  const translator = new CollabTranslator("s");
  const [interaction] = translator.host({
    t: "ui-request",
    request: { reqId: 4, kind: "editor", title: "Edit message", prefill: "hi" },
  });
  if (
    !interaction ||
    interaction.t !== "interaction" ||
    interaction.payload.kind !== "ask"
  )
    throw new Error("expected ask interaction");
  expect(interaction.payload.questions[0]?.question).toBe("Edit message");
  expect(interaction.payload.questions[0]?.options).toBeUndefined();

  const [end] = translator.host({ t: "ui-request-end", reqId: 4 });
  expect(end).toEqual({
    t: "interactionEnd",
    sessionId: "s",
    id: "ui-4",
    reason: "resolved",
  });
});

test("emits a single idle attention when the turn completes", () => {
  const out = replayTrace();
  const attentions = out.filter((f): f is Attention => f.t === "attention");
  expect(attentions).toHaveLength(1);
  expect(attentions[0]?.reason).toBe("idle");
  // it lands after the assistant reply, not before the work starts
  const idleAt = out.findIndex((f) => f.t === "attention");
  const replyAt = out.findIndex((f) => f.t === "msg" && f.role === "assistant");
  expect(idleAt).toBeGreaterThan(replyAt);
});

test("a welcome that starts idle does not raise attention", () => {
  const translator = new CollabTranslator("s");
  const frames = translator.host({
    t: "welcome",
    proto: 3,
    header: { title: "t" },
    state: { isStreaming: false, cwd: "/x" },
    entryCount: 0,
  });
  expect(frames.some((f) => f.t === "attention")).toBe(false);
});

test("a live tool call carries its intent as a title through to the end frame", () => {
  const translator = new CollabTranslator("s");
  const start = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "ls -la" },
        intent: "List files",
      },
    }),
  );
  expect(start[0]).toMatchObject({
    name: "bash",
    title: "List files",
    status: "running",
  });
  const end = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a\nb" }] },
      },
    }),
  );
  // The body keeps the command and shows the output's lines under it.
  expect(end[0]).toMatchObject({
    name: "bash",
    title: "List files",
    status: "done",
    preview: "ls -la\n\na\nb",
  });
});

test("progress an async task reports after its call ended does not reopen the card", () => {
  // omp's async `task` keeps calling the tool's onUpdate from the background
  // job, so tool_execution_update events arrive after tool_execution_end.
  const translator = new CollabTranslator("s");
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    tools(
      translator.host({
        t: "event",
        event: { type, toolCallId: "t1", toolName: "task", ...extra },
      }),
    );
  event("tool_execution_start", { args: {}, intent: "Launch lab" });
  event("tool_execution_end", {
    result: { content: [{ type: "text", text: "Spawned agent" }] },
  });
  const late = event("tool_execution_update", {
    partialResult: { content: [{ type: "text", text: "Running..." }] },
  });
  expect(late).toEqual([]);
});

/** A backgrounded job's frame: its output and `details.async` state. */
const jobFrame = (text: string, state: string) => ({
  content: [{ type: "text", text }],
  details: { async: { state, jobId: "bg-1", type: "bash" } },
});

test("a backgrounded call's job output streams into its finished card and settles with the job's state", () => {
  for (const [state, status] of [
    ["completed", "done"],
    ["failed", "error"],
    ["cancelled", "cancelled"],
  ] as const) {
    const { event } = toolFeed();
    event("tool_execution_start", "b", {
      toolName: "bash",
      args: { command: "bun test" },
      intent: "Run tests",
    });
    // The call returns at once; its job keeps running.
    expect(
      event("tool_execution_end", "b", {
        toolName: "bash",
        result: jobFrame("Started background job bg-1", "running"),
      }),
    ).toMatchObject([{ phase: "end", status: "running" }]);
    // The card stays finished while the job's output fills it.
    expect(
      event("tool_execution_update", "b", {
        toolName: "bash",
        partialResult: jobFrame("12 pass", "running"),
      }),
    ).toEqual([
      {
        t: "tool",
        sessionId: "s",
        phase: "end",
        callId: "b",
        name: "bash",
        status: "running",
        preview: "bun test\n\n12 pass",
        title: "Run tests",
      },
    ]);
    expect(event("agent_end", "")).toEqual([]);
    expect(
      event("tool_execution_update", "b", {
        toolName: "bash",
        partialResult: jobFrame("40 pass\n0 fail", state),
      }),
    ).toMatchObject([
      {
        phase: "end",
        callId: "b",
        status,
        preview: "bun test\n\n40 pass\n0 fail",
      },
    ]);
    // Settled once: a later frame changes nothing.
    expect(
      event("tool_execution_update", "b", {
        toolName: "bash",
        partialResult: jobFrame("again", "running"),
      }),
    ).toEqual([]);
  }
});

test("a job still reporting when the session ends shows as interrupted", () => {
  const translator = new CollabTranslator("s");
  const event = (type: string, extra: Record<string, unknown>) =>
    translator.host({
      t: "event",
      event: { type, toolCallId: "b", toolName: "bash", ...extra },
    });
  event("tool_execution_start", { args: { command: "sleep 99" } });
  event("tool_execution_end", { result: jobFrame("Started", "running") });
  event("tool_execution_update", {
    partialResult: jobFrame("tick", "running"),
  });
  expect(translator.host({ t: "bye", reason: "ended" })).toEqual([
    {
      t: "tool",
      sessionId: "s",
      phase: "end",
      callId: "b",
      name: "bash",
      status: "interrupted",
      preview: "sleep 99\n\ntick",
      title: "sleep 99",
    },
    { t: "bye", sessionId: "s" },
  ]);
});

test("a tool title falls back to a key argument when there is no intent", () => {
  const translator = new CollabTranslator("s");
  const start = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "c2",
        toolName: "read",
        args: { path: "src/main.ts" },
      },
    }),
  );
  expect(start[0]?.title).toBe("src/main.ts");
});

test("a historical snapshot reconstructs a tool card with name and title", () => {
  const translator = new CollabTranslator("s");
  const frames = tools(
    translator.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        {
          type: "message",
          id: "m1",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "" },
              {
                type: "toolCall",
                id: "c3",
                name: "read",
                arguments: { path: "a.ts" },
                intent: "Read a",
              },
            ],
          },
        },
        {
          type: "message",
          id: "r1",
          message: {
            role: "toolResult",
            toolCallId: "c3",
            toolName: "read",
            content: [{ type: "text", text: "contents" }],
          },
        },
      ],
    }),
  );
  expect(frames.find((f) => f.phase === "start")).toMatchObject({
    callId: "c3",
    name: "read",
    title: "Read a",
  });
  // The end frame (from the result) keeps the title so the backfilled card,
  // which coalesces to the latest frame per call, is never barren.
  expect(frames.find((f) => f.phase === "end")).toMatchObject({
    callId: "c3",
    name: "read",
    title: "Read a",
    status: "done",
    preview: "a.ts\n\ncontents",
  });
});

test("a snapshot orders a message's rows as they came live: thinking, text, calls", () => {
  const message = {
    role: "assistant",
    timestamp: 5,
    stopReason: "toolUse",
    content: [
      { type: "thinking", thinking: "Which file?" },
      { type: "text", text: "Reading it" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
    ],
  };
  const keys = (frames: UplinkFrame[]): string[] => [
    ...new Set(
      frames.flatMap((f) =>
        f.t === "msg" || f.t === "tool" ? [transcriptRowKey(f)] : [],
      ),
    ),
  ];
  const live = new CollabTranslator("s");
  const streamed = [
    ...live.host({ t: "event", event: { type: "message_update", message } }),
    ...live.host({ t: "event", event: { type: "message_end", message } }),
    ...live.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "read",
        args: { path: "a" },
      },
    }),
  ];
  const stored = new CollabTranslator("s").host({
    t: "snapshot-chunk",
    final: true,
    entries: [{ type: "message", id: "m1", message }],
  });
  expect(keys(streamed)).toHaveLength(3);
  expect(keys(stored)).toEqual(keys(streamed));
});

test("a snapshot's tool cards carry the time of the message each comes from; a live card carries none", () => {
  const translator = new CollabTranslator("s");
  const snapshot = tools(
    translator.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        {
          type: "message",
          id: "m1",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "read", arguments: {} },
              { type: "toolCall", id: "c2", name: "bash", arguments: {} },
            ],
            timestamp: 1_000,
          },
        },
        {
          type: "message",
          id: "r1",
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "read",
            content: [],
            timestamp: 2_000,
          },
        },
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "q1", name: "ask", arguments: {} },
            ],
            timestamp: 3_000,
          },
        },
        {
          type: "message",
          id: "r2",
          message: {
            role: "toolResult",
            toolCallId: "q1",
            toolName: "ask",
            content: [],
            timestamp: 4_000,
          },
        },
      ],
    }),
  );
  // c2 never got its result: the snapshot's end leaves it interrupted, and
  // the host-agent dates that end by the card it already holds.
  expect(snapshot.map((f) => [f.callId, f.phase, f.at])).toEqual([
    ["c1", "start", 1_000],
    ["c2", "start", 1_000],
    ["c1", "end", 2_000],
    ["q1", "end", 4_000],
    ["c2", "end", undefined],
  ]);
  const live = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "c9",
        toolName: "read",
        args: {},
      },
    }),
  );
  expect(live.map((f) => f.at)).toEqual([undefined]);
});

test("a live xd:// device call is labelled by the device, not the outer write", () => {
  const translator = new CollabTranslator("s");
  const start = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "x1",
        toolName: "write",
        args: {
          path: "xd://ast_edit",
          content: JSON.stringify({ paths: ["src/main.ts"] }),
        },
      },
    }),
  );
  // The card names the device and summarizes the decoded args, not `{path,content}`.
  expect(start[0]).toMatchObject({ name: "ast_edit", status: "running" });
  expect(start[0]?.title).toContain("src/main.ts");
  expect(start[0]?.title).not.toContain("xd://");
  const end = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "x1",
        toolName: "write",
        result: { content: [{ type: "text", text: "done" }] },
      },
    }),
  );
  // The argless end event keeps the device label across phases.
  expect(end.find((f) => f.phase === "end")).toMatchObject({
    callId: "x1",
    name: "ast_edit",
    status: "done",
  });
});

test("a historical xd:// device call reconstructs under the device name", () => {
  const translator = new CollabTranslator("s");
  const frames = tools(
    translator.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        {
          type: "message",
          id: "m2",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "x2",
                name: "write",
                arguments: {
                  path: "xd://lsp",
                  content: JSON.stringify({ query: "findRefs" }),
                },
              },
            ],
          },
        },
        {
          type: "message",
          id: "r2",
          message: {
            role: "toolResult",
            toolCallId: "x2",
            toolName: "write",
            content: [{ type: "text", text: "3 refs" }],
          },
        },
      ],
    }),
  );
  expect(frames.find((f) => f.phase === "start")).toMatchObject({
    callId: "x2",
    name: "lsp",
    title: "findRefs",
  });
  // The toolResult end frame carries the outer `write` name; it must stay `lsp`.
  expect(frames.find((f) => f.phase === "end")).toMatchObject({
    callId: "x2",
    name: "lsp",
    status: "done",
    preview: "findRefs\n\n3 refs",
  });
});

test("a snapshot shows stored out:// replies as prose, under the rows the bridge backfill uses", () => {
  const frames = new CollabTranslator("s").host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      {
        type: "message",
        id: "m1",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "o1",
              name: "write",
              arguments: { path: "out://", content: "Status: green." },
            },
            {
              type: "toolCall",
              id: "b1",
              name: "bash",
              arguments: { command: "echo hi > out://" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        message: {
          role: "toolResult",
          toolCallId: "o1",
          toolName: "write",
          content: [{ type: "text", text: "Shown to the user." }],
        },
      },
      {
        type: "message",
        id: "r2",
        message: {
          role: "toolResult",
          toolCallId: "b1",
          toolName: "bash",
          content: [{ type: "text", text: "" }],
          details: { replies: ["hi\n"] },
        },
      },
    ],
  });
  expect(
    frames.map((f) =>
      f.t === "msg" ? f.msgId : `${f.t}:${f.t === "tool" ? f.callId : ""}`,
    ),
  ).toEqual(["o1:reply:0", "tool:b1", "tool:b1", "b1:reply:0"]);
  expect(msgs(frames).map((f) => [f.role, f.text])).toEqual([
    ["assistant", "Status: green."],
    ["assistant", "hi\n"],
  ]);
  // No card ever names the reply write.
  expect(tools(frames).some((f) => f.callId === "o1")).toBe(false);
});

test("a tool result with an inline image emits media anchored to the tool call", () => {
  const translator = new CollabTranslator("sess-1");
  const png = Buffer.from([1, 2, 3, 4, 5]).toString("base64");
  const raw = {
    t: "event",
    event: {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: {
        content: [
          { type: "text", text: "read image file" },
          { type: "image", data: png, mimeType: "image/webp" },
        ],
      },
    },
  };
  const parsed = CollabHostFrameSchema.safeParse(raw);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const out = translator.host(parsed.data);
  expect(out.find((f) => f.t === "mediaInit")).toMatchObject({
    t: "mediaInit",
    sessionId: "sess-1",
    anchor: { kind: "tool", callId: "call-1" },
    mimeType: "image/webp",
  });
  const joined = out
    .filter((f) => f.t === "mediaChunk")
    .map((f) => (f.t === "mediaChunk" ? f.data : ""))
    .join("");
  expect(joined).toBe(png);
  expect(out.some((f) => f.t === "tool" && f.callId === "call-1")).toBe(true);
});

test("a read image carries its source filename into the media frame", () => {
  const translator = new CollabTranslator("sess-1");
  const png = Buffer.from([1, 2, 3]).toString("base64");
  const start = CollabHostFrameSchema.parse({
    t: "event",
    event: {
      type: "tool_execution_start",
      toolCallId: "c9",
      toolName: "read",
      args: { path: "docs/x/desktop.png:img" },
    },
  });
  const end = CollabHostFrameSchema.parse({
    t: "event",
    event: {
      type: "tool_execution_end",
      toolCallId: "c9",
      toolName: "read",
      result: {
        content: [{ type: "image", data: png, mimeType: "image/webp" }],
      },
    },
  });
  translator.host(start);
  const out = translator.host(end);
  expect(out.find((f) => f.t === "mediaInit")).toMatchObject({
    t: "mediaInit",
    name: "desktop.png",
    anchor: { kind: "tool", callId: "c9" },
  });
});

test("a reply's image file is sent with its end, once, named by the text's own reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-media-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  writeFileSync(join(dir, "shot.png"), png);
  const translator = new CollabTranslator("sess-1");
  const host = (raw: unknown) =>
    translator.host(CollabHostFrameSchema.parse(raw));
  host({ t: "state", state: { isStreaming: false, cwd: dir } });
  const reply = (type: string) =>
    host({
      t: "event",
      event: {
        type,
        message: {
          role: "assistant",
          timestamp: 1000,
          content: [
            {
              type: "text",
              text: 'Look:\n\n<img src="shot.png" alt="Shot">\n\n![gone](missing.png)',
            },
          ],
        },
      },
    });
  expect(
    [...reply("message_start"), ...reply("message_update")].filter(
      (f) => f.t === "mediaInit",
    ),
  ).toEqual([]);
  const out = reply("message_end");
  const row = out.find((f) => f.t === "msg" && f.phase === "end");
  const inits = out.filter((f) => f.t === "mediaInit");
  expect(inits).toHaveLength(1);
  expect(inits[0]).toMatchObject({
    src: "shot.png",
    name: "shot.png",
    mimeType: "image/png",
    anchor: { kind: "message", msgId: row?.t === "msg" ? row.msgId : "" },
  });
  expect(out.find((f) => f.t === "mediaChunk")).toMatchObject({
    data: png.toString("base64"),
  });
});

test("a read image is sent from the original file with its true filetype", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-media-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
  ]);
  writeFileSync(join(dir, "shot.png"), png);
  const translator = new CollabTranslator("sess-1");
  translator.host(
    CollabHostFrameSchema.parse({
      t: "state",
      state: { isStreaming: false, cwd: dir },
    }),
  );
  translator.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "read",
        args: { path: "shot.png:img" },
      },
    }),
  );
  const out = translator.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "read",
        // omp's inline copy is webp; the phone must get the original png instead.
        result: {
          content: [
            { type: "image", data: "d2VicA==", mimeType: "image/webp" },
          ],
        },
      },
    }),
  );
  expect(out.find((f) => f.t === "mediaInit")).toMatchObject({
    t: "mediaInit",
    name: "shot.png",
    mimeType: "image/png",
  });
  const joined = out
    .filter((f) => f.t === "mediaChunk")
    .map((f) => (f.t === "mediaChunk" ? f.data : ""))
    .join("");
  expect(Buffer.from(joined, "base64")).toEqual(png);
});

/** A user message entry carrying a photo, as the host appends it. */
const photoEntry = (data: string) => ({
  type: "message",
  id: "u7",
  timestamp: "2026-09-27T10:00:00.000Z",
  message: {
    role: "user",
    content: [
      { type: "text", text: "what is this?" },
      { type: "image", data, mimeType: "image/jpeg" },
    ],
    timestamp: 1_790_000_000_000,
  },
});
const photoPrompt = (data: string) =>
  CollabHostFrameSchema.parse({ t: "entry", entry: photoEntry(data) });

test("a photo sent with a prompt goes to the phone anchored to the prompt's row, after it", () => {
  const translator = new CollabTranslator("sess-1");
  const photo = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]).toString("base64");
  const out = translator.host(photoPrompt(photo));
  expect(out.map((f) => f.t)).toEqual(["msg", "mediaInit", "mediaChunk"]);
  expect(out[0]).toMatchObject({ msgId: "u7", role: "user" });
  expect(out[1]).toMatchObject({
    sessionId: "sess-1",
    mediaId: "u7:0",
    anchor: { kind: "message", msgId: "u7" },
    mimeType: "image/jpeg",
    size: 6,
  });
  expect(out[2]).toMatchObject({ mediaId: "u7:0", index: 0, data: photo });

  // A snapshot comes again with every reconnect: it never re-sends a photo.
  const again = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [photoEntry(photo)],
  });
  expect(again.map((f) => f.t)).toEqual(["msg"]);
});

test("an image Collab clipped on its way is shown as unavailable, never sent as broken chunks", () => {
  // Past its replication cap Collab cuts a long string and marks the cut.
  const clipped = `${"A".repeat(65_000)}\n…[1400000 chars elided for collab session]`;
  const prompt = new CollabTranslator("s").host(photoPrompt(clipped));
  expect(prompt.map((f) => f.t)).toEqual(["msg", "mediaInit", "mediaError"]);
  expect(prompt[2]).toMatchObject({ mediaId: "u7:0", code: "internal" });

  const screenshot = new CollabTranslator("s").host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "c5",
        toolName: "browser",
        result: {
          content: [{ type: "image", data: clipped, mimeType: "image/png" }],
        },
      },
    }),
  );
  expect(screenshot.map((f) => f.t)).toEqual([
    "tool",
    "mediaInit",
    "mediaError",
  ]);
});

/** omp's ask result for two questions, as its `details` carry them. */
const askResult = {
  content: [{ type: "text", text: "User answers:\ntrack: Portfolio" }],
  details: {
    results: [
      {
        id: "track",
        question: "Which track?",
        options: ["Portfolio", "Risk"],
        multi: false,
        selectedOptions: ["Portfolio"],
      },
      {
        id: "extras",
        question: "Anything else?",
        options: ["Docs"],
        multi: true,
        selectedOptions: [],
        customInput: "ship it Friday",
      },
    ],
  },
};
const askCard: UplinkFrame = {
  t: "tool",
  sessionId: "s",
  phase: "end",
  callId: "q1",
  name: "ask",
  status: "done",
  title: "2 questions",
  preview:
    "Which track?\n\u2192 Portfolio\n\nAnything else?\n\u2192 ship it Friday",
};

test("an answered question leaves one card with the question and the answer, live and in a snapshot", () => {
  const live = new CollabTranslator("s");
  const started = live.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: "q1",
        toolName: "ask",
        args: { questions: [{ question: "Which track?" }] },
      },
    }),
  );
  // Open, the interaction is the only thing the phone shows.
  expect(started).toEqual([]);
  const ended = live.host(
    CollabHostFrameSchema.parse({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "q1",
        toolName: "ask",
        result: askResult,
      },
    }),
  );
  expect(ended).toEqual([askCard]);

  // A snapshot (a reconnect) sends the same card under the same call id.
  const snapshot = new CollabTranslator("s").host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      {
        type: "message",
        id: "m9",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "q1",
              name: "ask",
              arguments: { questions: [{ question: "Which track?" }] },
            },
          ],
        },
      },
      {
        type: "message",
        id: "r9",
        message: {
          role: "toolResult",
          toolCallId: "q1",
          toolName: "ask",
          ...askResult,
        },
      },
    ],
  });
  expect(snapshot).toEqual([askCard]);
});

test("a question still open in a snapshot adds no card", () => {
  const frames = new CollabTranslator("s").host({
    t: "snapshot-chunk",
    final: false,
    entries: [
      {
        type: "message",
        id: "m9",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "q1",
              name: "ask",
              arguments: { questions: [{ question: "Which track?" }] },
            },
          ],
        },
      },
    ],
  });
  expect(tools(frames)).toEqual([]);
});

/** omp's approval dialog as it reaches a collab guest; omp before 18.18.9
 *  sends it without the `approval` flag. */
function approvalSelect(
  translator: CollabTranslator,
  options: string[] = ["Approve Once", "Approve bash for this session", "Deny"],
  flagged = true,
): UplinkFrame[] {
  return translator.host({
    t: "ui-request",
    request: {
      reqId: 4,
      kind: "select",
      title: "Allow tool: bash\nReason: runs a command\nbun test",
      options,
      ...(flagged ? { approval: true } : {}),
    },
  });
}

test("omp's mirror of its plan review never reaches the phone, which the bridge asks instead", () => {
  const translator = new CollabTranslator("s");
  const sent: unknown[] = [];
  const watched = new CollabTranslator("s", (frame) => sent.push(frame));
  for (const t of [translator, watched])
    expect(
      t.host({
        t: "ui-request",
        request: {
          reqId: 9,
          kind: "select",
          title: "Review plan: Ship it\n\n# Plan\n\n1. Build",
          options: [
            { label: "Approve and execute", description: "fresh context" },
            { label: "Refine plan" },
          ],
          approval: true,
        },
      }),
    ).toEqual([]);
  // Nothing answers it, and its end withdraws nothing on the phone.
  expect(sent).toEqual([]);
  expect(translator.host({ t: "ui-request-end", reqId: 9 })).toEqual([]);
  // A tool approval in the same room still reaches the phone.
  expect(approvalSelect(translator)[0]).toMatchObject({
    payload: { kind: "approval", tool: "bash" },
  });
});

test("an older omp's tool approval, sent without the approval flag, is still an approval", () => {
  const translator = new CollabTranslator("s");
  const [interaction] = approvalSelect(translator, undefined, false);
  expect(interaction).toMatchObject({
    payload: {
      kind: "approval",
      tool: "bash",
      choices: ["Approve Once", "Approve bash for this session", "Deny"],
    },
  });
});

test("a flagged settings change is an approval with omp's labels, and a bare allow picks the preselected Allow once", () => {
  const title =
    "\u2699\ufe0f Your agent wants to change `compaction.enabled` for this session.\ntrue \u2192 false";
  const labels = ["Always for this session", "Allow once", "Deny"];
  const translator = new CollabTranslator("s");
  const [interaction] = translator.host({
    t: "ui-request",
    request: {
      reqId: 6,
      kind: "select",
      title,
      options: labels,
      initialIndex: 1,
      approval: true,
    },
  });
  expect(interaction).toEqual({
    t: "interaction",
    sessionId: "s",
    id: "ui-6",
    payload: {
      kind: "approval",
      tool: "\u2699\ufe0f Your agent wants to change `compaction.enabled` for this session.",
      reason: "true \u2192 false",
      choices: labels,
      decisions: ["allow", "allow", "deny"],
      terminal: true,
    },
  });
  const reply = (decision: "allow" | "deny", choice?: string) =>
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-6",
      response: { kind: "approval", decision, choice },
    });
  expect(reply("allow", "Always for this session")).toEqual({
    t: "ui-response",
    reqId: 6,
    value: "Always for this session",
  });
  expect(reply("allow")).toEqual({
    t: "ui-response",
    reqId: 6,
    value: "Allow once",
  });
  expect(reply("deny", "Deny")).toEqual({
    t: "ui-response",
    reqId: 6,
    value: "Deny",
  });
});

test("a flagged permission without Deny, the auto-QA consent, stays a question answered by its exact labels", () => {
  const translator = new CollabTranslator("s");
  const title =
    "\ud83d\udc1b Your agent found a bug. A real one. In a tool.\nHand the specimen to the devs?";
  const [interaction] = translator.host({
    t: "ui-request",
    request: {
      reqId: 7,
      kind: "select",
      title,
      options: ["Yes", "No"],
      approval: true,
    },
  });
  expect(interaction).toMatchObject({
    payload: {
      kind: "ask",
      questions: [
        { question: title, options: [{ label: "Yes" }, { label: "No" }] },
      ],
    },
  });
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-7",
      response: { kind: "ask", answers: ["Yes"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 7, value: "Yes" });
});

test("a form's select field stays a question, even titled like a tool approval and offering Approve and Deny", () => {
  const translator = new CollabTranslator("s");
  // omp 18.18.3+ forms: a radio group without an Other row.
  const [interaction] = translator.host({
    t: "ui-request",
    request: {
      reqId: 8,
      kind: "select",
      title: "Allow tool: deploy",
      options: ["Approve", "Deny"],
      initialIndex: 0,
      selectionMarker: "radio",
      helpText: "\u2191\u2193 navigate  enter select",
    },
  });
  expect(interaction).toMatchObject({ payload: { kind: "ask" } });
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-8",
      response: { kind: "ask", answers: ["Approve"] },
    }),
  ).toEqual({ t: "ui-response", reqId: 8, value: "Approve" });
});

test("omp's approval dialog reaches the phone with omp's own choices, and Approve and Deny still answer it", () => {
  const translator = new CollabTranslator("s");
  const [interaction] = approvalSelect(translator);
  expect(interaction).toEqual({
    t: "interaction",
    sessionId: "s",
    id: "ui-4",
    payload: {
      kind: "approval",
      tool: "bash",
      reason: "Reason: runs a command\nbun test",
      choices: ["Approve Once", "Approve bash for this session", "Deny"],
      decisions: ["allow", "allow", "deny"],
      terminal: true,
    },
  });
  // A reply without `choice` (an older phone) answers by its decision.
  const reply = (decision: "allow" | "deny") =>
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-4",
      response: { kind: "approval", decision },
    });
  expect(reply("allow")).toEqual({
    t: "ui-response",
    reqId: 4,
    value: "Approve Once",
  });
  expect(reply("deny")).toEqual({ t: "ui-response", reqId: 4, value: "Deny" });
});

test("an approval whose plain choice is labelled Approve is answered with that label", () => {
  const translator = new CollabTranslator("s");
  approvalSelect(translator, ["Approve", "Deny"]);
  expect(
    translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-4",
      response: { kind: "approval", decision: "allow" },
    }),
  ).toEqual({ t: "ui-response", reqId: 4, value: "Approve" });
});

/** omp 18.16 `approvalChoiceLabels` for an `always-ask-cached` edit with a
 *  directory and a file grant, plus its session choice. */
const GRANT_LABELS = [
  "Approve Directory: src",
  "Approve File",
  "Always Approve Directory: src",
  "Always Approve File",
  "Approve Once",
  "Approve edit for this session",
  "Deny",
];

test("each of omp's approval choices picked on the phone reaches omp as that exact label", () => {
  for (const label of GRANT_LABELS) {
    const translator = new CollabTranslator("s");
    const [interaction] = approvalSelect(translator, GRANT_LABELS);
    expect(interaction).toMatchObject({
      payload: {
        kind: "approval",
        choices: GRANT_LABELS,
        decisions: [...GRANT_LABELS.slice(0, -1).map(() => "allow"), "deny"],
      },
    });
    const decision = label === "Deny" ? "deny" : "allow";
    expect(
      translator.downlink({
        t: "interactionReply",
        sessionId: "s",
        id: "ui-4",
        response: { kind: "approval", decision, choice: label },
      }),
    ).toEqual({ t: "ui-response", reqId: 4, value: label });
  }
});

test("an approval choice the request does not offer, or that contradicts the decision, answers by the decision", () => {
  const reply = (decision: "allow" | "deny", choice: string) => {
    const translator = new CollabTranslator("s");
    approvalSelect(translator, GRANT_LABELS);
    return translator.downlink({
      t: "interactionReply",
      sessionId: "s",
      id: "ui-4",
      response: { kind: "approval", decision, choice },
    });
  };
  expect(reply("allow", "Approve Everything")).toEqual({
    t: "ui-response",
    reqId: 4,
    value: "Approve Once",
  });
  expect(reply("deny", "Always Approve File")).toEqual({
    t: "ui-response",
    reqId: 4,
    value: "Deny",
  });
  expect(reply("allow", "Deny")).toEqual({
    t: "ui-response",
    reqId: 4,
    value: "Approve Once",
  });
});

test("a question that happens to offer Approve and Deny stays an ask", () => {
  const translator = new CollabTranslator("s");
  const [interaction] = translator.host({
    t: "ui-request",
    request: {
      reqId: 5,
      kind: "select",
      title: "Ship the change?",
      options: ["Approve", "Deny", OTHER, "Chat about this"],
    },
  });
  expect(interaction).toMatchObject({
    t: "interaction",
    payload: { kind: "ask" },
  });
});

/** A translator fed `host` frames, its tool frames returned. */
function toolFeed() {
  const translator = new CollabTranslator("s");
  const host = (frame: Parameters<CollabTranslator["host"]>[0]) =>
    tools(translator.host(frame));
  const event = (type: string, callId: string, extra = {}) =>
    host({ t: "event", event: { type, toolCallId: callId, ...extra } });
  return { host, event };
}

test("the end of a run ends every call still open as interrupted, not one already ended", () => {
  const { event } = toolFeed();
  event("agent_start", "");
  event("tool_execution_start", "a", {
    toolName: "bash",
    args: { command: "sleep 99" },
    intent: "Wait",
  });
  event("tool_execution_start", "b", { toolName: "read", args: { path: "x" } });
  event("tool_execution_end", "b", {
    toolName: "read",
    result: { content: [{ type: "text", text: "x body" }] },
  });
  const ended = event("agent_end", "");
  expect(ended).toEqual([
    {
      t: "tool",
      sessionId: "s",
      phase: "end",
      callId: "a",
      name: "bash",
      status: "interrupted",
      preview: "sleep 99",
      title: "Wait",
    },
  ]);
  // Closed once: the next run's end has nothing left to close.
  expect(event("agent_end", "")).toEqual([]);
});

test("an async task that ended at its own tool end is not interrupted by the run's end", () => {
  const { event } = toolFeed();
  event("tool_execution_start", "t", { toolName: "task", args: {} });
  event("tool_execution_end", "t", {
    toolName: "task",
    result: { content: [{ type: "text", text: "Spawned agent" }] },
  });
  expect(event("agent_end", "")).toEqual([]);
  expect(
    event("tool_execution_update", "t", {
      toolName: "task",
      partialResult: { content: [{ type: "text", text: "Running..." }] },
    }),
  ).toEqual([]);
});

const callEntry = (id: string, callId: string) => ({
  type: "message",
  id,
  message: {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: callId,
        name: "bash",
        arguments: { command: "make" },
        intent: "Build",
      },
    ],
  },
});
const resultEntry = (id: string, callId: string) => ({
  type: "message",
  id,
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: "bash",
    content: [{ type: "text", text: "\u001b[32mbuilt\u001b[0m" }],
  },
});
const welcome = (isStreaming: boolean) =>
  ({
    t: "welcome",
    proto: 3,
    header: { title: "t" },
    state: { isStreaming, cwd: "/x" },
    entryCount: 1,
  }) as const;

test("an idle session's snapshot ends a call left without a result as interrupted", () => {
  const { host } = toolFeed();
  host(welcome(false));
  const frames = host({
    t: "snapshot-chunk",
    final: true,
    entries: [callEntry("m1", "c1")],
  });
  expect(frames.map((f) => [f.phase, f.status])).toEqual([
    ["start", "running"],
    ["end", "interrupted"],
  ]);
  expect(frames[1]).toMatchObject({ name: "bash", title: "Build" });
});

test("a working session's snapshot leaves its running call open until it ends", () => {
  const { host, event } = toolFeed();
  host(welcome(true));
  const frames = host({
    t: "snapshot-chunk",
    final: true,
    entries: [callEntry("m1", "c1")],
  });
  expect(frames.map((f) => f.phase)).toEqual(["start"]);
  // A chunk before the last never closes anything.
  host(welcome(false));
  expect(
    host({
      t: "snapshot-chunk",
      final: false,
      entries: [callEntry("m1", "c1")],
    }).map((f) => f.phase),
  ).toEqual(["start"]);
  const end = event("tool_execution_end", "c1", {
    toolName: "bash",
    result: { content: [{ type: "text", text: "built" }] },
  });
  expect(end[0]).toMatchObject({ phase: "end", status: "done" });
});

test("a call seen live and again in a rejoin snapshot gives the same card", () => {
  const { host, event } = toolFeed();
  event("tool_execution_start", "c1", {
    toolName: "bash",
    args: { command: "make" },
    intent: "Build",
  });
  const live = event("tool_execution_end", "c1", {
    toolName: "bash",
    result: { content: [{ type: "text", text: "\u001b[32mbuilt\u001b[0m" }] },
  });
  host(welcome(false));
  const snapshot = host({
    t: "snapshot-chunk",
    final: true,
    entries: [callEntry("m1", "c1"), resultEntry("r1", "c1")],
  });
  // One card: the snapshot's start and end share the live call's id, and its
  // end matches the live end field for field (no ANSI in either).
  expect(new Set(snapshot.map((f) => f.callId))).toEqual(new Set(["c1"]));
  expect(snapshot.at(-1)).toEqual(live[0]);
  expect(live[0]?.preview).toBe("make\n\nbuilt");
});

test("an interrupted call keeps the output it streamed", () => {
  const { event } = toolFeed();
  event("tool_execution_start", "a", {
    toolName: "bash",
    args: { command: "make" },
  });
  event("tool_execution_update", "a", {
    partialResult: { content: [{ type: "text", text: "step 1\nstep 2" }] },
  });
  expect(event("agent_end", "")[0]).toMatchObject({
    status: "interrupted",
    preview: "make\n\nstep 1\nstep 2",
  });
});

/** A live assistant feed on a translator whose clock the test sets. */
function thinkingFeed() {
  let clock = 0;
  const translator = new CollabTranslator("s", undefined, () => clock);
  const event = (
    type: string,
    content: unknown[],
    streamEvent?: string,
  ): Msg[] =>
    msgs(
      translator.host(
        CollabHostFrameSchema.parse({
          t: "event",
          event: {
            type,
            message: { role: "assistant", content, timestamp: 1_000 },
            ...(streamEvent
              ? { assistantMessageEvent: { type: streamEvent } }
              : {}),
          },
        }),
      ),
    );
  return {
    event,
    at: (ms: number) => {
      clock = ms;
    },
  };
}

const think = (thinking: string) => ({ type: "thinking", thinking });

test("live thinking streams as one row, at most every 500 ms, and ends once before the reply", () => {
  const { event, at } = thinkingFeed();
  const out: Msg[] = [];
  at(0);
  out.push(...event("message_start", []));
  out.push(...event("message_update", [think("A")]));
  at(100);
  out.push(...event("message_update", [think("AB")]));
  at(499);
  out.push(...event("message_update", [think("ABC")]));
  at(500);
  out.push(...event("message_update", [think("ABCD")]));
  at(600);
  out.push(...event("message_update", [think("ABCDE")], "thinking_end"));
  at(700);
  out.push(
    ...event("message_update", [think("ABCDE"), { type: "text", text: "Hi" }]),
  );
  out.push(
    ...event("message_end", [think("ABCDE"), { type: "text", text: "Hi!" }]),
  );
  expect(out.map((m) => [m.role, m.phase, m.msgId, m.text])).toEqual([
    ["thinking", "start", "assistant-1000:thinking", "A"],
    ["thinking", "update", "assistant-1000:thinking", "ABCD"],
    // The block's end goes at once, inside the 500 ms window.
    ["thinking", "end", "assistant-1000:thinking", "ABCDE"],
    ["assistant", "start", "assistant-1000", "Hi"],
    ["assistant", "end", "assistant-1000", "Hi!"],
  ]);
  expect(out.every((m) => m.at === 1_000)).toBe(true);
});

test("a thinking block ends when the next block starts, even without thinking_end", () => {
  const { event, at } = thinkingFeed();
  at(0);
  const first = event("message_update", [think("plan")]);
  at(10);
  const next = event("message_update", [
    think("plan it"),
    { type: "toolCall", id: "c1", name: "bash", arguments: {} },
  ]);
  expect([...first, ...next].map((m) => [m.phase, m.text])).toEqual([
    ["start", "plan"],
    ["end", "plan it"],
  ]);
  // The tool-call-only message ends with no reply row and no second end.
  expect(
    event("message_end", [
      think("plan it"),
      { type: "toolCall", id: "c1", name: "bash", arguments: {} },
    ]),
  ).toEqual([]);
});

test("a snapshot gives the thinking row the key it streamed under, before the reply", () => {
  const content = [
    think("first"),
    think("second"),
    { type: "text", text: "Done" },
  ];
  const { event } = thinkingFeed();
  const live = event("message_end", content);
  const snapshot = msgs(
    new CollabTranslator("s").host(
      CollabHostFrameSchema.parse({
        t: "snapshot-chunk",
        final: true,
        entries: [
          {
            type: "message",
            id: "e1",
            message: { role: "assistant", content, timestamp: 1_000 },
          },
        ],
      }),
    ),
  );
  expect(snapshot).toEqual(live);
  expect(snapshot.map((m) => [m.role, m.msgId, m.text])).toEqual([
    ["thinking", "assistant-1000:thinking", "first\n\nsecond"],
    ["assistant", "assistant-1000", "Done"],
  ]);
});

test("redacted and empty thinking blocks show no row", () => {
  const { event } = thinkingFeed();
  const out = event("message_end", [
    { type: "redactedThinking", data: "opaque" },
    { type: "thinking", thinking: "  ", thinkingSignature: "sig" },
    { type: "text", text: "Hi" },
  ]);
  expect(out.map((m) => m.role)).toEqual(["assistant"]);
});

test("a thinking row over 16 KB keeps its tail after an ellipsis", () => {
  const { event } = thinkingFeed();
  const long = `${"x".repeat(20_000)}END`;
  const [row] = event("message_end", [think(long)]);
  expect(row?.text.length).toBe(16 * 1024);
  expect(row?.text.startsWith("\u2026x")).toBe(true);
  expect(row?.text.endsWith("xEND")).toBe(true);
});

test("a second thinking block after the reply text reopens the row and ends it once", () => {
  const { event, at } = thinkingFeed();
  const text = { type: "text", text: "T" };
  const out: Msg[] = [];
  at(0);
  out.push(...event("message_update", [think("A")]));
  out.push(...event("message_update", [think("A")], "thinking_end"));
  at(100);
  out.push(...event("message_update", [think("A"), text]));
  at(700);
  out.push(...event("message_update", [think("A"), text, think("B")]));
  out.push(...event("message_end", [think("A"), text, think("B")]));
  expect(out.map((m) => [m.role, m.phase, m.text])).toEqual([
    ["thinking", "start", "A"],
    ["thinking", "end", "A"],
    ["assistant", "start", "T"],
    ["thinking", "update", "A\n\nB"],
    // Every update re-sends the reply text, as before this change.
    ["assistant", "update", "T"],
    ["thinking", "end", "A\n\nB"],
    ["assistant", "end", "T"],
  ]);
});

/** A translator whose host-agent keeps outputs unless `room` says no. */
function keepingFeed(room = true) {
  const kept = new Map<string, string>();
  const translator = new CollabTranslator(
    "s",
    undefined,
    () => 0,
    (callId, text) => {
      if (room) kept.set(callId, text);
      return room;
    },
  );
  const host = (frame: Parameters<CollabTranslator["host"]>[0]) =>
    tools(translator.host(frame));
  const event = (type: string, callId: string, extra = {}) =>
    host({ t: "event", event: { type, toolCallId: callId, ...extra } });
  return { kept, host, event };
}

const longOutput = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");

test("a live call whose preview cuts its output hands the whole text over and ends truncated", () => {
  const { kept, event } = keepingFeed();
  event("tool_execution_start", "c1", {
    toolName: "bash",
    args: { command: "seq" },
  });
  const [end] = event("tool_execution_end", "c1", {
    toolName: "bash",
    result: {
      content: [{ type: "text", text: `\u001b[1m${longOutput}\u001b[0m\r\n` }],
    },
  });
  expect(end).toMatchObject({ phase: "end", callId: "c1", truncated: true });
  expect(end?.preview).not.toContain("row 39");
  // The whole output, cleaned as the card shows it.
  expect(kept.get("c1")).toBe(longOutput);

  // An output the preview shows whole is neither kept nor marked.
  event("tool_execution_start", "c2", { toolName: "bash", args: {} });
  const [short] = event("tool_execution_end", "c2", {
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }] },
  });
  expect(short).not.toHaveProperty("truncated");
  expect(kept.has("c2")).toBe(false);

  // Updates stream the head only and never offer the rest.
  event("tool_execution_start", "c3", { toolName: "bash", args: {} });
  const [update] = event("tool_execution_update", "c3", {
    toolName: "bash",
    partialResult: { content: [{ type: "text", text: longOutput }] },
  });
  expect(update).not.toHaveProperty("truncated");
  expect(kept.has("c3")).toBe(false);
});

test("a cut output the host-agent could not keep ends without truncated", () => {
  const { event } = keepingFeed(false);
  event("tool_execution_start", "c1", { toolName: "bash", args: {} });
  const [end] = event("tool_execution_end", "c1", {
    toolName: "bash",
    result: { content: [{ type: "text", text: longOutput }] },
  });
  expect(end).toMatchObject({ phase: "end", callId: "c1" });
  expect(end).not.toHaveProperty("truncated");
});

test("a snapshot's cut tool result is kept and marked as live, so a rejoin shows the same card", () => {
  const { kept, host } = keepingFeed();
  const [, end] = host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      {
        type: "message",
        id: "m1",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c9", name: "bash", arguments: {} },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        message: {
          role: "toolResult",
          toolCallId: "c9",
          toolName: "bash",
          content: [{ type: "text", text: longOutput }],
        },
      },
    ],
  });
  expect(end).toMatchObject({ phase: "end", callId: "c9", truncated: true });
  expect(kept.get("c9")).toBe(longOutput);
});

// An edit result as omp 18.8 records it: `details.diff` in omp's own shape
// (sign, padded line number, `|`, text; a blank line between hunks).
const editDiff = [
  " 68|/* ---- */",
  "-70|const LINE = boardToOffice(mimicAnchor('hv1-0'));",
  "+70|const PAIR_U = mimicAnchor('hv1-0');",
  "+71|const PAIR_V = mimicAnchor('hv1-1');",
  "",
  " 120|export {};",
].join("\n");

test("a live edit ends with its diff, file by file, and keeps its preview", () => {
  const translator = new CollabTranslator("s");
  const event = (type: string, extra: object) =>
    tools(
      translator.host({
        t: "event",
        event: { type, toolCallId: "e1", toolName: "edit", ...extra },
      }),
    );
  event("tool_execution_start", { args: { path: "src/Set.tsx", edits: [] } });
  const [end] = event("tool_execution_end", {
    result: {
      content: [{ type: "text", text: "[src/Set.tsx#743B]\n70:const PAIR_U" }],
      details: {
        diff: editDiff,
        path: "C:\\work\\src\\Set.tsx",
        op: "update",
        firstChangedLine: 70,
      },
    },
  });
  // Valid on the wire, and an older phone still has the text it showed.
  const parsed: unknown = UplinkFrame.parse(end);
  expect(parsed).toEqual(end);
  expect(end?.preview).toContain("70:const PAIR_U");
  expect(end?.diff).toEqual([
    {
      path: "C:\\work\\src\\Set.tsx",
      lines: [
        { kind: "ctx", line: 68, text: "/* ---- */" },
        {
          kind: "del",
          line: 70,
          text: "const LINE = boardToOffice(mimicAnchor('hv1-0'));",
        },
        { kind: "add", line: 70, text: "const PAIR_U = mimicAnchor('hv1-0');" },
        { kind: "add", line: 71, text: "const PAIR_V = mimicAnchor('hv1-1');" },
        { kind: "gap", text: "" },
        { kind: "ctx", line: 120, text: "export {};" },
      ],
    },
  ]);

  // Any other tool ends as before, with no diff.
  const bash = tools(
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_end",
        toolCallId: "b1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "ok" }], details: {} },
      },
    }),
  );
  expect(bash[0]).not.toHaveProperty("diff");
});

test("a snapshot's multi-file edit carries each changed file's diff, and why a file was left as it was", () => {
  const translator = new CollabTranslator("s");
  const frames = tools(
    translator.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        {
          type: "message",
          id: "m1",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "e2", name: "edit", arguments: {} },
            ],
          },
        },
        {
          type: "message",
          id: "r1",
          message: {
            role: "toolResult",
            toolCallId: "e2",
            toolName: "edit",
            content: [{ type: "text", text: "2 files" }],
            details: {
              diff: "+1|a\n+1|b",
              perFileResults: [
                { path: "a.ts", diff: "+1|a" },
                { path: "bad.ts", diff: "", isError: true, errorText: "no" },
                { path: "b.ts", diff: "+1|b" },
              ],
            },
          },
        },
      ],
    }),
  );
  const end = frames.find((f) => f.phase === "end");
  expect(end?.diff).toEqual([
    { path: "a.ts", lines: [{ kind: "add", line: 1, text: "a" }] },
    { path: "bad.ts", lines: [], failed: "no" },
    { path: "b.ts", lines: [{ kind: "add", line: 1, text: "b" }] },
  ]);
});

test("a rejoin ends the questions omp no longer asks: they were answered at the desk", () => {
  const translator = new CollabTranslator("s1");
  const ask = (reqId: number): CollabHostFrame => ({
    t: "ui-request",
    request: { reqId, kind: "select", title: "OK?", options: ["yes", "no"] },
  });
  translator.host(ask(1));
  translator.host(ask(2));
  // The guest rejoins: omp re-sends only request 2, still open.
  translator.host(welcome(false));
  translator.host({ t: "snapshot-chunk", final: true, entries: [] });
  expect(translator.rejoinPending).toBe(true);
  expect(translator.host(ask(2)).map((f) => f.t)).toEqual(["interaction"]);
  const after = translator.host({
    t: "state",
    state: { isStreaming: false, cwd: "/x" },
  });
  expect(after.filter((f) => f.t === "interactionEnd")).toEqual([
    { t: "interactionEnd", sessionId: "s1", id: "ui-1", reason: "resolved" },
  ]);
  expect(translator.rejoinPending).toBe(false);
  expect(translator.settleRejoin()).toEqual([]);
});

/** omp lists its main agent as running from its start to its end, at rest too
 *  (19.8.6). */
const mainAgent = {
  id: "main",
  displayName: "main",
  kind: "main",
  status: "running",
  hasSessionFile: true,
  createdAt: 1,
  lastActivity: 2,
};
/** A room's frames as the host sends them, parsed, into one translator. */
function idleRoom() {
  const translator = new CollabTranslator("s");
  const send = (raw: unknown): UplinkFrame[] =>
    translator.host(CollabHostFrameSchema.parse(raw));
  const idle = (frames: UplinkFrame[]): Attention[] =>
    frames.filter((f): f is Attention => f.t === "attention");
  return {
    send,
    /** The idle attentions one agent event raises. */
    event: (event: Record<string, unknown>) =>
      idle(send({ t: "event", event })),
    /** The ones a `state` raises. */
    state: (isStreaming: boolean) =>
      idle(send({ t: "state", state: { isStreaming } })),
    /** The ones a (re)join's welcome and snapshot raise, `extra` between
     *  the prompt and the reply. */
    join: (
      state: Record<string, unknown> = {},
      extra: Record<string, unknown>[] = [],
      agents: Record<string, unknown>[] = [mainAgent],
    ) =>
      idle([
        ...send({
          t: "welcome",
          proto: 3,
          header: { title: "t" },
          state: { isStreaming: false, cwd: "/x", ...state },
          agents,
          entryCount: 1,
        }),
        ...send({
          t: "snapshot-chunk",
          final: true,
          entries: [
            ...chain(...extra),
            {
              type: "message",
              id: "a1",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Build started." }],
                stopReason: "stop",
                timestamp: 1_700,
              },
            },
          ],
        }),
      ]),
  };
}
const paused = {
  type: "agent_end",
  isTerminal: false,
  yielded: true,
  awaitingAsyncWork: true,
};
const ended = { type: "agent_end", isTerminal: true, yielded: true };

test("a session waiting on a background job raises no idle attention until its run ends", () => {
  const room = idleRoom();
  room.send({ t: "agents", agents: [mainAgent] });
  room.event({ type: "agent_start" });
  expect(room.event(paused)).toEqual([]);
  // The footer the host sends right after says it no longer streams.
  expect(room.state(false)).toEqual([]);
  // The job's result starts the next loop, whose end is the run's.
  room.event({ type: "agent_start" });
  expect(room.event(ended)).toHaveLength(1);
  expect(room.state(false)).toEqual([]);
});

test("a run that ends while it waits, its job cancelled, raises the idle attention then", () => {
  const room = idleRoom();
  room.event({ type: "agent_start" });
  expect(room.event(paused)).toEqual([]);
  expect(room.event(ended)).toHaveLength(1);
});

test("a loop that stops for an automatic retry raises no idle attention", () => {
  const room = idleRoom();
  room.event({ type: "agent_start" });
  expect(
    room.event({ type: "agent_end", isTerminal: false, yielded: false }),
  ).toEqual([]);
});

test("a footer that stops streaming ahead of the loop's end leaves the idle attention to that end", () => {
  const room = idleRoom();
  room.event({ type: "agent_start" });
  expect(room.state(false)).toEqual([]);
  expect(room.event(paused)).toEqual([]);
  room.event({ type: "agent_start" });
  expect(room.state(false)).toEqual([]);
  expect(room.event(ended)).toHaveLength(1);
});

test("a joined room whose run waits on work of its own restores no idle wait; one whose run ended does, though omp lists its main agent as running", () => {
  const waiting = idleRoom();
  expect(waiting.join({}, backgrounded("c1", "make"))).toEqual([]);
  // The job was cancelled after the rejoin: the run ends without a new loop.
  expect(waiting.event(ended)).toEqual([
    { t: "attention", sessionId: "s", reason: "idle", at: 1_700 },
  ]);
  // So does one a subagent works for, or that is to retry or compacts.
  expect(idleRoom().join({}, [], [mainAgent, explore])).toEqual([]);
  expect(idleRoom().join({ isRetrying: true })).toEqual([]);
  expect(idleRoom().join({ isCompacting: true })).toEqual([]);

  expect(
    idleRoom().join(
      {},
      [
        ...backgrounded("c1", "make"),
        asyncResult({ jobId: "make", status: "completed" }),
      ],
      [mainAgent, { ...explore, status: "idle" }],
    ),
  ).toEqual([
    {
      t: "attention",
      sessionId: "s",
      reason: "idle",
      at: 1_700,
      restored: true,
    },
  ]);
  // The run ended while the guest was away.
  const away = idleRoom();
  away.event({ type: "agent_start" });
  away.event(paused);
  expect(away.join()).toMatchObject([{ restored: true }]);
  // An earlier omp gave the reply: the session was reopened since.
  expect(idleRoom().join({}, [], [{ ...mainAgent, createdAt: 5000 }])).toEqual(
    [],
  );
});

const explore = {
  id: "MapUpload",
  displayName: "explore",
  kind: "sub",
  parentId: "main",
  status: "running",
  hasSessionFile: true,
  createdAt: 3,
  lastActivity: 4,
};
/** A `task:subagent:progress` bus frame for the Explore subagent. */
function progress(fields: Record<string, unknown>): CollabHostFrame {
  return {
    t: "bus",
    channel: "task:subagent:progress",
    data: {
      index: 0,
      agent: "explore",
      task: "Map the upload path",
      progress: {
        index: 0,
        id: "MapUpload",
        agent: "explore",
        status: "running",
        task: "Map the upload path",
        recentTools: [],
        recentOutput: [],
        toolCount: 1,
        requests: 1,
        tokens: 0,
        cost: 0,
        durationMs: 10,
        ...fields,
      },
    },
  };
}

test("the agent list goes out once it holds a subagent, each row with its latest progress, and on every change after", () => {
  const translator = new CollabTranslator("s1");
  const host = (frame: unknown) =>
    translator.host(CollabHostFrameSchema.parse(frame));
  const mainRow: AgentRow = {
    id: "main",
    name: "main",
    kind: "main",
    status: "running",
    createdAt: 1,
    lastActivity: 2,
    hasTranscript: true,
  };
  const exploreRow: AgentRow = {
    id: "MapUpload",
    name: "MapUpload",
    type: "explore",
    kind: "sub",
    parentId: "main",
    status: "running",
    createdAt: 3,
    lastActivity: 4,
    hasTranscript: true,
  };
  const agents = (...rows: AgentRow[]): UplinkFrame[] => [
    { t: "agents", sessionId: "s1", agents: rows },
  ];

  // The main agent alone has nothing to show.
  expect(
    host({ ...welcome(false), agents: [mainAgent] }).filter(
      (f) => f.t === "agents",
    ),
  ).toEqual([]);
  expect(host({ t: "agents", agents: [mainAgent] })).toEqual([]);

  expect(host({ t: "agents", agents: [mainAgent, explore] })).toEqual(
    agents(mainRow, exploreRow),
  );
  // Its progress: the intent of the call it runs, and its tokens.
  const reading = progress({
    currentTool: "read",
    currentToolArgs: "src/upload.ts",
    currentToolIntent: "Reading the upload code",
    lastIntent: "Listing the sources",
    tokens: 5400,
  });
  expect(host(reading)).toEqual(
    agents(mainRow, {
      ...exploreRow,
      activity: "Reading the upload code",
      tokens: 5400,
    }),
  );
  // The same progress again changes nothing the phone shows.
  expect(host(reading)).toEqual([]);
  // A call without an intent shows its tool and argument; between calls,
  // the latest intent.
  expect(
    host(
      progress({
        currentTool: "bash",
        currentToolArgs: "bun test",
        lastIntent: "Listing the sources",
        tokens: 6000,
      }),
    ),
  ).toEqual(
    agents(mainRow, {
      ...exploreRow,
      activity: "bash: bun test",
      tokens: 6000,
    }),
  );
  const long = `Tracing\nthe   upload ${"path ".repeat(80)}`;
  const [traced] = host(progress({ lastIntent: long, tokens: 6100 }));
  const tracedRow = traced?.t === "agents" ? traced.agents[1] : undefined;
  expect(tracedRow?.activity).toHaveLength(300);
  expect(tracedRow?.activity?.startsWith("Tracing the upload path")).toBe(true);
  expect(tracedRow?.activity?.endsWith("\u2026")).toBe(true);
  expect(UplinkFrame.safeParse(traced).success).toBe(true);
  // Idle, it does nothing now; its tokens stay.
  expect(
    host({
      t: "agents",
      agents: [mainAgent, { ...explore, status: "idle", lastActivity: 9 }],
    }),
  ).toEqual(
    agents(mainRow, {
      ...exploreRow,
      status: "idle",
      lastActivity: 9,
      tokens: 6100,
    }),
  );
  // Running again (a follow-up), it shows what it does; once its progress
  // says it finished, nothing.
  expect(
    host({
      t: "agents",
      agents: [mainAgent, { ...explore, lastActivity: 10 }],
    }),
  ).toEqual(
    agents(mainRow, {
      ...exploreRow,
      lastActivity: 10,
      activity: tracedRow?.activity,
      tokens: 6100,
    }),
  );
  expect(
    host(progress({ status: "completed", lastIntent: "Done", tokens: 6200 })),
  ).toEqual(agents(mainRow, { ...exploreRow, lastActivity: 10, tokens: 6200 }));
  // Lifecycle traffic says nothing the list does not.
  expect(
    host({
      t: "bus",
      channel: "task:subagent:lifecycle",
      data: {
        id: "MapUpload",
        agent: "explore",
        status: "completed",
        index: 0,
      },
    }),
  ).toEqual([]);
  // Back to the main agent alone: the phone hears that too.
  expect(host({ t: "agents", agents: [mainAgent] })).toEqual(agents(mainRow));
});

test("a subagent row is named by its id's last part and typed by omp's display name, else by its progress", () => {
  const translator = new CollabTranslator("s1");
  const host = (frame: unknown) =>
    translator.host(CollabHostFrameSchema.parse(frame));
  const rows = (frames: UplinkFrame[]) =>
    frames.flatMap((f) =>
      f.t === "agents"
        ? f.agents.map(({ id, name, type }) => ({ id, name, type }))
        : [],
    );
  const nested = {
    ...explore,
    id: "MapUpload.ReadDocs",
    displayName: "scout",
    parentId: "MapUpload",
  };
  // Revived from its transcript, omp lists it under its id alone.
  const revived = {
    ...explore,
    id: "OldRun",
    displayName: "OldRun",
    status: "parked",
  };
  expect(
    rows(host({ t: "agents", agents: [mainAgent, explore, nested, revived] })),
  ).toEqual([
    { id: "main", name: "main", type: undefined },
    { id: "MapUpload", name: "MapUpload", type: "explore" },
    { id: "MapUpload.ReadDocs", name: "ReadDocs", type: "scout" },
    { id: "OldRun", name: "OldRun", type: undefined },
  ]);
  expect(
    rows(
      host({
        t: "bus",
        channel: "task:subagent:progress",
        data: {
          progress: { id: "OldRun", agent: "task", status: "running" },
        },
      }),
    ).at(-1),
  ).toEqual({ id: "OldRun", name: "OldRun", type: "task" });
});

/** A `todo` tool result's `details` for one phase. */
function todoDetails(op: string, status: string) {
  return {
    op,
    storage: "session",
    phases: [
      {
        name: "Fix uploads",
        tasks: [
          { content: "Reproduce the failure", status },
          { content: "Patch the chunker", status: "pending", notes: ["x"] },
        ],
      },
    ],
  };
}
const todos = (status: string): TodosFrame => ({
  t: "todos",
  sessionId: "s1",
  phases: [
    {
      name: "Fix uploads",
      tasks: [
        { content: "Reproduce the failure", status },
        { content: "Patch the chunker", status: "pending" },
      ],
    },
  ],
});

test("a todo call that changes the list sends it whole, one that only views it sends nothing", () => {
  const translator = new CollabTranslator("s1");
  const end = (callId: string, details: unknown) => {
    translator.host({
      t: "event",
      event: {
        type: "tool_execution_start",
        toolCallId: callId,
        toolName: "todo",
        args: { op: "start" },
      },
    });
    return translator
      .host({
        t: "event",
        event: {
          type: "tool_execution_end",
          toolCallId: callId,
          toolName: "todo",
          result: { content: [{ type: "text", text: "ok" }], details },
        },
      })
      .filter((f) => f.t === "todos");
  };
  expect(end("c1", todoDetails("start", "in_progress"))).toEqual([
    todos("in_progress"),
  ]);
  expect(end("c2", todoDetails("view", "in_progress"))).toEqual([]);
  expect(end("c3", todoDetails("done", "completed"))).toEqual([
    todos("completed"),
  ]);
  for (const frame of end("c4", todoDetails("done", "completed")))
    expect(UplinkFrame.safeParse(frame).success).toBe(true);
});

test("a snapshot sends the list the session's last todo change left, once at its end", () => {
  const translator = new CollabTranslator("s1");
  const result = (id: string, details: unknown) => ({
    type: "message",
    id: `e-${id}`,
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "todo",
      content: [{ type: "text", text: "ok" }],
      details,
      timestamp: 5,
    },
  });
  translator.host(welcome(false));
  const first = translator.host({
    t: "snapshot-chunk",
    final: false,
    entries: [
      result("c1", todoDetails("init", "pending")),
      result("c2", todoDetails("start", "in_progress")),
    ],
  });
  expect(first.filter((f) => f.t === "todos")).toEqual([]);
  const last = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [result("c3", todoDetails("view", "completed"))],
  });
  expect(last.filter((f) => f.t === "todos")).toEqual([todos("in_progress")]);
  // A rejoin's snapshot sends it again, for a phone that connected since.
  translator.host(welcome(false));
  const again = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [result("c2", todoDetails("start", "in_progress"))],
  });
  expect(again.filter((f) => f.t === "todos")).toEqual([todos("in_progress")]);
});

test("a skill run shows as the message the user typed, not the skill's body", () => {
  const translator = new CollabTranslator("s1");
  const skill = (details: unknown): CollabHostFrame => ({
    t: "entry",
    entry: {
      type: "custom_message",
      id: "e9",
      customType: "skill-prompt",
      display: true,
      content: "# Review\n\nRead the diff line by line, then ...",
      details,
      timestamp: "2026-11-15T10:00:00.000Z",
    },
  });
  expect(
    translator.host(
      skill({
        name: "review",
        path: "/skills/review/SKILL.md",
        args: "the upload diff",
        prompt: "/skill:review the upload diff",
        lineCount: 40,
      }),
    ),
  ).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "e9",
      role: "user",
      text: "/skill:review the upload diff",
      at: Date.parse("2026-11-15T10:00:00.000Z"),
    },
  ]);
  // Without what was typed it stays a notice of its kind.
  expect(translator.host(skill(undefined))).toMatchObject([
    { t: "msg", role: "system", kind: "skill-prompt" },
  ]);
});

/** A message entry at `id` under `parentId`, as omp 19.4.9+ links them. */
const branchEntry = (
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  text: string,
  timestamp: number,
) => ({
  type: "message",
  id,
  parentId,
  timestamp: new Date(timestamp).toISOString(),
  message: {
    role,
    content: role === "user" ? text : [{ type: "text", text }],
    timestamp,
  },
});
/** The keys of the rows among `frames`, and what each move dropped. */
function rowsAndDrops(frames: UplinkFrame[]) {
  return {
    rows: frames.flatMap((f) =>
      f.t === "msg" || f.t === "tool" ? [transcriptRowKey(f)] : [],
    ),
    dropped: frames.flatMap((f) =>
      f.t === "transcriptRewound" ? [f.dropped.toSorted()] : [],
    ),
  };
}

test("a snapshot shows only the host's active branch and names the rest as dropped", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  const frames = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      branchEntry("e1", null, "user", "pick a store", 1_000),
      branchEntry("e2", "e1", "assistant", "Which one?", 2_000),
      branchEntry("e3", "e2", "user", "redis", 3_000),
      branchEntry("e4", "e3", "assistant", "Redis it is.", 4_000),
      // Rewound at the desk to e2, then asked again: the active branch.
      branchEntry("e5", "e2", "user", "sqlite", 5_000),
      branchEntry("e6", "e5", "assistant", "SQLite it is.", 6_000),
    ],
  });
  expect(rowsAndDrops(frames)).toEqual({
    rows: ["m:e1", "m:assistant-2000", "m:e5", "m:assistant-6000"],
    dropped: [["m:assistant-4000", "m:e3"]],
  });
});

test("a live entry under an earlier one drops the rows past it, a streamed reply's too", () => {
  const resyncs: string[] = [];
  const translator = new CollabTranslator(
    "s",
    () => {},
    () => 0,
    () => false,
    () => {},
    () => resyncs.push("resync"),
  );
  translator.host(welcome(false));
  translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      branchEntry("e1", null, "user", "fix it", 1_000),
      branchEntry("e2", "e1", "assistant", "Fixed.", 2_000),
    ],
  });
  translator.host({
    t: "entry",
    entry: branchEntry("e3", "e2", "user", "and the docs", 3_000),
  });
  // The reply streams, then its entry lands.
  const streamed = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Docs live in README." },
      { type: "text", text: "Done." },
    ],
    timestamp: 4_000,
  };
  translator.host({
    t: "event",
    event: { type: "message_start", message: streamed },
  });
  translator.host({
    t: "event",
    event: { type: "message_end", message: streamed },
  });
  translator.host({
    t: "entry",
    entry: {
      ...branchEntry("e4", "e3", "assistant", "", 4_000),
      message: streamed,
    },
  });
  // Esc Esc on "and the docs", then a new prompt: it hangs under e2.
  const moved = translator.host({
    t: "entry",
    entry: branchEntry("e5", "e2", "user", "just the tests", 5_000),
  });
  expect(rowsAndDrops(moved)).toEqual({
    rows: ["m:e5"],
    dropped: [["m:assistant-4000", "m:assistant-4000:thinking", "m:e3"]],
  });
  expect(resyncs).toEqual([]);

  // Back onto the dropped branch with `/tree`: those entries came live and
  // are gone, so the room's snapshot must show them.
  translator.host({
    t: "entry",
    entry: branchEntry("e6", "e4", "user", "the docs after all", 6_000),
  });
  expect(resyncs).toEqual(["resync"]);
});

test("a move back onto a branch the snapshot left out shows it again", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      branchEntry("e1", null, "user", "pick a store", 1_000),
      branchEntry("e2", "e1", "user", "redis", 2_000),
      branchEntry("e3", "e1", "user", "sqlite", 3_000),
    ],
  });
  const back = translator.host({
    t: "entry",
    entry: branchEntry("e4", "e2", "user", "redis after all", 4_000),
  });
  expect(rowsAndDrops(back)).toEqual({
    rows: ["m:e2", "m:e4"],
    dropped: [["m:e3"]],
  });
});

test("entries without tree links show whole, as before omp linked them", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  const frames = translator.host({
    t: "snapshot-chunk",
    final: true,
    entries: [
      { ...branchEntry("e1", null, "user", "one", 1_000), parentId: undefined },
      { ...branchEntry("e2", null, "user", "two", 2_000), parentId: undefined },
    ],
  });
  expect(rowsAndDrops(frames)).toEqual({ rows: ["m:e1", "m:e2"], dropped: [] });
});

/** A translator whose room sent e1 to e4: two prompts and their replies. */
function twoTurns() {
  const resyncs: string[] = [];
  const translator = new CollabTranslator(
    "s",
    () => {},
    () => 0,
    () => false,
    () => {},
    () => resyncs.push("resync"),
  );
  const entries = [
    branchEntry("e1", null, "user", "pick a store", 1_000),
    branchEntry("e2", "e1", "assistant", "Which one?", 2_000),
    branchEntry("e3", "e2", "user", "redis", 3_000),
    branchEntry("e4", "e3", "assistant", "Redis it is.", 4_000),
  ];
  const snapshot = (): UplinkFrame[] => {
    translator.host(welcome(false));
    return translator.host({ t: "snapshot-chunk", final: true, entries });
  };
  return { translator, resyncs, snapshot };
}
/** The session's bridge says its active branch ends at `leaf`. */
const endsAt = (
  leaf: (string | null)[],
  newest: string[] = ["e4"],
): BranchLeafFrame => ({ t: "branchLeaf", sessionId: "s", newest, leaf });

test("a move the bridge tells of shows at once: a rewind drops its rows, a move back asks the room for its snapshot, which shows them", () => {
  const { translator, resyncs, snapshot } = twoTurns();
  snapshot();
  // Ids the room never sent (omp's bookkeeping) are passed over.
  const back = translator.branchLeaf(endsAt(["x1", "e2"], ["x2", "e4"]));
  expect(rowsAndDrops(back)).toEqual({
    rows: [],
    dropped: [["m:assistant-4000", "m:e3"]],
  });
  expect(translator.branchLeaf(endsAt(["e2"]))).toEqual([]);
  expect(resyncs).toEqual([]);

  // The next prompt hangs under the new leaf: no move of its own.
  const next = translator.host({
    t: "entry",
    entry: branchEntry("e5", "e2", "user", "sqlite", 5_000),
  });
  expect(rowsAndDrops(next)).toEqual({ rows: ["m:e5"], dropped: [] });

  // Every row goes with a rewind to the first message.
  expect(
    rowsAndDrops(translator.branchLeaf(endsAt([null], ["e5"]))).dropped,
  ).toEqual([["m:assistant-2000", "m:e1", "m:e5"]]);
  translator.branchLeaf(endsAt(["e4"], ["e5"]));
  expect(resyncs).toEqual(["resync"]);
});

test("a snapshot shows the branch the bridge told of, not the one its last entry is on", () => {
  const { translator, snapshot } = twoTurns();
  // The host-agent restarted: the bridge connects before the room.
  expect(translator.branchLeaf(endsAt(["e2"]))).toEqual([]);
  expect(rowsAndDrops(snapshot())).toEqual({
    rows: ["m:e1", "m:assistant-2000"],
    dropped: [["m:assistant-4000", "m:e3"]],
  });
  // Back onto the branch the snapshot left out.
  expect(rowsAndDrops(translator.branchLeaf(endsAt(["e4"]))).rows).toEqual([
    "m:e3",
    "m:assistant-4000",
  ]);
});

test("a move told before the room's own newest entry waits for that entry; one told after a later entry changes nothing", () => {
  const { translator, snapshot } = twoTurns();
  snapshot();
  // The bridge is faster than the room: the prompt it moved past comes yet.
  expect(translator.branchLeaf(endsAt(["e4"], ["e5"]))).toEqual([]);
  const moved = translator.host({
    t: "entry",
    entry: branchEntry("e5", "e4", "user", "and the docs", 5_000),
  });
  expect(rowsAndDrops(moved)).toEqual({ rows: ["m:e5"], dropped: [["m:e5"]] });
  // The room is faster: e6 came after the move and is on the branch.
  translator.host({
    t: "entry",
    entry: branchEntry("e6", "e2", "user", "sqlite", 6_000),
  });
  expect(translator.branchLeaf(endsAt(["e2"], ["e5"]))).toEqual([]);
});

test("a call whose card a move dropped brings no card back when its job reports", () => {
  const { translator, snapshot } = twoTurns();
  snapshot();
  const call = { toolCallId: "c1", toolName: "bash" };
  const job = (state: string) => ({
    content: [{ type: "text", text: "building" }],
    details: { async: { state, jobId: "j1", type: "bash" } },
  });
  translator.host({
    t: "event",
    event: { type: "tool_execution_start", ...call, args: { command: "make" } },
  });
  translator.host({
    t: "event",
    event: { type: "tool_execution_end", ...call, result: job("running") },
  });
  translator.host({
    t: "entry",
    entry: {
      ...branchEntry("e5", "e4", "assistant", "", 5_000),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
        timestamp: 5_000,
      },
    },
  });
  const report = {
    t: "event" as const,
    event: {
      type: "tool_execution_update",
      ...call,
      partialResult: job("running"),
    },
  };
  expect(rowsAndDrops(translator.host(report)).rows).toEqual(["t:c1"]);
  expect(
    rowsAndDrops(translator.branchLeaf(endsAt(["e4"], ["e5"]))).dropped[0],
  ).toContain("t:c1");
  expect(translator.host(report)).toEqual([]);
});

// A model turn that failed: omp tells a guest with the message's end
// (`stopReason`, `errorMessage`), then retries (`auto_retry_start`) or not.
const LIMIT = "429 usage limit reached";
const failedMessage = (timestamp: number, text = "") => ({
  role: "assistant",
  content: text === "" ? [] : [{ type: "text", text }],
  stopReason: "error",
  errorMessage: LIMIT,
  timestamp,
});
const hostFrame = (frame: unknown): CollabHostFrame =>
  CollabHostFrameSchema.parse(frame);
const eventFrame = (event: unknown) => hostFrame({ t: "event", event });
const entryFrame = (
  id: string,
  parentId: string | null,
  message: Record<string, unknown>,
) =>
  hostFrame({ t: "entry", entry: { type: "message", id, parentId, message } });
const userMessage = (text: string, timestamp: number) => ({
  role: "user",
  content: text,
  timestamp,
});
const errorRows = (frames: UplinkFrame[]) =>
  msgs(frames)
    .filter((m) => m.kind === "turn-error")
    .map(({ msgId, role, text, at }) => ({ msgId, role, text, at }));
const limitRow = (timestamp: number) => ({
  msgId: `assistant-${timestamp}:error`,
  role: "system",
  text: LIMIT,
  at: timestamp,
});

test("a failed turn shows its error once the run ends, before the idle wait", () => {
  const translator = new CollabTranslator("s");
  translator.host(eventFrame({ type: "agent_start" }));
  expect(
    errorRows(
      translator.host(
        eventFrame({ type: "message_end", message: failedMessage(1000) }),
      ),
    ),
  ).toEqual([]);
  const out = translator.host(
    eventFrame({ type: "agent_end", isTerminal: true }),
  );
  expect(errorRows(out)).toEqual([limitRow(1000)]);
  expect(out.findIndex((f) => f.t === "msg")).toBeLessThan(
    out.findIndex((f) => f.t === "attention"),
  );
});

test("a failed turn omp retries shows no error unless the retry is given up", () => {
  const translator = new CollabTranslator("s");
  const run = (...events: unknown[]) =>
    errorRows(events.flatMap((event) => translator.host(eventFrame(event))));
  const retried = [
    { type: "message_end", message: failedMessage(1000) },
    { type: "auto_retry_start" },
    { type: "agent_end", isTerminal: false },
  ];
  expect(
    run(
      ...retried,
      {
        type: "message_end",
        message: { role: "assistant", content: "done", timestamp: 2000 },
      },
      { type: "auto_retry_end", success: true },
      { type: "agent_end", isTerminal: true },
    ),
  ).toEqual([]);
  // Stopped while it waits to retry: no later message says what was wrong.
  expect(
    run(
      ...retried,
      { type: "auto_retry_end", success: false },
      { type: "agent_end", isTerminal: true },
    ),
  ).toEqual([limitRow(1000)]);
});

test("a queued prompt that starts right after a failure keeps both errors, each below its prompt", () => {
  const translator = new CollabTranslator("s");
  translator.host({ t: "snapshot-chunk", final: true, entries: [] });
  // omp drains its queue without ending the run in between.
  const out = [
    entryFrame("u1", null, userMessage("first", 1000)),
    eventFrame({ type: "message_end", message: failedMessage(1100) }),
    entryFrame("e1", "u1", failedMessage(1100)),
    entryFrame("u2", "e1", userMessage("second", 1200)),
    eventFrame({ type: "message_end", message: failedMessage(1300) }),
    entryFrame("e2", "u2", failedMessage(1300)),
    eventFrame({ type: "agent_end", isTerminal: true }),
  ].flatMap((frame) => translator.host(frame));
  expect(msgs(out).map((m) => m.msgId)).toEqual([
    "u1",
    "assistant-1100:error",
    "u2",
    "assistant-1300:error",
  ]);
});

test("a snapshot shows the error of a turn nothing followed, under its live row's id", () => {
  const snapshot = (...messages: Record<string, unknown>[]) =>
    errorRows(
      new CollabTranslator("s").host(
        hostFrame({
          t: "snapshot-chunk",
          final: true,
          entries: messages.map((message, i) => ({
            type: "message",
            id: `m${i}`,
            parentId: i === 0 ? null : `m${i - 1}`,
            message,
          })),
        }),
      ),
    );
  const ask = userMessage("go", 900);
  expect(snapshot(ask, failedMessage(1000))).toEqual([limitRow(1000)]);
  expect(
    snapshot(ask, failedMessage(1000), userMessage("again", 1100), {
      role: "assistant",
      content: "done",
      timestamp: 1200,
    }),
  ).toEqual([limitRow(1000)]);
  // omp went on by itself, or says it retried.
  expect(
    snapshot(ask, failedMessage(1000), {
      role: "assistant",
      content: "done",
      timestamp: 1100,
    }),
  ).toEqual([]);
  expect(
    snapshot(ask, {
      ...failedMessage(1000),
      retryRecovery: { status: "recovered" },
    }),
  ).toEqual([]);
});

test("a rewind drops a failed turn's error with its prompt, also a refusal's, which omp keeps no entry of", () => {
  const translator = new CollabTranslator("s");
  translator.host({ t: "snapshot-chunk", final: true, entries: [] });
  for (const frame of [
    entryFrame("u1", null, userMessage("first", 1000)),
    entryFrame("a1", "u1", {
      role: "assistant",
      content: "ok",
      timestamp: 1100,
    }),
    entryFrame("u2", "a1", userMessage("second", 1200)),
    eventFrame({ type: "message_end", message: failedMessage(1300) }),
    eventFrame({ type: "agent_end", isTerminal: true }),
  ])
    translator.host(frame);
  const [moved] = translator.host(
    entryFrame("u3", "a1", userMessage("other", 1400)),
  );
  expect(moved).toEqual({
    t: "transcriptRewound",
    sessionId: "s",
    dropped: ["m:u2", "m:assistant-1300:error"],
  });
});

test("a subagent's transcript shows its last error once it no longer runs", () => {
  const translator = new CollabTranslator("s");
  const entry = {
    type: "message",
    id: "e1",
    parentId: null,
    message: failedMessage(1000),
  };
  expect(errorRows(translator.transcriptRows([entry], true))).toEqual([]);
  expect(errorRows(translator.transcriptRows([], false))).toEqual([
    limitRow(1000),
  ]);
});

/** Session entries as one branch, each a child of the one before. */
const chain = (...entries: Record<string, unknown>[]) =>
  entries.map((entry, i) => ({
    id: `m${i}`,
    parentId: i === 0 ? null : `m${i - 1}`,
    type: "message",
    ...entry,
  }));
const snapshotOf = (...entries: Record<string, unknown>[]) =>
  hostFrame({ t: "snapshot-chunk", final: true, entries: chain(...entries) });
const replyMessage = (text: string, timestamp: number, extra = {}) => ({
  role: "assistant",
  content: text === "" ? [] : [{ type: "text", text }],
  stopReason: "stop",
  timestamp,
  ...extra,
});
const drops = (frames: UplinkFrame[]) =>
  frames.flatMap((f) => (f.t === "transcriptRewound" ? f.dropped : []));

test("what the user did at the desk, and an entry in an unknown shape, cost no other row of their snapshot chunk", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  const frames = translator.host(
    snapshotOf(
      { message: { role: "fileMention", files: [], timestamp: 1 } },
      { message: userMessage("read it", 2) },
      { message: replyMessage("ok", 3) },
      { message: { role: "assistant", content: 5, timestamp: 4 } },
      { message: { role: "bashExecution", command: "ls", output: "a" } },
      { message: { role: "pythonExecution", code: "1", output: "1" } },
    ),
  );
  expect(msgs(frames).map((m) => [m.role, m.text])).toEqual([
    ["user", "read it"],
    ["assistant", "ok"],
  ]);
  // A command typed at the desk ends no wait on the user.
  expect(frames.at(-1)).toMatchObject({ t: "attention", restored: true });
});

test("a live entry in an unknown shape keeps its place in the tree: what follows it is no move, and a rewind past it still is", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  translator.host(snapshotOf({ message: userMessage("first", 1) }));
  const live = (
    id: string,
    parentId: string,
    message: Record<string, unknown>,
  ) => drops(translator.host(entryFrame(id, parentId, message)));
  live("x", "m0", { role: "assistant", content: 5, timestamp: 2 });
  live("d", "x", { role: "bashExecution", command: "ls", output: "" });
  expect(live("u2", "d", userMessage("second", 3))).toEqual([]);
  expect(live("u3", "m0", userMessage("other", 4))).toEqual(["m:u2"]);
});

const asyncResult = (...jobs: Record<string, unknown>[]) => ({
  type: "custom_message",
  customType: "async-result",
  content: "Background job completed",
  display: true,
  details: { jobs },
});

test("a background job's notice says when one of its jobs failed or was cancelled", () => {
  const outcome = (...statuses: string[]) =>
    msgs(
      new CollabTranslator("s").host(
        snapshotOf(
          asyncResult(
            ...statuses.map((status, i) => ({ jobId: `${i}`, status })),
          ),
        ),
      ),
    )[0]?.outcome;
  expect(outcome("completed", "cancelled", "failed")).toBe("failed");
  expect(outcome("completed", "cancelled")).toBe("cancelled");
  expect(outcome("completed")).toBeUndefined();
});

/** A backgrounded `bash` call and the result it returned with. */
const backgrounded = (callId: string, jobId: string, at = 1000) => [
  {
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: callId,
          name: "bash",
          arguments: { command: "make" },
        },
      ],
      stopReason: "toolUse",
      timestamp: at,
    },
  },
  {
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "Backgrounded" }],
      details: { async: { state: "running", jobId, type: "bash" } },
      timestamp: at,
    },
  },
];
/** Each call's status as the last of `frames` about it left it. */
const cardStatus = (frames: UplinkFrame[]) =>
  Object.fromEntries(tools(frames).map((f) => [f.callId, f.status]));

test("a snapshot ends a backgrounded call's card the way its job ended", () => {
  const status = (...after: Record<string, unknown>[]) => {
    const translator = new CollabTranslator("s");
    translator.host(welcome(false));
    return cardStatus(
      translator.host(snapshotOf(...backgrounded("c1", "make"), ...after)),
    ).c1;
  };
  expect(status(asyncResult({ jobId: "make", status: "failed" }))).toBe(
    "error",
  );
  expect(status(asyncResult({ jobId: "make", status: "completed" }))).toBe(
    "done",
  );
  // A call that waited for the job, or stopped it, tells it instead.
  const told = (details: Record<string, unknown>) => ({
    message: {
      role: "toolResult",
      toolCallId: "w1",
      toolName: "wait",
      content: [],
      details,
    },
  });
  expect(status(told({ jobs: [{ id: "make", status: "failed" }] }))).toBe(
    "error",
  );
  expect(
    status(told({ cancelled: [{ id: "make", status: "cancelled" }] })),
  ).toBe("cancelled");
  // Nothing tells, and the session is at rest: no job lives on in it.
  expect(status()).toBe("interrupted");
  expect(status(asyncResult({ jobId: "other", status: "failed" }))).toBe(
    "interrupted",
  );
});

test("a job a later omp reused the id of ends its own call's card only", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  expect(
    cardStatus(
      translator.host(
        snapshotOf(
          ...backgrounded("old", "make"),
          ...backgrounded("new", "make", 2000),
          asyncResult({ jobId: "make", status: "completed" }),
        ),
      ),
    ),
  ).toEqual({ old: "interrupted", new: "done" });
});

test("a call whose job can still run stays running in a snapshot until the job or the run ends", () => {
  const join = (createdAt: number) => {
    const translator = new CollabTranslator("s");
    translator.host(
      hostFrame({
        ...welcome(false),
        agents: [{ ...mainAgent, createdAt }],
      }),
    );
    const frames = translator.host(snapshotOf(...backgrounded("c1", "make")));
    return { translator, status: cardStatus(frames).c1 };
  };
  const { translator, status } = join(500);
  expect(status).toBe("running");
  // The job reports on, then fails: its result comes as the next entry.
  expect(
    cardStatus(
      translator.host(
        hostFrame({
          t: "entry",
          entry: {
            ...asyncResult({ jobId: "make", status: "failed" }),
            id: "r",
            parentId: "m1",
          },
        }),
      ),
    ),
  ).toEqual({ c1: "error" });

  const waiting = join(500).translator;
  expect(
    cardStatus(
      waiting.host(eventFrame({ type: "agent_end", isTerminal: true })),
    ),
  ).toEqual({ c1: "interrupted" });
  // The omp that started the job is gone; another runs the session now.
  expect(join(5000).status).toBe("interrupted");
});

test("a task whose agents all rest shows as cut off in an idle session's snapshot, not as running for good", () => {
  const status = (agentStatus: string) => {
    const translator = new CollabTranslator("s");
    translator.host(
      hostFrame({
        ...welcome(false),
        agents: [mainAgent, { ...explore, status: agentStatus }],
      }),
    );
    const [call, result] = backgrounded("t1", "MapUpload");
    const task = { message: { ...result?.message, toolName: "task" } };
    const frames = translator.host(
      snapshotOf(
        {
          message: {
            ...call?.message,
            content: [{ type: "toolCall", id: "t1", name: "task" }],
          },
        },
        task,
      ),
    );
    return cardStatus(frames).t1;
  };
  expect(status("running")).toBe("running");
  expect(status("parked")).toBe("interrupted");
});

test("a rejoin keeps the card a background job left live, though the history holds only its start", () => {
  const { host, event } = toolFeed();
  event("tool_execution_start", "c1", {
    toolName: "bash",
    args: { command: "make" },
  });
  event("tool_execution_end", "c1", {
    toolName: "bash",
    result: jobFrame("Backgrounded", "running"),
  });
  event("tool_execution_update", "c1", {
    partialResult: jobFrame("2 errors", "failed"),
  });
  host(welcome(true));
  expect(host(snapshotOf(...backgrounded("c1", "bg-1"))).at(-1)).toMatchObject({
    callId: "c1",
    status: "error",
    preview: "make\n\n2 errors",
  });
});

test("a batched task's card ends once all its agents did, failed when one failed", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(true));
  const [call, result] = backgrounded("t1", "A");
  const batch = {
    message: {
      ...result?.message,
      toolName: "task",
      details: {
        async: { state: "running", jobId: "A", jobIds: ["A", "B"] },
      },
    },
  };
  const joined = translator.host(
    snapshotOf(
      { ...call },
      batch,
      asyncResult({ jobId: "A", status: "failed" }),
    ),
  );
  expect(cardStatus(joined)).toEqual({ t1: "running" });
  expect(
    cardStatus(
      translator.host(
        hostFrame({
          t: "entry",
          entry: {
            ...asyncResult({ jobId: "B", status: "completed" }),
            id: "b",
            parentId: "m2",
          },
        }),
      ),
    ),
  ).toEqual({ t1: "error" });
});

test("a call that returned with its job failed already ends as an error", () => {
  const { event } = toolFeed();
  event("tool_execution_start", "t", { toolName: "task", args: {} });
  expect(
    event("tool_execution_end", "t", {
      toolName: "task",
      isError: false,
      result: jobFrame("Agent failed", "failed"),
    }),
  ).toMatchObject([{ status: "error" }]);
});

test("a subagent's row says how its last run ended while it rests, and forgets it once it runs again", () => {
  const translator = new CollabTranslator("s");
  const row = (frames: UplinkFrame[]) =>
    frames.flatMap((f) => (f.t === "agents" ? f.agents : [])).at(-1);
  const list = (status: string) =>
    row(
      translator.host(
        hostFrame({
          t: "agents",
          agents: [mainAgent, { ...explore, status }],
        }),
      ),
    );
  const lifecycle = (status: string) =>
    translator.host(
      hostFrame({
        t: "bus",
        channel: "task:subagent:lifecycle",
        data: { id: "MapUpload", agent: "explore", index: 0, status },
      }),
    );
  list("running");
  translator.host(progress({ lastIntent: "Reading" }));
  lifecycle("failed");
  // A report that was still under way changes nothing.
  translator.host(progress({ lastIntent: "Reading" }));
  expect(list("idle")).toMatchObject({ status: "idle", outcome: "failed" });
  expect(list("parked")?.outcome).toBe("failed");

  lifecycle("started");
  expect(list("running")).not.toHaveProperty("outcome");
  lifecycle("aborted");
  expect(list("idle")?.outcome).toBe("aborted");
  // Its next run started while the guest was away, and completed.
  expect(list("running")).not.toHaveProperty("outcome");
  expect(list("idle")).not.toHaveProperty("outcome");
});

test("a subagent waiting to retry says on what and until when, not what it did before", () => {
  let now = 10_000;
  const translator = new CollabTranslator(
    "s",
    () => {},
    () => now,
  );
  const row = (frame: CollabHostFrame) =>
    translator
      .host(frame)
      .flatMap((f) => (f.t === "agents" ? f.agents : []))
      .at(-1);
  translator.host(hostFrame({ t: "agents", agents: [mainAgent, explore] }));
  const retryState = {
    attempt: 1,
    maxAttempts: 3,
    delayMs: 5000,
    errorMessage: "429 usage limit reached",
    startedAtMs: 9000,
  };
  const waiting = row(progress({ lastIntent: "Reading", retryState }));
  expect(waiting).toMatchObject({
    retryReason: "Usage limit reached (429)",
    retryUntil: 14_000,
  });
  expect(waiting).not.toHaveProperty("activity");
  // The request is out again: it works, though omp names the retry until the
  // answer is whole.
  now = 14_500;
  const again = row(progress({ lastIntent: "Reading", retryState, tokens: 9 }));
  expect(again).toMatchObject({ activity: "Reading" });
  expect(again).not.toHaveProperty("retryUntil");
});

test("a retry tells at once what failed and when it goes again, until the request is out", () => {
  const now = 1000;
  const translator = new CollabTranslator(
    "s",
    () => {},
    () => now,
  );
  const footer = (frame: CollabHostFrame) => {
    const state = states(translator.host(frame)).at(-1);
    return state && [state.busy, state.busyReason, state.busyUntil];
  };
  const retry = {
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 60_000,
    errorMessage: "429 usage limit reached",
  };
  const waiting = ["retrying", "Usage limit reached (429)", 61_000];
  const state = (isRetrying: boolean) =>
    footer(hostFrame({ t: "state", state: { isStreaming: true, isRetrying } }));
  footer(eventFrame({ type: "agent_start" }));
  expect(footer(eventFrame(retry))).toEqual(waiting);
  expect(footer(eventFrame({ type: "agent_end", isTerminal: false }))).toEqual(
    waiting,
  );
  expect(state(true)).toEqual(waiting);
  // A short cut of the room's link loses nothing of it.
  expect(
    footer(
      hostFrame({
        ...welcome(false),
        state: { isStreaming: false, isRetrying: true },
      }),
    ),
  ).toEqual(waiting);
  // The request is out: still a retry, but it waits for nothing.
  expect(footer(eventFrame({ type: "agent_start" }))).toEqual([
    "retrying",
    undefined,
    undefined,
  ]);
  footer(eventFrame(retry));
  expect(
    footer(eventFrame({ type: "auto_retry_end", success: false })),
  ).toEqual([undefined, undefined, undefined]);
  footer(eventFrame(retry));
  expect(state(false)).toEqual([undefined, undefined, undefined]);
});

/** The rows of omp's own messages among `frames`. */
const notices = (frames: UplinkFrame[]) =>
  msgs(frames)
    .filter((m) => m.kind?.startsWith("omp-"))
    .map((m) => [m.kind, m.text]);

test("omp's own errors and warnings show as rows, the ones that stopped something as errors; the rest stays at the desk", () => {
  const translator = new CollabTranslator("s");
  const shown = (level: string, message: string, source?: string) =>
    notices(
      translator.host(eventFrame({ type: "notice", level, message, source })),
    )[0]?.[0];
  for (const [level, message, source, kind] of [
    [
      "error",
      "Cost cap reached: this session spent $5",
      "cost-gate",
      "omp-error",
    ],
    ["warning", "This session spent $4 of its $5", "cost-gate", "omp-warning"],
    ["error", "Scheduled prompt #2 failed: busy", "schedule", "omp-error"],
    ["warning", "Post-turn maintenance failed: x", "agent-end", "omp-error"],
    [
      "warning",
      "Compaction freed too little context to make progress — pausing automatic maintenance to avoid a compaction loop.",
      "compaction",
      "omp-error",
    ],
    [
      "warning",
      "remote compaction failed (x); trying the next preferred method",
      "compaction",
      "omp-warning",
    ],
    [
      "warning",
      "Prompt too large to share; answer on the host terminal.",
      "collab",
      "omp-error",
    ],
    [
      "warning",
      "Host entry omitted: too large to replicate (message).",
      "collab",
      "omp-warning",
    ],
    [
      "warning",
      "omp-remote fell too far behind and was dropped; they can rejoin",
      "collab",
      undefined,
    ],
    ["info", "omp-remote joined the collab session", "collab", undefined],
    // The reply's own row says it.
    [
      "warning",
      "Response hit the a/b output limit (32000 tokens) and was truncated.",
      "compaction",
      undefined,
    ],
    ["error", "Failed to apply tool settings: x", undefined, "omp-warning"],
    ["warning", "Unknown secret reference", undefined, undefined],
    ["warning", "Prewalk not armed: x.", "prewalk", undefined],
  ] as const)
    expect([message, shown(level, message, source)]).toEqual([message, kind]);
});

test("a failed automatic compaction shows once, one that had nothing to do or was stopped not at all", () => {
  const translator = new CollabTranslator("s");
  const run = (...events: Record<string, unknown>[]) =>
    notices(events.flatMap((event) => translator.host(eventFrame(event))));
  const end = { type: "auto_compaction_end", aborted: false, willRetry: false };
  const errorMessage = "Context overflow recovery failed: no model";
  expect(run({ ...end, errorMessage })).toEqual([["omp-error", errorMessage]]);
  expect(run({ ...end, errorMessage: "disk full" })).toEqual([
    ["omp-warning", "Compaction failed: disk full"],
  ]);
  // omp's notice said it a moment before.
  const text = "remote compaction would not reduce context; trying the next.";
  expect(
    run(
      { type: "notice", level: "warning", message: text, source: "compaction" },
      { ...end, errorMessage: text },
    ),
  ).toEqual([["omp-warning", text]]);
  expect(run({ ...end, errorMessage, skipped: true })).toEqual([]);
  expect(run({ ...end, errorMessage, aborted: true })).toEqual([]);
  expect(run(end)).toEqual([]);
});

test("a run the cost cap stops says so once; a prompt it refuses to start says so at once", () => {
  const cap = "Cost cap reached: this session spent $5.00 of its $5.00 cap.";
  const notice = {
    type: "notice",
    level: "error",
    message: cap,
    source: "cost-gate",
  };
  const translator = new CollabTranslator("s");
  const run = (...events: Record<string, unknown>[]) =>
    msgs(events.flatMap((event) => translator.host(eventFrame(event)))).filter(
      (m) => m.text === cap,
    );
  const end = { type: "agent_end", isTerminal: true };
  // The turn it cut off ends on the same words, which a snapshot has too.
  expect(
    run(
      { type: "agent_start" },
      notice,
      {
        type: "message_end",
        message: replyMessage("", 1000, {
          stopReason: "aborted",
          errorMessage: cap,
        }),
      },
      end,
    ).map((m) => m.kind),
  ).toEqual(["turn-error"]);
  expect(run({ type: "agent_start" }, notice, end).map((m) => m.kind)).toEqual([
    "omp-error",
  ]);
  expect(run(notice).map((m) => m.kind)).toEqual(["omp-error"]);
});

test("omp's own messages keep their rows apart and leave with the prompt they followed", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  translator.host(
    snapshotOf(
      { message: userMessage("first", 1) },
      { message: replyMessage("ok", 2) },
      { message: userMessage("second", 3) },
      { message: replyMessage("half", 4) },
    ),
  );
  const failed = eventFrame({
    type: "notice",
    level: "error",
    message: "Scheduled prompt #2 failed: busy",
    source: "schedule",
  });
  const ids = msgs([
    ...translator.host(failed),
    ...translator.host(failed),
  ]).map((m) => `m:${m.msgId}`);
  expect(new Set(ids).size).toBe(2);
  // omp drops a reply it could not use from the branch: they stay.
  const kept = translator.host(entryFrame("u3", "m2", userMessage("go", 5)));
  expect(drops(kept)).toEqual(["m:assistant-4"]);
  const moved = translator.host(entryFrame("u4", "m1", userMessage("no", 6)));
  expect(drops(moved)).toEqual(expect.arrayContaining(ids));
});

test("a run that gives up on empty replies says why, also after the next prompt", () => {
  const translator = new CollabTranslator("s");
  translator.host(welcome(false));
  translator.host(snapshotOf({ message: userMessage("go", 900) }));
  const finalError = "Assistant returned empty stop after retry cap";
  const empty = replyMessage("", 1000);
  const run = (error: string) =>
    [
      eventFrame({ type: "agent_start" }),
      eventFrame({ type: "message_end", message: empty }),
      entryFrame("e1", "m0", empty),
      eventFrame({ type: "auto_retry_end", success: false, finalError: error }),
      eventFrame({ type: "agent_end", isTerminal: true }),
    ].flatMap((frame) => translator.host(frame));
  expect(errorRows(run(finalError)).map((row) => row.text)).toEqual([
    finalError,
  ]);
  // omp dropped the empty reply from its branch.
  expect(
    drops(translator.host(entryFrame("u2", "m0", userMessage("again", 1100)))),
  ).not.toContain("m:assistant-1000:error");
  expect(errorRows(run("Retry cancelled"))).toEqual([]);
});

test("a reply cut off at the output limit says so below it, live and in a snapshot, unless omp went on", () => {
  const cut = replyMessage("half an ans", 1000, { stopReason: "length" });
  const cutRows = (frames: UplinkFrame[]) =>
    msgs(frames)
      .filter((m) => m.kind === "reply-cut")
      .map((m) => [m.msgId, m.role, m.at]);
  const row = ["assistant-1000:cut", "system", 1000];
  const live = () => {
    const translator = new CollabTranslator("s");
    translator.host(welcome(false));
    translator.host(snapshotOf({ message: userMessage("go", 900) }));
    const send = (...frames: CollabHostFrame[]) =>
      frames.flatMap((frame) => translator.host(frame));
    const first = send(
      eventFrame({ type: "agent_start" }),
      eventFrame({ type: "message_end", message: cut }),
      entryFrame("a1", "m0", cut),
    );
    expect(cutRows(first)).toEqual([]);
    return send;
  };
  const end = eventFrame({ type: "agent_end", isTerminal: true });
  const send = live();
  expect(cutRows(send(end))).toEqual([row]);
  // It leaves with its reply on a rewind.
  expect(
    drops(send(entryFrame("u2", "m0", userMessage("other", 1200)))),
  ).toContain("m:assistant-1000:cut");

  const next = replyMessage("the rest", 1100);
  expect(
    cutRows(
      live()(
        eventFrame({ type: "message_start", message: next }),
        eventFrame({ type: "message_end", message: next }),
        end,
      ),
    ),
  ).toEqual([]);

  const stored = (...after: Record<string, unknown>[]) =>
    cutRows(
      new CollabTranslator("s").host(
        snapshotOf(
          { message: userMessage("go", 900) },
          { message: cut },
          ...after,
        ),
      ),
    );
  expect(stored()).toEqual([row]);
  expect(stored({ message: userMessage("go on", 1200) })).toEqual([row]);
  // A background job's result starts a turn of its own.
  expect(
    stored(asyncResult({ jobId: "x", status: "completed" }), {
      message: next,
    }),
  ).toEqual([row]);
  expect(stored({ message: next })).toEqual([]);
});

test("a session whose omp died at work ends unexpectedly, its jobs cut off; one at rest, never run or said goodbye does not", () => {
  const room = (isStreaming: boolean) => {
    const translator = new CollabTranslator("s");
    translator.host(
      hostFrame({
        ...welcome(isStreaming),
        agents: [mainAgent],
      }),
    );
    translator.host(snapshotOf({ message: replyMessage("ok", 2000) }));
    return translator;
  };
  const crash = { t: "bye", sessionId: "s", unexpected: true } as const;
  expect(room(true).processGone()).toEqual([crash]);
  // It waits on a background job of its own, or to go on.
  const pausing = room(true);
  pausing.host(eventFrame(paused));
  pausing.host(hostFrame({ t: "state", state: { isStreaming: false } }));
  expect(pausing.processGone()).toEqual([crash]);
  const retrying = room(false);
  retrying.host(
    hostFrame({ t: "state", state: { isStreaming: false, isRetrying: true } }),
  );
  expect(retrying.processGone()).toEqual([crash]);

  // Its window closed while it is at rest: before a run, and after one.
  const idle = room(false);
  expect(idle.processGone()).toEqual([]);
  for (const event of [
    { type: "agent_start" },
    paused,
    { type: "agent_start" },
    ended,
  ])
    idle.host(eventFrame(event));
  idle.host(hostFrame({ t: "state", state: { isStreaming: false } }));
  expect(idle.processGone()).toEqual([]);
  // The run it waited in ended while the guest was away.
  const away = room(true);
  away.host(eventFrame(paused));
  away.host(hostFrame({ ...welcome(false), agents: [mainAgent] }));
  away.host(snapshotOf({ message: replyMessage("ok", 2000) }));
  expect(away.processGone()).toEqual([]);
  const left = room(true);
  left.host({ t: "bye", reason: "exit" });
  expect(left.processGone()).toEqual([]);

  const working = room(true);
  for (const event of [
    { type: "tool_execution_start", args: { command: "make" } },
    { type: "tool_execution_end", result: jobFrame("Started", "running") },
  ])
    working.host(eventFrame({ ...event, toolCallId: "b", toolName: "bash" }));
  expect(working.processGone()).toMatchObject([
    { t: "tool", callId: "b", status: "interrupted" },
    crash,
  ]);
});

test("a session found waiting on its own work counts as at work until its /clear", () => {
  const waiting = () => {
    const translator = new CollabTranslator("s");
    translator.host(
      hostFrame({ ...welcome(false), agents: [mainAgent, explore] }),
    );
    translator.host(snapshotOf({ message: replyMessage("ok", 2000) }));
    return translator;
  };
  const crash = { t: "bye", sessionId: "s", unexpected: true } as const;
  expect(waiting().processGone()).toEqual([crash]);
  // A clear from before that reply is not of this run.
  const later = waiting();
  later.cleared(1000);
  expect(later.processGone()).toEqual([crash]);
  const cleared = waiting();
  cleared.cleared(3000);
  expect(cleared.processGone()).toEqual([]);
});

test("a subagent's transcript shows its background job running while it works, then how it ended", () => {
  const translator = new CollabTranslator("s");
  const entries = (...list: Record<string, unknown>[]) =>
    list.map((entry) => ({ type: "message", ...entry }));
  const read = (list: { type: string }[], running: boolean) =>
    cardStatus(translator.transcriptRows(list, running));
  expect(read(entries(...backgrounded("c1", "make")), true)).toEqual({
    c1: "running",
  });
  expect(read([], false)).toEqual({ c1: "interrupted" });
  expect(
    read([asyncResult({ jobId: "make", status: "failed" })], true),
  ).toEqual({ c1: "error" });
});
