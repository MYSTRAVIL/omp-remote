/**
 * What happens to a session at the desk, or on the phone's End, and what the
 * phone hears of it: prompts taken back, dialogs only the desk shows, jobs
 * that ended, a session that does not close.
 */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentAwaits } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Mode = "feed" | "collab";

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-desk-side-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** The host-agent's end of the bridge's connection: every frame it sends. */
async function listen(mode: Mode) {
  const id = Math.random().toString(36).slice(2);
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-desk-side-${id}`
      : join(tmpdir(), `omp-remote-desk-side-${id}.sock`);
  const server = new IpcServer({ token });
  const seen: Frame[] = [];
  const waiters = new Set<() => void>();
  const conn = Promise.withResolvers<IpcConn>();
  server.onConnection((c) => {
    conn.resolve(c);
    c.onFrame((frame) => {
      seen.push(frame);
      if (frame.t === "hello" && mode === "collab")
        c.send({
          t: "promptControlReady",
          sessionId: frame.session.id,
          accepts: ["branchLeaf", "deskWait", "promptCache"],
        });
      for (const check of waiters) check();
    });
  });
  await server.listen(path);
  /** The first frame of type `t` that `match` accepts, seen or to come. */
  const next = <T extends Frame["t"]>(
    t: T,
    match: (f: Extract<Frame, { t: T }>) => boolean = () => true,
  ): Promise<Extract<Frame, { t: T }>> => {
    const { promise, resolve } =
      Promise.withResolvers<Extract<Frame, { t: T }>>();
    const is = (f: Frame): f is Extract<Frame, { t: T }> => f.t === t;
    const check = (): void => {
      const hit = seen.find((f) => is(f) && match(f));
      if (!hit || !is(hit)) return;
      waiters.delete(check);
      resolve(hit);
    };
    waiters.add(check);
    check();
    return promise;
  };
  return { path, seen, conn: conn.promise, next, close: () => server.close() };
}

/** One turn of the event loop. */
function tick(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

interface FakeMessage {
  role: string;
  content: string;
  timestamp: number;
}
interface FakeJob {
  id: string;
  type: string;
  label: string;
  status: string;
  startTime: number;
  endTime?: number;
}

/** The bridge in a fake omp whose queue, dialogs and jobs a test moves by
 *  hand. `older` is an omp that exports none of its own session. */
function loadBridge(path: string, mode: Mode, older = false) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  const queueListeners = new Set<() => void>();
  /** What omp was made to do, in order. */
  const calls: string[] = [];
  const omp = {
    busy: false,
    queue: [] as FakeMessage[],
    messages: [] as FakeMessage[],
    running: [] as FakeJob[],
    recent: [] as FakeJob[],
    /** Settles the stop of the session's work. */
    stops: Promise.resolve(),
    /** Whether a skill reaches the conversation. */
    takesSkills: true,
    /** What omp says of the prompt cache. */
    cache: undefined as object | undefined,
  };
  const timers = new Map<number, { run: () => void; ms: number }>();
  let nextTimer = 0;
  const manager = {
    getSessionId: () => "s1",
    getSessionFile: () => undefined,
    getHeader: () => ({}),
    getBranch: () => [],
    getEntries: () => [],
    getLeafId: () => null,
    getEntry: () => undefined,
  };
  const snapshot = (limit: number) => ({
    running: omp.running,
    recent: omp.recent
      .toSorted((a, b) => b.startTime - a.startTime)
      .slice(0, limit),
  });
  const awaits = new AgentAwaits();
  class AgentSession {
    readonly sessionManager = manager;
    readonly isCollabReplica = false;
    readonly isAborting = false;
    readonly isCompacting = false;
    readonly isSessionTransitioning = false;
    /** True for the whole turn of a prompt sent to an idle session. */
    get hasAdmittedSubmission(): boolean {
      return omp.busy;
    }
    readonly heldQueuedMessages = new Set<FakeMessage>();
    readonly agent = {
      peekUndeliveredQueuedMessages: () => [],
      peekSteeringQueue: () => omp.queue,
      peekFollowUpQueue: () => [],
      onQueueChange: (listener: () => void) => {
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
    };
    get messages(): FakeMessage[] {
      return omp.messages;
    }
    getAsyncJobSnapshot({ recentLimit = 5 } = {}) {
      return snapshot(recentLimit);
    }
    getPromptCacheStatus() {
      return omp.cache;
    }
    async abortForRewind(): Promise<void> {
      calls.push("stop");
      await omp.stops;
      omp.busy = false;
      omp.running = [];
      omp.queue = [];
    }
  }
  const session = new AgentSession();
  const setQueue = (queue: FakeMessage[]): void => {
    omp.queue = queue;
    for (const listener of queueListeners) listener();
  };
  const pi = {
    pi: older
      ? undefined
      : {
          AgentSession,
          MAIN_AGENT_ID: "Main",
          AgentRegistry: {
            global: () => ({
              get: (id: string) => (id === "Main" ? { session } : undefined),
              list: () => [{ id: "Main" }],
              awaits,
            }),
          },
        },
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getCommands: () => [],
    getSessionName: () => "Desk side",
    getThinkingLevel: () => "high",
    getServiceTiers: () => ({}),
    // omp queues a prompt sent to a session at work, and answers then.
    // An older one answers nothing.
    sendUserMessage: (content: string): Promise<void> | undefined => {
      calls.push(`prompt ${content}`);
      if (omp.busy)
        setQueue([
          ...omp.queue,
          { role: "user", content, timestamp: Date.now() },
        ]);
      return older ? undefined : Promise.resolve();
    },
  };
  const model = { id: "m", provider: "p", name: "M" };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    sessionManager: manager,
    models: { current: () => model, list: () => [model], resolve: noop },
    isIdle: () => !omp.busy,
    hasPendingMessages: () => omp.queue.length > 0,
    abort: () => calls.push("abort"),
    cancelAsyncJob: (id: string) => {
      calls.push(`cancel ${id}`);
      return true;
    },
    compact: async () => {},
    shutdown: () => calls.push("shutdown"),
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => snapshot(5),
    setInterval: (run: () => void, ms: number) => {
      timers.set(++nextTimer, { run, ms });
      return nextTimer;
    },
    setTimeout: (run: () => void, ms: number) => {
      const id = ++nextTimer;
      timers.set(id, {
        run: () => {
          timers.delete(id);
          run();
        },
        ms,
      });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
  const context = ctx as unknown as ExtensionContext;
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  const fire = async (name: string, event: unknown = {}): Promise<void> => {
    await Promise.all((handlers.get(name) ?? []).map((h) => h(event, context)));
  };
  return {
    omp,
    calls,
    fire,
    awaits,
    setQueue,
    /** Let `ms` pass: the clock moves, then what was due by then runs. */
    pass: (ms: number): void => {
      setSystemTime(Date.now() + ms);
      for (const timer of [...timers.values()]) if (timer.ms <= ms) timer.run();
    },
    /** omp takes the queue's first message into the conversation. */
    deliver: async (): Promise<void> => {
      const [message, ...rest] = omp.queue;
      if (!message) throw new Error("nothing is queued");
      setQueue(rest);
      omp.messages.push(message);
      await fire("message_end", { message });
    },
  };
}

async function connected(mode: Mode, older = false) {
  setSystemTime(1_000_000);
  const ipc = await listen(mode);
  const bridge = loadBridge(ipc.path, mode, older);
  // The bridge hangs up first: the server's close waits for it.
  cleanups.push(() => bridge.fire("session_shutdown"), ipc.close);
  await bridge.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("jobs");
  let marks = 0;
  return {
    ...ipc,
    ...bridge,
    conn,
    /** Hand omp a phone's prompt; resolves once omp has it. */
    prompt: async (clientId: string, text = clientId): Promise<void> => {
      conn.send({
        t: "prompt",
        sessionId: "s1",
        text,
        mode: "followUp",
        clientId,
      });
      while (!bridge.calls.includes(`prompt ${text}`)) await tick();
      // Its answer, and what the bridge does with it.
      await tick();
    },
    /** The prompts told as not delivered so far, by `clientId`. */
    refused: async (): Promise<(string | undefined)[]> => {
      // A frame sent after them has arrived, so they have.
      const mark = ++marks;
      bridge.omp.recent = [
        ...bridge.omp.recent,
        { ...job(`mark-${mark}`), status: "completed" },
      ];
      await bridge.fire("turn_end");
      await ipc.next(
        "jobs",
        (f) => f.ended?.some(({ id }) => id === `mark-${mark}`) === true,
      );
      return ipc.seen.flatMap((f) =>
        f.t === "controlError" && f.action === "prompt" ? [f.clientId] : [],
      );
    },
  };
}

const job = (id: string, startTime = 1): FakeJob => ({
  id,
  type: "bash",
  label: id,
  status: "running",
  startTime,
});

test.each(["feed", "collab"] as const)(
  "a queued prompt taken back at the desk while the run goes on is told as not delivered, and only that one (%s)",
  async (mode) => {
    const it = await connected(mode);
    it.omp.busy = true;
    await it.prompt("c1");
    await it.prompt("c2");
    // Alt+Up takes the last one back into the editor.
    it.setQueue(it.omp.queue.slice(0, 1));
    expect(await it.refused()).toEqual([]);
    it.pass(2_000);
    expect(await it.next("controlError")).toEqual({
      t: "controlError",
      sessionId: "s1",
      action: "prompt",
      code: "control-failed",
      message: "Taken back at the desk, or dropped, before the agent got it.",
      clientId: "c2",
    });
    // The other one is still queued, then runs.
    it.pass(60_000);
    await it.deliver();
    it.omp.busy = false;
    await it.fire("agent_end");
    it.pass(60_000);
    expect(await it.refused()).toEqual(["c2"]);
  },
);

test("Esc at the desk takes every queued prompt back: each is told", async () => {
  const it = await connected("collab");
  it.omp.busy = true;
  await it.prompt("c1");
  await it.prompt("c2");
  it.setQueue([]);
  it.omp.busy = false;
  await it.fire("agent_end");
  it.pass(2_000);
  expect(await it.refused()).toEqual(["c1", "c2"]);
});

test("a prompt on its way from the queue into the conversation is never told as taken back", async () => {
  const it = await connected("collab");
  it.omp.busy = true;
  await it.prompt("c1", "same words");
  const [message] = it.omp.queue;
  if (!message) throw new Error("expected a queued prompt");
  // Out of the queue; its message event is held up by another extension.
  it.setQueue([]);
  it.omp.messages.push(message);
  it.pass(2_000);
  it.pass(60_000);
  expect(await it.refused()).toEqual([]);
  // Back in the queue: the run it went into was aborted.
  it.omp.messages.pop();
  it.setQueue([message]);
  it.pass(60_000);
  expect(await it.refused()).toEqual([]);
});

test("a prompt an older omp parks during a compaction, looking idle, is not told as taken back, and a resend of it is held", async () => {
  const it = await connected("collab", true);
  await it.prompt("c1");
  it.pass(10_000);
  it.pass(60_000);
  expect(await it.refused()).toEqual([]);
  // The phone sends it again; the next prompt shows omp got no second one.
  it.conn.send({
    t: "prompt",
    sessionId: "s1",
    text: "c1",
    mode: "followUp",
    clientId: "c1",
  });
  await it.prompt("c2");
  expect(it.calls).toEqual(["prompt c1", "prompt c2"]);
});

test("a prompt an idle omp ran under other words is not told as dropped", async () => {
  const it = await connected("collab");
  // Another extension rewrote it: no user message carries its text.
  await it.prompt("c1");
  await it.fire("message_end", {
    message: { role: "user", content: "rewritten", timestamp: 1 },
  });
  await it.fire("agent_end");
  it.pass(10_000);
  it.pass(60_000);
  expect(await it.refused()).toEqual([]);
});

test.each(["feed", "collab"] as const)(
  "End stops the turn, its jobs and the queue before omp closes, and tells the prompts that never ran (%s)",
  async (mode) => {
    const it = await connected(mode);
    it.omp.busy = true;
    it.omp.running = [job("bg_1")];
    await it.prompt("c1");
    it.conn.send({ t: "closeSession", sessionId: "s1", clientId: "end" });
    expect(
      await it.next("controlError", (f) => f.clientId === "c1"),
    ).toMatchObject({
      action: "prompt",
      message: "The session was ended before the agent got this message.",
    });
    expect(it.calls.slice(-2)).toEqual(["stop", "shutdown"]);
    expect(it.omp.running).toEqual([]);
  },
);

test("on an omp without its session exported, End aborts the turn and cancels each job before omp closes", async () => {
  const it = await connected("collab", true);
  it.omp.busy = true;
  it.omp.running = [job("bg_1"), job("bg_2")];
  it.conn.send({ t: "closeSession", sessionId: "s1" });
  while (!it.calls.includes("shutdown")) await tick();
  expect(it.calls).toEqual(["abort", "cancel bg_1", "cancel bg_2", "shutdown"]);
});

test("a session still open 10 s after End tells the phone", async () => {
  const it = await connected("feed");
  it.omp.busy = true;
  it.omp.stops = Promise.withResolvers<void>().promise;
  it.conn.send({ t: "closeSession", sessionId: "s1", clientId: "end" });
  while (!it.calls.includes("stop")) await tick();
  it.pass(10_000);
  expect(await it.next("controlError")).toEqual({
    t: "controlError",
    sessionId: "s1",
    action: "closeSession",
    code: "control-failed",
    message:
      "omp did not stop its work, so the session is still open. Try again, or close it at the desk.",
    clientId: "end",
  });
});

test("Collab: a dialog only the desk shows is told once it has been open for 2 s, and its end", async () => {
  const it = await connected("collab");
  // One the user answers at once says nothing.
  it.awaits.hold("Main", ["@user"], { interruptible: false })();
  it.pass(2_000);
  const close = it.awaits.hold("Main", ["@user"], { interruptible: false });
  it.pass(2_000);
  expect(await it.next("deskWait")).toEqual({
    t: "deskWait",
    sessionId: "s1",
    text: "A dialog at the desk",
  });
  close();
  await it.next("deskWait", (f) => f.text === undefined);
  expect(it.seen.filter((f) => f.t === "deskWait")).toHaveLength(2);
});

const WARM = {
  state: "warm",
  inferred: false,
  tier: "long",
  touchedAt: 1_000_000,
  ttlMs: 3_600_000,
  expiresAt: 4_600_000,
  cachedTokens: 400,
  nextTokens: 410,
};

test("Collab: an idle session's prompt cache is told on each change, and taken back while the session works", async () => {
  const it = await connected("collab");
  it.omp.cache = WARM;
  it.pass(3_000);
  expect(await it.next("promptCache")).toEqual({
    t: "promptCache",
    sessionId: "s1",
    cache: {
      state: "warm",
      expiresAt: 4_600_000,
      ttlMs: 3_600_000,
      tokens: 410,
    },
  });
  // Unchanged: nothing more is sent.
  it.pass(3_000);
  it.omp.busy = true;
  it.pass(3_000);
  await it.next("promptCache", (f) => f.cache === undefined);
  it.omp.busy = false;
  it.omp.cache = {
    ...WARM,
    state: "cold",
    reason: { kind: "model", from: "A", to: "B" },
  };
  it.pass(3_000);
  // The old entry's end says nothing of this model.
  expect(
    (await it.next("promptCache", (f) => f.cache?.state === "cold")).cache,
  ).toEqual({ state: "cold", reason: "model", ttlMs: 3_600_000, tokens: 410 });
  expect(it.seen.filter((f) => f.t === "promptCache")).toHaveLength(3);
});

test("IPC feed: the footer carries the prompt cache, with when it expired", async () => {
  const it = await connected("feed");
  it.omp.cache = {
    ...WARM,
    state: "cold",
    reason: { kind: "expired", at: 900_000 },
  };
  it.pass(3_000);
  const { promptCache } = await it.next(
    "state",
    (f) => f.promptCache !== undefined,
  );
  expect(promptCache).toMatchObject({ reason: "expired", expiresAt: 900_000 });
});

test("IPC feed: the footer tells of a dialog only the desk shows, and not of one the phone is asked about", async () => {
  const it = await connected("feed");
  let close = it.awaits.hold("Main", ["@user"], { interruptible: false });
  it.pass(2_000);
  await it.next("state", (f) => f.deskWait === "A dialog at the desk");
  close();
  await it.fire("turn_end");

  // omp opens its dialog for a tool approval, which the phone may answer.
  const approval = new AbortController();
  await it.fire("tool_approval_requested", {
    approvalId: "a1",
    toolName: "bash",
    answerable: true,
    signal: approval.signal,
    prompt: { full: "Allow tool: bash" },
  });
  close = it.awaits.hold("Main", ["@user"], { interruptible: false });
  await it.next("interaction");
  // The phone's answer closes the card before omp closes the dialog.
  approval.abort();
  await it.next("interactionEnd");
  it.pass(2_000);
  await it.fire("turn_end");
  close();
  await it.refused();
  expect(
    it.seen.flatMap((f) =>
      f.t === "state" && f.deskWait !== undefined ? [f.deskWait] : [],
    ),
  ).toHaveLength(1);
});

test.each(["feed", "collab"] as const)(
  "how each job ended reaches the phone, the last one last, also of one that ran long and one omp forgot since (%s)",
  async (mode) => {
    const it = await connected(mode);
    it.omp.running = [job("long", 1)];
    await it.fire("turn_end");
    await it.next("jobs", (f) => f.running.length === 1);
    // Seven short jobs start and end meanwhile, then the long one fails.
    it.omp.running = [];
    it.omp.recent = [
      { ...job("long", 1), status: "failed", endTime: 900 },
      ...[2, 3, 4, 5, 6, 7, 8].map((n) => ({
        ...job(`s${n}`, n),
        status: "completed",
        endTime: n * 10,
      })),
    ];
    // Nothing starts a turn: the poll tells it.
    it.pass(2_000);
    const told = await it.next("jobs", (f) => (f.ended?.length ?? 0) > 0);
    expect(told.running).toEqual([]);
    expect(told.ended?.map(({ id }) => id)).toEqual([
      "s2",
      "s3",
      "s4",
      "s5",
      "s6",
      "s7",
      "s8",
      "long",
    ]);
    expect(told.ended?.at(-1)).toEqual({ id: "long", status: "failed" });
    it.omp.recent = [
      { ...job("last", 950), status: "cancelled", endTime: 960 },
    ];
    await it.fire("turn_end");
    const later = await it.next("jobs", (f) => f.recent === 1);
    expect(later.ended?.slice(-2)).toEqual([
      { id: "long", status: "failed" },
      { id: "last", status: "cancelled" },
    ]);
  },
);

test("IPC feed: a backgrounded call's card runs on past its end and ends as its job did, and the notice of its result says how", async () => {
  const it = await connected("feed");
  const call = { toolCallId: "t1", toolName: "bash" };
  const result = (state: string, text: string) => ({
    content: [{ type: "text", text }],
    details: { async: { state, jobId: "bg_1", type: "bash" } },
  });
  await it.fire("tool_execution_start", {
    ...call,
    args: { command: "bun test" },
  });
  await it.fire("tool_execution_end", {
    ...call,
    result: result("running", "started"),
    isError: false,
  });
  await it.fire("tool_execution_update", {
    ...call,
    partialResult: result("failed", "1 fail"),
  });
  await it.fire("message_end", {
    message: {
      role: "custom",
      customType: "async-result",
      content: "Background job bg_1 completed",
      display: true,
      details: { jobs: [{ jobId: "bg_1", status: "failed" }] },
      timestamp: 5_000,
    },
  });
  expect(await it.next("msg")).toEqual({
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: "system-5000",
    role: "system",
    kind: "async-result",
    text: "Background job bg_1 completed",
    outcome: "failed",
  });
  expect(
    it.seen.flatMap((f) =>
      f.t === "tool" ? [[f.phase, f.status, f.preview]] : [],
    ),
  ).toEqual([
    ["start", "running", "bun test"],
    ["end", "running", "bun test\n\nstarted"],
    ["end", "error", "bun test\n\n1 fail"],
  ]);
});

test("IPC feed: a call whose job settled before the call returned ends as the job did, not as running", async () => {
  const it = await connected("feed");
  const call = { toolCallId: "t1", toolName: "bash" };
  const result = (state: string, text: string) => ({
    content: [{ type: "text", text }],
    details: { async: { state, jobId: "bg_1", type: "bash" } },
  });
  await it.fire("tool_execution_start", {
    ...call,
    args: { command: "bun test" },
  });
  await it.fire("tool_execution_update", {
    ...call,
    partialResult: result("failed", "1 fail"),
  });
  await it.fire("tool_execution_end", {
    ...call,
    result: result("running", "started"),
    isError: false,
  });
  expect(await it.next("tool", (f) => f.phase === "end")).toMatchObject({
    status: "error",
    preview: "bun test\n\n1 fail",
  });
});

test("IPC feed: a run omp gives up on or cuts off says why below its last reply", async () => {
  const it = await connected("feed");
  const reply = (timestamp: number, fields: object) => ({
    message: { role: "assistant", content: [], timestamp, ...fields },
  });
  // The model kept sending empty replies.
  await it.fire("message_end", reply(1, { stopReason: "stop" }));
  await it.fire("auto_retry_end", {
    success: false,
    finalError: "Assistant returned empty stop after retry cap",
  });
  await it.fire("agent_end");
  await it.fire(
    "message_end",
    reply(2, { stopReason: "aborted", errorMessage: "Deadline exceeded" }),
  );
  await it.fire("agent_end");
  // The user's own Stop is no failure.
  await it.fire(
    "message_end",
    reply(3, { stopReason: "aborted", errorMessage: "Interrupted by user" }),
  );
  await it.fire("agent_end");
  await it.fire(
    "message_end",
    reply(4, {
      stopReason: "length",
      content: [{ type: "text", text: "Half of" }],
    }),
  );
  await it.fire("agent_end");
  await it.next("msg", (f) => f.msgId === "assistant-4:cut");
  expect(
    it.seen.flatMap((f) =>
      f.t === "msg" && f.role === "system" ? [[f.msgId, f.kind, f.text]] : [],
    ),
  ).toEqual([
    [
      "assistant-1:error",
      "turn-error",
      "Assistant returned empty stop after retry cap",
    ],
    ["assistant-2:error", "turn-error", "Deadline exceeded"],
    [
      "assistant-4:cut",
      "reply-cut",
      "The reply was cut off at the model's output limit.",
    ],
  ]);
});
