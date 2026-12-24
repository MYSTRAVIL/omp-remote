import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  PlanReviewChoice,
  PlanReviewRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type {
  ClientMessage,
  Frame,
  InteractionFrame,
  Scheduler,
  SessionMeta,
} from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcEndpointInUseError,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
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
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-restart-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let svc: AgentService | undefined;
const shutdowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  // Bridges hang up first: the agent's IPC close waits for its connections.
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  await svc?.stop();
  svc = undefined;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function ipcAddr(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\omp-remote-restart-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-restart-${Math.random().toString(36).slice(2)}.sock`,
      );
}

/** No Collab room is found in these tests; its grace never runs out. */
const noTimers: Scheduler = {
  setTimer: () => () => {},
  setInterval: () => () => {},
};

/** The conversation omp holds for the session, as its messages. */
const prompt = {
  role: "user",
  content: "fix the flaky test",
  timestamp: 1_000,
};
const reading = {
  role: "assistant",
  content: [
    { type: "text", text: "Reading it first." },
    { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
  ],
  timestamp: 2_000,
};
const readResult = {
  role: "toolResult",
  toolCallId: "c1",
  toolName: "read",
  content: [],
  isError: false,
  timestamp: 3_000,
};
const fixed = {
  role: "assistant",
  content: [{ type: "text", text: "Fixed: the timeout was too short." }],
  timestamp: 4_000,
};

/** Load the bridge against a fake omp running one session mid-turn, with a
 *  running background job. `listModels` stands in for omp's model list. */
function loadBridge(
  mode: "feed" | "collab",
  path: string,
  listModels?: () => unknown[],
  state = stateDir,
) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = state;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  /** What omp was handed as user messages, and the next hand-over. */
  const sent: unknown[] = [];
  const delivered = { next: Promise.withResolvers<void>() };
  /** Whether omp is at work with messages in its queue. */
  const queue = { held: true };
  /** omp's open plan review, and the choices the bridge resolved it with. */
  const plan: {
    open: PlanReviewRequestedEvent | undefined;
    resolved: { choice: PlanReviewChoice; feedback?: string }[];
  } = { open: undefined, resolved: [] };
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => "Flaky test",
    getThinkingLevel: () => "high",
    getServiceTiers: () => ({}),
    setServiceTier: noop,
    setThinkingLevel: noop,
    setModel: async () => true,
    sendUserMessage: (content: unknown) => {
      sent.push(content);
      delivered.next.resolve();
      delivered.next = Promise.withResolvers<void>();
    },
  };
  const model = { id: "m", provider: "p", name: "M" };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    sessionManager: {
      getSessionId: () => "s1",
      getSessionFile: () => undefined,
      getHeader: () => null,
      getBranch: () =>
        [prompt, reading, readResult, fixed].map((message) => ({
          type: "message",
          message,
        })),
    },
    models: {
      current: () => model,
      list: listModels ?? (() => [model]),
      resolve: noop,
    },
    isIdle: () => !queue.held,
    hasPendingMessages: () => queue.held,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => ({
      percent: 12,
      tokens: 24_000,
      contextWindow: 200_000,
    }),
    getAsyncJobSnapshot: () => ({
      running: [
        {
          id: "bg_1",
          type: "bash",
          label: "bun test",
          status: "running",
          startTime: 500,
        },
      ],
      recent: [],
    }),
    setInterval: () => 0,
    clearTimer: noop,
    getPendingPlanReview: () => plan.open,
    resolvePlanReview: (
      reviewId: string,
      choice: PlanReviewChoice,
      input?: { feedback?: string },
    ) => {
      if (plan.open?.reviewId !== reviewId) return false;
      plan.resolved.push({ choice, ...input });
      plan.open = undefined;
      return true;
    },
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
  return { fire, sent, delivered, queue, plan };
}

/** Resolves once `path` can be listened on again: Windows keeps a pipe's name
 *  taken until the bridge has let go of its end too. */
async function freed(path: string): Promise<void> {
  for (;;) {
    const probe = new IpcServer();
    try {
      await probe.listen(path);
      await probe.close();
      return;
    } catch (err) {
      if (!(err instanceof IpcEndpointInUseError)) throw err;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

/** The host-agent before its restart: records what the bridge sends it, and
 *  drops every connection the way its dying process does. */
async function agentBeforeRestart(path: string, serverToken = token) {
  const server = new IpcServer({ token: serverToken });
  const conns: IpcConn[] = [];
  const frames: Frame[] = [];
  const waiters: { match: (f: Frame) => boolean; resolve: () => void }[] = [];
  server.onConnection((conn) => {
    conns.push(conn);
    conn.onFrame((frame) => {
      frames.push(frame);
      for (const waiter of waiters) if (waiter.match(frame)) waiter.resolve();
    });
  });
  await server.listen(path);
  return {
    frames,
    received: (match: (f: Frame) => boolean): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      if (frames.some(match)) resolve();
      else waiters.push({ match, resolve });
      return promise;
    },
    /** Send a frame to the bridge, as a phone's prompt reaches it. */
    send: (frame: Frame): void => conns.at(-1)?.send(frame),
    exit: async (): Promise<void> => {
      for (const conn of conns) conn.close();
      await server.close();
      await freed(path);
    },
  };
}

/** The agent after its restart, empty, on the same endpoint; resolves once
 *  a frame of type `last` reached it. */
async function restartedAgent(
  path: string,
  last: ClientMessage["t"],
  agentToken = token,
) {
  svc = new AgentService({
    token: agentToken,
    ipcPath: path,
    scheduler: noTimers,
  });
  const arrived = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t === last) arrived.resolve();
  });
  await svc.start();
  await arrived.promise;
  return svc;
}

/** A message row by its id, a tool card by its call id. */
const rowKey = (f: Frame | ClientMessage): string | undefined =>
  f.t === "msg" ? f.msgId : f.t === "tool" ? f.callId : undefined;

test("after a host-agent restart the IPC feed re-sends its transcript, state, jobs, catalog, modes and commands: a phone opened then sees the live session", async () => {
  const path = ipcAddr();
  const before = await agentBeforeRestart(path);
  const omp = loadBridge("feed", path);
  await omp.fire("session_start");
  // The turn so far, as omp streamed it live before the restart.
  for (const message of [prompt, reading, readResult, fixed]) {
    await omp.fire("message_start", { type: "message_start", message });
    if (message.role === "assistant")
      await omp.fire("message_update", { type: "message_update", message });
    await omp.fire("message_end", { type: "message_end", message });
    if (message === reading) {
      const tool = { toolCallId: "c1", toolName: "read" };
      await omp.fire("tool_execution_start", { ...tool, args: {} });
      await omp.fire("tool_execution_end", tool);
    }
  }
  await before.received((f) => f.t === "msg" && f.text.startsWith("Fixed"));
  const live = [...new Set(before.frames.map(rowKey))].filter(
    (key) => key !== undefined,
  );

  await before.exit();
  const after = await restartedAgent(path, "commands");

  // What a phone that opens now is sent: the same rows the live feed showed,
  // under the same ids (so a phone kept open updates them in place), then the
  // footer, the jobs, the picker's catalog, the modes and the commands,
  // though none of them changed.
  const replay = after.replay();
  expect(
    replay.map((m) =>
      m.t === "msg"
        ? `${m.role}: ${m.text}`
        : m.t === "tool"
          ? `${m.name} ${m.status}`
          : m.t,
    ),
  ).toEqual([
    "replayStart",
    "sessions",
    "awayPolicy",
    "transcriptWindow",
    "user: fix the flaky test",
    "assistant: Reading it first.",
    "read done",
    "assistant: Fixed: the timeout was too short.",
    "transcriptWindow",
    "state",
    "jobs",
    "modelCatalog",
    "modes",
    "commands",
    "replayEnd",
  ]);
  expect(replay.map(rowKey).filter((key) => key !== undefined)).toEqual(live);
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "msg", role: "user", at: 1_000 }),
  );
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "state", streaming: true, model: "m" }),
  );
  // The session list and footer name the model by its catalog id and name:
  // its id alone can be another provider's.
  const named = { model: "m", modelId: "p/m", modelName: "M" };
  expect(after.snapshot().sessions).toEqual([expect.objectContaining(named)]);
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "state", ...named }),
  );
  expect(replay).toContainEqual(
    expect.objectContaining({
      t: "jobs",
      running: [expect.objectContaining({ id: "bg_1" })],
    }),
  );
  expect(replay).toContainEqual(
    expect.objectContaining({
      t: "modelCatalog",
      currentId: "p/m",
      currentEffort: "high",
    }),
  );
});

test("after a host-agent restart the Collab prompt-control bridge re-sends its catalog, jobs, modes and commands", async () => {
  const path = ipcAddr();
  const before = await agentBeforeRestart(path);
  const omp = loadBridge("collab", path);
  await omp.fire("session_start");
  await before.received((f) => f.t === "jobs");

  await before.exit();
  const after = await restartedAgent(path, "commands");
  // The agent's Collab guest finds the session's room again.
  const meta: SessionMeta = {
    id: "s1",
    cwd: join(tmpdir(), "project"),
    project: "project",
    model: "m",
    title: "Flaky test",
    pid: process.pid,
    startedAt: 0,
  };
  const room = after.registerCollabSession(meta, () => {});

  // Collab re-sends the transcript and footer itself; the bridge its part.
  const replay = after.replay();
  expect(replay.map((m) => m.t)).toEqual([
    "replayStart",
    "sessions",
    "awayPolicy",
    "modelCatalog",
    "jobs",
    "modes",
    "commands",
    "replayEnd",
  ]);
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "modelCatalog", currentId: "p/m" }),
  );
  room.close();
});

test("a plan review in a Collab session reaches the phone, outlives a host-agent restart, and its answer reaches omp, not the room", async () => {
  const path = ipcAddr();
  const meta: SessionMeta = {
    id: "s1",
    cwd: join(tmpdir(), "project"),
    project: "project",
    model: "m",
    title: "Flaky test",
    pid: process.pid,
    startedAt: 0,
  };
  const before = await agentBeforeRestart(path);
  const omp = loadBridge("collab", path);
  await omp.fire("session_start");
  omp.plan.open = {
    type: "plan_review_requested",
    reviewId: "r1",
    sessionId: "s1",
    title: "Add caching",
    planFilePath: "local://PLAN.md",
    planContent: "1. Add a cache",
    options: [
      { id: "execute", label: "Approve and execute", disabled: false },
      { id: "refine", label: "Refine plan", disabled: false },
    ],
  };
  await omp.fire("plan_review_requested", omp.plan.open);
  await before.received((f) => f.t === "interaction");
  await before.exit();

  const after = new AgentService({ token, ipcPath: path, scheduler: noTimers });
  svc = after;
  const asked = Promise.withResolvers<InteractionFrame>();
  const seen: ClientMessage[] = [];
  after.subscribe((m) => {
    seen.push(m);
    if (m.t === "interaction") asked.resolve(m);
  });
  const toRoom: Frame[] = [];
  const room = after.registerCollabSession(meta, (frame) => toRoom.push(frame));
  await after.start();
  const question = await asked.promise;
  expect(question.payload).toMatchObject({
    kind: "ask",
    questions: [{ options: [{ label: "Approve and execute" }] }],
  });
  // A phone that opens now is asked too.
  expect(after.replay()).toContainEqual(question);
  after.deliverDownlink({
    t: "interactionReply",
    sessionId: "s1",
    id: question.id,
    response: { kind: "ask", answers: ["Split step 1"] },
  });
  while (omp.plan.resolved.length === 0)
    await new Promise<void>((resolve) => setImmediate(resolve));
  expect(omp.plan.resolved).toEqual([
    { choice: "refine", feedback: "Split step 1" },
  ]);
  expect(toRoom).toEqual([]);
  // Every device drops the question, also the ones that did not answer it.
  expect(seen).toContainEqual({
    t: "interactionEnd",
    sessionId: "s1",
    id: question.id,
    reason: "resolved",
  });
  expect(after.replay().some((m) => m.t === "interaction")).toBe(false);
  room.close();
});

test("a bridge loaded before its ipc-token file was rewritten connects to the host-agent restarted on the new token", async () => {
  // 2026-12-06: something rewrote ipc-token while omp sessions ran; once the
  // host-agent restarted on the new file, it refused every one of them.
  const state = await mkdtemp(join(tmpdir(), "omp-remote-rewrite-state-"));
  const startedWith = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: state });
  const path = ipcAddr();
  const before = await agentBeforeRestart(path, startedWith);
  const omp = loadBridge("collab", path, undefined, state);
  shutdowns.push(() => rm(state, { recursive: true, force: true }));
  await omp.fire("session_start");
  await before.received((f) => f.t === "jobs");

  await rm(join(state, "ipc-token"));
  const rewritten = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: state });
  expect(rewritten).not.toBe(startedWith);
  await before.exit();
  // Resolves once the bridge got through the handshake and sent its part.
  await restartedAgent(path, "commands", rewritten);
});

test("a bridge whose omp cannot list its models tells the host-agent on connect that its session has no catalog", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token, ipcPath: path, scheduler: noTimers });
  const catalog = Promise.withResolvers<ClientMessage>();
  svc.subscribe((m) => {
    if (m.t === "modelCatalog") catalog.resolve(m);
  });
  await svc.start();
  const omp = loadBridge("collab", path, () => {
    throw new Error("models unavailable");
  });
  await omp.fire("session_start");
  expect(await catalog.promise).toEqual({
    t: "modelCatalog",
    sessionId: "s1",
    models: [],
    roles: [],
    configured: false,
  });
});

test.each(["feed", "collab"] as const)(
  "after a host-agent restart a prompt omp still queues is told as waiting and its resend runs once (%s)",
  async (mode) => {
    const path = ipcAddr();
    const before = await agentBeforeRestart(path);
    const omp = loadBridge(mode, path);
    await omp.fire("session_start");
    await before.received((f) => f.t === "jobs");
    const prompt = (clientId: string, text: string): Frame => ({
      t: "prompt",
      sessionId: "s1",
      text,
      mode: "followUp",
      clientId,
    });
    for (const [clientId, text] of [
      ["c1", "run the tests"],
      ["c2", "deploy it"],
    ] as const) {
      const handed = omp.delivered.next.promise;
      before.send(prompt(clientId, text));
      await handed;
    }
    // omp took the first one in; the second waits in its queue.
    const taken = {
      role: "user",
      content: "run the tests",
      timestamp: Date.now(),
    };
    await omp.fire("message_end", { type: "message_end", message: taken });
    await before.exit();

    const after = new AgentService({
      token,
      ipcPath: path,
      scheduler: noTimers,
    });
    svc = after;
    const messages: ClientMessage[] = [];
    const queued = Promise.withResolvers<void>();
    after.subscribe((m) => {
      messages.push(m);
      if (m.t === "promptsQueued") queued.resolve();
    });
    await after.start();
    await queued.promise;
    expect(messages.filter((m) => m.t === "promptsQueued")).toEqual([
      { t: "promptsQueued", sessionId: "s1", clientIds: ["c2"] },
    ]);
    expect(after.replay("r").at(-1)).toEqual({
      t: "replayEnd",
      syncId: "r",
      queued: ["c2"],
    });

    // The message omp made of the first one names it, so the phone's bubble
    // settles; an older message with the same words does not.
    const room =
      mode === "collab"
        ? after.registerCollabSession(
            {
              id: "s1",
              cwd: "/x",
              project: "x",
              model: "m",
              title: "T",
              pid: process.pid,
              startedAt: 0,
            },
            () => {},
          )
        : undefined;
    if (room) {
      const row = {
        t: "msg",
        sessionId: "s1",
        phase: "end",
        role: "user",
        text: "run the tests",
      } as const;
      room.emit({ ...row, msgId: "old", at: 1_000 });
      room.emit({ ...row, msgId: "new", at: taken.timestamp });
      const rows = messages.filter((m) => m.t === "msg");
      expect(rows[0]).not.toHaveProperty("clientId");
      expect(rows[1]).toMatchObject({ msgId: "new", clientId: "c1" });
    }

    // Resend of both: omp gets neither again, a new prompt it does.
    const next = omp.delivered.next.promise;
    for (const frame of [
      prompt("c1", "run the tests"),
      prompt("c2", "deploy it"),
      prompt("c3", "and tag it"),
    ])
      if (frame.t === "prompt") after.deliverDownlink(frame);
    await next;
    expect(omp.sent).toEqual(["run the tests", "deploy it", "and tag it"]);
    room?.close();
  },
);

test("a Collab message that came back before the bridge is named once the bridge reports its prompt", async () => {
  const path = ipcAddr();
  const before = await agentBeforeRestart(path);
  const omp = loadBridge("collab", path);
  await omp.fire("session_start");
  await before.received((f) => f.t === "jobs");
  const handed = omp.delivered.next.promise;
  before.send({
    t: "prompt",
    sessionId: "s1",
    text: "go on",
    mode: "steer",
    clientId: "c1",
  });
  await handed;
  const at = Date.now();
  await omp.fire("message_end", {
    type: "message_end",
    message: { role: "user", content: "go on", timestamp: at },
  });
  await before.exit();

  const after = new AgentService({ token, ipcPath: path, scheduler: noTimers });
  svc = after;
  const room = after.registerCollabSession(
    {
      id: "s1",
      cwd: "/x",
      project: "x",
      model: "m",
      title: "T",
      pid: process.pid,
      startedAt: 0,
    },
    () => {},
  );
  const row = {
    t: "msg",
    sessionId: "s1",
    phase: "end",
    role: "user",
    text: "go on",
  } as const;
  room.emit({ ...row, msgId: "old", at: at - 60_000 });
  room.emit({ ...row, msgId: "new", at });
  const named = Promise.withResolvers<ClientMessage>();
  after.subscribe((m) => {
    if (m.t === "msg" && m.clientId !== undefined) named.resolve(m);
  });
  await after.start();
  expect(await named.promise).toMatchObject({ msgId: "new", clientId: "c1" });
  room.close();
});

test("a prompt withdrawn at the desk is not told as waiting after a host-agent restart, and its resend goes through", async () => {
  const path = ipcAddr();
  const before = await agentBeforeRestart(path);
  const omp = loadBridge("collab", path);
  await omp.fire("session_start");
  await before.received((f) => f.t === "jobs");
  const prompt = {
    t: "prompt",
    sessionId: "s1",
    text: "deploy it",
    mode: "followUp",
    clientId: "c1",
  } as const;
  let handed = omp.delivered.next.promise;
  before.send(prompt);
  await handed;
  // The user took it back out of omp's queue; omp went idle.
  omp.queue.held = false;
  setSystemTime(Date.now() + 60_000);
  await before.exit();
  const after = await restartedAgent(path, "commands");
  expect(after.replay("r").at(-1)).toEqual({ t: "replayEnd", syncId: "r" });
  handed = omp.delivered.next.promise;
  after.deliverDownlink(prompt);
  await handed;
  expect(omp.sent).toEqual(["deploy it", "deploy it"]);
});
