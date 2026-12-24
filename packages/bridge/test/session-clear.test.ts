import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type {
  ClientMessage,
  Scheduler,
  SessionMeta,
  UplinkFrame,
} from "@omp-remote/protocol";
import { resolveIpcToken } from "@omp-remote/protocol/ipc";
import { AgentService } from "../../agent/src/service";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

/** The state dir the bridge reads its IPC token from, and that token. */
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-clear-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let svc: AgentService | undefined;
const shutdowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Bridges hang up first: the agent's IPC close waits for its connections.
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  await svc?.stop();
  svc = undefined;
  setSystemTime();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function ipcAddr(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\omp-remote-clear-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-clear-${Math.random().toString(36).slice(2)}.sock`,
      );
}

/** No Collab room goes missing in these tests; its grace never runs out. */
const noTimers: Scheduler = {
  setTimer: () => () => {},
  setInterval: () => () => {},
};

const meta: SessionMeta = {
  id: "s1",
  cwd: join(tmpdir(), "project"),
  project: "project",
  model: "m",
  title: "Clear test",
  pid: process.pid,
  startedAt: 0,
};

const message = (role: string, text: string, timestamp: number) => ({
  type: "message",
  message: { role, content: [{ type: "text", text }], timestamp },
});
/** omp's `/clear` marker on the branch, written at `at`. */
const boundary = (at: number) => ({
  type: "reset_boundary",
  id: `b${at}`,
  parentId: null,
  timestamp: new Date(at).toISOString(),
});

/** Load the bridge against a fake idle omp session whose branch is `branch`
 *  as it is at each read. */
function loadBridge(mode: "feed" | "collab", path: string, branch: unknown[]) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => "Clear test",
    getThinkingLevel: () => "high",
    getServiceTiers: () => ({}),
    setServiceTier: noop,
    setThinkingLevel: noop,
    setModel: async () => true,
    sendUserMessage: noop,
  };
  const model = { id: "m", provider: "p", name: "M" };
  let percent = 40;
  const ctx = {
    cwd: meta.cwd,
    hasUI: true,
    sessionManager: {
      getSessionId: () => meta.id,
      getSessionFile: () => undefined,
      getHeader: () => null,
      getBranch: () => branch,
    },
    models: { current: () => model, list: () => [model], resolve: noop },
    isIdle: () => true,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => ({
      percent,
      tokens: percent * 2_000,
      contextWindow: 200_000,
    }),
    getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
    setInterval: () => 0,
    clearTimer: noop,
  };
  // Test fake: only the slice of omp's extension API the bridge touches. No
  // omp exports here, so the session lists no commands.
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  const fire = async (name: string, event: unknown = {}): Promise<void> => {
    // Test fake: the bridge reads only the fields `ctx` defines above.
    const c = ctx as unknown as ExtensionContext;
    await Promise.all((handlers.get(name) ?? []).map((h) => h(event, c)));
  };
  shutdowns.push(() => fire("session_shutdown"));
  return {
    fire,
    /** omp's `/clear`: the boundary, an emptied context, then the event. */
    clear: async (at: number): Promise<void> => {
      branch.push(boundary(at));
      percent = 1;
      await fire("session_clear", { type: "session_clear" });
    },
  };
}

/** A started agent and every frame it sends its phones. */
async function startAgent(path: string) {
  const agent = new AgentService({ token, ipcPath: path, scheduler: noTimers });
  svc = agent;
  const sent: ClientMessage[] = [];
  const waiters: {
    match: (m: ClientMessage) => boolean;
    resolve: () => void;
  }[] = [];
  agent.subscribe((m) => {
    sent.push(m);
    for (const waiter of waiters.splice(0))
      if (waiter.match(m)) waiter.resolve();
      else waiters.push(waiter);
  });
  await agent.start();
  return {
    agent,
    sent,
    /** Resolves once a frame matching `match` is sent after this call. */
    next: (match: (m: ClientMessage) => boolean): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ match, resolve });
      return promise;
    },
  };
}

/** The replay a phone opening now gets, as row labels and other frame types. */
function replayed(agent: AgentService): string[] {
  return agent
    .replay()
    .filter(
      (m) =>
        m.t !== "replayStart" &&
        m.t !== "sessions" &&
        m.t !== "awayPolicy" &&
        m.t !== "replayEnd",
    )
    .map((m) =>
      m.t === "msg"
        ? `${m.role}: ${m.text}`
        : m.t === "tool"
          ? `tool ${m.callId}`
          : m.t === "transcriptCleared"
            ? `cleared ${m.at}`
            : m.t,
    );
}

const msg = (
  role: string,
  text: string,
  at: number,
  msgId = `${role}-${at}`,
): UplinkFrame => ({
  t: "msg",
  sessionId: meta.id,
  phase: "end",
  msgId,
  role,
  text,
  at,
});
const tool = (callId: string, at?: number): UplinkFrame => ({
  t: "tool",
  sessionId: meta.id,
  phase: "end",
  callId,
  name: "bash",
  status: "done",
  preview: "ok",
  title: callId,
  ...(at === undefined ? {} : { at }),
});

test("IPC feed: a /clear at the desk drops the session's rows for the phone and the replay, and the footer follows; later rows stay", async () => {
  const path = ipcAddr();
  setSystemTime(10_000);
  const { agent, sent, next } = await startAgent(path);
  const branch: unknown[] = [
    message("user", "old question", 1_000),
    message("assistant", "old answer", 2_000),
  ];
  const omp = loadBridge("feed", path, branch);
  const listed = next((m) => m.t === "modelCatalog");
  await omp.fire("session_start");
  await listed;
  expect(replayed(agent).filter((r) => r.includes(":"))).toEqual([
    "user: old question",
    "assistant: old answer",
  ]);

  setSystemTime(30_000);
  const cleared = next((m) => m.t === "state");
  await omp.clear(20_000);
  await cleared;
  expect(sent.filter((m) => m.t === "transcriptCleared")).toEqual([
    { t: "transcriptCleared", sessionId: meta.id, at: 20_000 },
  ]);
  // The footer's context use follows the emptied context.
  expect(sent.filter((m) => m.t === "state").at(-1)).toMatchObject({
    contextPct: 1,
  });
  expect(replayed(agent).filter((r) => r.includes(" "))).toEqual([
    "cleared 20000",
  ]);

  // The next prompt and its answer are the new conversation.
  const answered = next((m) => m.t === "msg" && m.role === "assistant");
  const newPrompt = {
    role: "user",
    content: [{ type: "text", text: "new question" }],
    timestamp: 31_000,
  };
  await omp.fire("message_end", { type: "message_end", message: newPrompt });
  await omp.fire("tool_execution_start", {
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "ls" },
  });
  await omp.fire("message_end", {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "new answer" }],
      timestamp: 32_000,
    },
  });
  await answered;
  expect(replayed(agent).filter((r) => r.includes(" "))).toEqual([
    "cleared 20000",
    "user: new question",
    "tool c1",
    "assistant: new answer",
  ]);
});

test("IPC feed: the footer says when omp compacts or retries, and drops the word at its end, at the run's end, or with a new turn", async () => {
  const path = ipcAddr();
  const { sent, next } = await startAgent(path);
  const omp = loadBridge("feed", path, []);
  const listed = next((m) => m.t === "modelCatalog");
  await omp.fire("session_start");
  await listed;
  const stateAfter = async (name: string, event: unknown = {}) => {
    const told = next((m) => m.t === "state");
    await omp.fire(name, event);
    await told;
    const last = sent.findLast((m) => m.t === "state");
    return last?.t === "state" ? last : undefined;
  };
  const busyAfter = async (name: string, event?: unknown) =>
    (await stateAfter(name, event))?.busy;
  setSystemTime(10_000);
  const retry = {
    attempt: 1,
    maxAttempts: 3,
    delayMs: 60_000,
    errorMessage: "529 overloaded_error: Overloaded",
  };
  expect(await busyAfter("auto_compaction_start")).toBe("compacting");
  expect(await busyAfter("auto_compaction_end")).toBeUndefined();
  expect(await busyAfter("auto_compaction_start")).toBe("compacting");
  expect(await busyAfter("turn_start")).toBeUndefined();
  // Why omp waits, and until when; once the request is out, only why.
  const waiting = {
    busy: "retrying",
    busyReason: "Provider overloaded (529)",
    busyUntil: 70_000,
  };
  expect(await stateAfter("auto_retry_start", retry)).toMatchObject(waiting);
  expect(await stateAfter("agent_end", { willContinue: true })).toMatchObject(
    waiting,
  );
  const sentAgain = await stateAfter("agent_start");
  expect(sentAgain?.busyReason).toBe(waiting.busyReason);
  expect(sentAgain).not.toHaveProperty("busyUntil");
  const over = await stateAfter("auto_retry_end", { success: true });
  expect(over).not.toHaveProperty("busy");
  expect(over).not.toHaveProperty("busyReason");
  expect(await busyAfter("auto_retry_start", retry)).toBe("retrying");
  expect(await busyAfter("agent_end")).toBeUndefined();
});

test("Collab: the prompt-control bridge names its session's last /clear on connect, so a restarted agent drops the snapshot rows from before it and keeps the rest", async () => {
  const path = ipcAddr();
  const { agent, sent, next } = await startAgent(path);
  // The agent's guest rejoined the room first: its snapshot carries the
  // whole session file, from before the clear and after it.
  const room = agent.registerCollabSession(meta, () => {});
  for (const frame of [
    msg("user", "old question", 1_000),
    tool("c1", 2_000),
    msg("assistant", "old answer", 3_000),
    msg("user", "new question", 6_000),
    tool("c2", 7_000),
  ])
    room.emit(frame);
  const branch: unknown[] = [
    message("user", "old question", 1_000),
    message("assistant", "old answer", 3_000),
    boundary(5_000),
    message("user", "new question", 6_000),
  ];
  const omp = loadBridge("collab", path, branch);
  const named = next((m) => m.t === "transcriptCleared");
  await omp.fire("session_start");
  await named;

  expect(sent.filter((m) => m.t === "transcriptCleared")).toEqual([
    { t: "transcriptCleared", sessionId: meta.id, at: 5_000 },
  ]);
  expect(replayed(agent).filter((r) => r.includes(" "))).toEqual([
    "cleared 5000",
    "user: new question",
    "tool c2",
  ]);
  room.close();
});

test("Collab: a live /clear drops the room's rows; a later snapshot's rows from before it, and late frames of a dropped card, stay away", async () => {
  const path = ipcAddr();
  const { agent, sent, next } = await startAgent(path);
  const room = agent.registerCollabSession(meta, () => {});
  room.emit(msg("user", "old question", 1_000));
  // A backgrounded call, first seen live: the host-agent dates it now.
  setSystemTime(2_000);
  room.emit(tool("bg"));
  room.emit(msg("assistant", "old answer", 3_000));
  const branch: unknown[] = [
    message("user", "old question", 1_000),
    message("assistant", "old answer", 3_000),
  ];
  const omp = loadBridge("collab", path, branch);
  const connected = next((m) => m.t === "modelCatalog");
  await omp.fire("session_start");
  await connected;

  const cleared = next((m) => m.t === "transcriptCleared");
  await omp.clear(5_000);
  await cleared;
  expect(replayed(agent).filter((r) => r.includes(" "))).toEqual([
    "cleared 5000",
  ]);

  // The room rotates: its new snapshot carries the old rows again; the
  // cancelled background call reports once more; then the new turn.
  const before = sent.length;
  setSystemTime(9_000);
  room.emit(msg("user", "old question", 1_000));
  room.emit(tool("bg"));
  room.emit(msg("assistant", "old answer", 3_000));
  room.emit(msg("user", "new question", 6_000));
  room.emit(tool("c2"));
  // The bridge names the same clear again (a reconnect): nothing changes.
  await omp.fire("session_clear", { type: "session_clear" });
  const settled = next((m) => m.t === "jobs");
  await omp.fire("agent_start");
  await settled;

  const relayed = sent
    .slice(before)
    .filter(
      (m) => m.t === "msg" || m.t === "tool" || m.t === "transcriptCleared",
    );
  expect(
    relayed.map((m) =>
      m.t === "msg" ? m.text : m.t === "tool" ? m.callId : m.t,
    ),
  ).toEqual(["new question", "c2"]);
  expect(replayed(agent).filter((r) => r.includes(" "))).toEqual([
    "cleared 5000",
    "user: new question",
    "tool c2",
  ]);
  room.close();
});

test("a turn that failed for good reaches the phone with its error, one omp retries does not", async () => {
  const path = ipcAddr();
  const { sent, next } = await startAgent(path);
  const omp = loadBridge("feed", path, []);
  const listed = next((m) => m.t === "state");
  await omp.fire("session_start");
  await listed;
  const reply = (timestamp: number, error?: string) => ({
    message: {
      role: "assistant",
      content: error === undefined ? [{ type: "text", text: "done" }] : [],
      stopReason: error === undefined ? "stop" : "error",
      errorMessage: error,
      timestamp,
    },
  });
  const user = (text: string, timestamp: number) => ({
    message: { role: "user", content: text, timestamp },
  });
  const settled = next((m) => m.t === "attention");
  await omp.fire("message_end", user("first", 1_000));
  await omp.fire("message_end", reply(1_100, "503 overloaded"));
  await omp.fire("auto_retry_start", { errorMessage: "429", delayMs: 1_000 });
  await omp.fire("agent_end", { willContinue: true });
  await omp.fire("message_end", reply(1_200, "429 usage limit reached"));
  await omp.fire("auto_retry_end", { success: false });
  // omp sends the queued prompt on without ending the run.
  await omp.fire("message_end", user("second", 1_300));
  await omp.fire("message_end", reply(1_400, "Refusal (bio)"));
  await omp.fire("agent_end", {});
  await settled;
  expect(
    sent.flatMap((m) =>
      m.t === "msg" ? [`${m.kind ?? m.role}: ${m.text}`] : [],
    ),
  ).toEqual([
    "user: first",
    "turn-error: 429 usage limit reached",
    "user: second",
    "turn-error: Refusal (bio)",
  ]);
});
