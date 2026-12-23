import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionModeRequest,
} from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";
import { branchLeaf, sessionTree } from "../src/rewind";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-phone-rewind-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** The host-agent's end of the bridge's connection: every frame it sends. */
async function listen() {
  const id = Math.random().toString(36).slice(2);
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-phone-rewind-${id}`
      : join(tmpdir(), `omp-remote-phone-rewind-${id}.sock`);
  const server = new IpcServer({ token });
  const seen: Frame[] = [];
  const waiters = new Set<() => void>();
  const conn = Promise.withResolvers<IpcConn>();
  server.onConnection((c) => {
    conn.resolve(c);
    c.onFrame((frame) => {
      seen.push(frame);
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

const text = (value: string) => [{ type: "text" as const, text: value }];
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** omp's own session store, holding what `turns` say: a prompt and its reply
 *  each, timed 1000 ms apart. */
function conversation(turns: [prompt: string, reply: string][]) {
  const manager = SessionManager.inMemory(join(tmpdir(), "project"));
  let at = 1_000;
  const ids: string[] = [];
  const say = (prompt: string, reply: string): void => {
    ids.push(
      manager.appendMessage({
        role: "user",
        content: text(prompt),
        timestamp: at,
      }),
      manager.appendMessage({
        role: "assistant",
        content: text(reply),
        api: "mock",
        provider: "p",
        model: "m",
        usage,
        stopReason: "stop",
        timestamp: at + 1_000,
      }),
    );
    at += 2_000;
  };
  for (const [prompt, reply] of turns) say(prompt, reply);
  return { manager, ids, say };
}

/** The bridge in a fake interactive omp that runs `manager`'s session. Its
 *  moves work as omp's: `session_before_tree`, the summary, the leaf, the
 *  draft into an empty editor, `session_tree`. */
function loadBridge(
  path: string,
  manager: SessionManager,
  options: { collab?: boolean; olderOmp?: boolean } = {},
) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = options.collab ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  /** What omp was made to do, in order. */
  const calls: string[] = [];
  const omp = {
    busy: false,
    queued: false,
    loop: false,
    planReview: false,
    editor: "",
    sent: [] as unknown[],
    /** Settles once omp got its first prompt. */
    gotPrompt: Promise.withResolvers<void>(),
    /** Settles the summary omp writes: false when it is aborted. */
    summary: Promise.withResolvers<boolean>(),
    summarizing: Promise.withResolvers<void>(),
  };
  const emit = async (name: string, event: unknown): Promise<unknown[]> =>
    Promise.all((handlers.get(name) ?? []).map((h) => h(event, context)));

  const navigateTree = async (
    target: string,
    { summarize }: { summarize?: boolean } = {},
  ): Promise<{ cancelled: boolean }> => {
    const entry = manager.getEntry(target);
    if (!entry) throw new Error(`Entry ${target} not found`);
    calls.push(`move ${target}${omp.busy ? " while busy" : ""}`);
    const oldLeafId = manager.getLeafId();
    const answers = await emit("session_before_tree", {});
    if (answers.some((a) => a && typeof a === "object" && "cancel" in a))
      return { cancelled: true };
    if (summarize) {
      omp.summarizing.resolve();
      if (!(await omp.summary.promise)) return { cancelled: true };
    }
    const user = entry.type === "message" && entry.message.role === "user";
    const leaf = user ? entry.parentId : target;
    if (summarize) manager.branchWithSummary(leaf, "What the branch did.");
    else if (leaf === null) manager.resetLeaf();
    else manager.branch(leaf);
    if (user && omp.editor === "") omp.editor = "the message";
    await emit("session_tree", { newLeafId: manager.getLeafId(), oldLeafId });
    return { cancelled: false };
  };
  class AgentSession {
    readonly sessionManager = manager;
    readonly isCollabReplica = false;
    readonly isSessionTransitioning = false;
    readonly extensionRunner = {
      createCommandContext: () => ({ navigateTree }),
    };
    navigateTree = navigateTree;
    get isBusyForSnapshot(): boolean {
      return omp.busy;
    }
    async abortForRewind(): Promise<void> {
      calls.push("stop");
      omp.busy = false;
      omp.queued = false;
    }
    abortBranchSummary(): void {
      omp.summary.resolve(false);
    }
  }
  const session = new AgentSession();
  const pi = {
    pi: options.olderOmp
      ? {}
      : {
          AgentSession,
          MAIN_AGENT_ID: "Main",
          AgentRegistry: {
            global: () => ({
              get: (id: string) => (id === "Main" ? { session } : undefined),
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
    getSessionName: () => "Rewind test",
    getThinkingLevel: () => "high",
    getServiceTiers: () => ({}),
    sendUserMessage: (content: unknown) => {
      omp.sent.push(content);
      omp.gotPrompt.resolve();
    },
  };
  const model = { id: "m", provider: "p", name: "M" };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    ui: {
      getEditorText: () => omp.editor,
      setEditorText: (value: string) => {
        omp.editor = value;
      },
    },
    sessionManager: manager,
    models: { current: () => model, list: () => [model], resolve: noop },
    sessionModes: {
      getState: () => ({
        plan: { status: "inactive" },
        goal: { status: "inactive" },
        loop: { status: omp.loop ? "active" : "inactive" },
      }),
      // omp refuses a switch while a turn runs.
      set: async (request: SessionModeRequest) => {
        // The mode control asks about the goal on its own (modes.ts).
        if (request.mode === "loop") calls.push(`loop ${request.action}`);
        if (omp.busy) return { ok: false, code: "busy", message: "Busy." };
        if (request.mode === "loop") omp.loop = false;
        return { ok: true, changed: true };
      },
    },
    getPendingPlanReview: () =>
      omp.planReview ? { reviewId: "r1" } : undefined,
    isIdle: () => !omp.busy,
    hasPendingMessages: () => omp.queued,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimer: noop,
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
  const context = ctx as unknown as ExtensionContext;
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  cleanups.unshift(async () => {
    await emit("session_shutdown", {});
  });
  return { omp, calls, emit, navigateTree };
}

/** The bridge connected to a listening host-agent. */
async function connected(
  manager: SessionManager,
  options: Parameters<typeof loadBridge>[2] = {},
) {
  const ipc = await listen();
  cleanups.push(ipc.close);
  const bridge = loadBridge(ipc.path, manager, options);
  await bridge.emit("session_start", {});
  const conn = await ipc.conn;
  const hello = await ipc.next("hello");
  const sessionId = hello.session.id;
  let n = 0;
  return {
    ...ipc,
    ...bridge,
    conn,
    hello,
    sessionId,
    /** Send `rewindTo` as the phone; resolves with the frame answering it. */
    rewind: (
      frame: Pick<Extract<Frame, { t: "rewindTo" }>, "target"> &
        Partial<Extract<Frame, { t: "rewindTo" }>>,
    ) => {
      const clientId = `move-${++n}`;
      conn.send({ ...frame, t: "rewindTo", sessionId, clientId });
      return Promise.race([
        ipc.next("rewound", (f) => f.clientId === clientId),
        ipc.next("controlError", (f) => f.clientId === clientId),
      ]);
    },
  };
}

const TWO_TURNS: [string, string][] = [
  ["pick a store", "Which one?"],
  ["redis", "Redis it is."],
];

test("IPC feed: a rewind to a user row moves the session before it, drops the rows first, and hands the text to the phone instead of the desk's editor", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  expect(it.hello.capabilities).toContain("rewind");

  expect(await it.rewind({ target: { row: "m:user-3000" } })).toMatchObject({
    t: "rewound",
    draft: "redis",
  });
  expect(manager.getLeafId()).toBe(ids[1] ?? "");
  expect(it.omp.editor).toBe("");
  const order = it.seen.map((f) => f.t);
  expect(await it.next("transcriptRewound")).toMatchObject({
    dropped: ["m:user-3000", "m:assistant-4000"],
  });
  expect(order.indexOf("transcriptRewound")).toBeLessThan(
    order.indexOf("rewound"),
  );

  // Back onto the old branch from the tree: nothing to put in the composer,
  // and a draft at the desk stays.
  it.omp.editor = "my own draft";
  const back = await it.rewind({ target: { entry: ids[3] ?? "" } });
  expect(back).toEqual({
    t: "rewound",
    sessionId: it.sessionId,
    clientId: "move-2",
  });
  expect(it.omp.editor).toBe("my own draft");
  expect(manager.getLeafId()).toBe(ids[3] ?? "");
});

test("Collab: a user row is its entry, and the host-agent hears at once where the branch ends, for a desk move too", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager, { collab: true });
  it.conn.send({
    t: "promptControlReady",
    sessionId: it.sessionId,
    accepts: ["branchLeaf"],
  });
  // On connect: the branch ends at the newest entry.
  await it.next("branchLeaf", (f) => f.leaf[0] === ids[3]);

  expect(await it.rewind({ target: { row: `m:${ids[2]}` } })).toMatchObject({
    t: "rewound",
    draft: "redis",
  });
  expect(
    await it.next("branchLeaf", (f) => f.leaf[0] === ids[1]),
  ).toMatchObject({ newest: [ids[3]] });

  await it.navigateTree(ids[0] ?? "");
  expect(await it.next("branchLeaf", (f) => f.leaf[0] === null)).toEqual({
    t: "branchLeaf",
    sessionId: it.sessionId,
    newest: [ids[3] ?? ""],
    leaf: [null],
  });
});

test("Collab: a host-agent that does not list branchLeaf never gets it", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager, { collab: true });
  it.conn.send({ t: "promptControlReady", sessionId: it.sessionId });
  await it.rewind({ target: { entry: ids[1] ?? "" } });
  expect(it.seen.filter((f) => f.t === "branchLeaf")).toEqual([]);
});

test("an omp without the exports a rewind needs offers none, and runs on", async () => {
  const { manager } = conversation(TWO_TURNS);
  const it = await connected(manager, { olderOmp: true });
  expect(it.hello.capabilities).toContain("renameSession");
  expect(it.hello.capabilities).not.toContain("rewind");
});

test("a session that works is not moved unless the phone says stop; then its work, its queue and its loop end first", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  it.omp.busy = true;
  it.omp.loop = true;
  // A prompt the phone sent, which omp still queues.
  it.conn.send({
    t: "prompt",
    sessionId: it.sessionId,
    text: "and then this",
    mode: "followUp",
    clientId: "queued",
  });
  await it.omp.gotPrompt.promise;
  const target = { entry: ids[2] ?? "" };
  expect(await it.rewind({ target })).toMatchObject({
    t: "controlError",
    action: "rewindTo",
  });
  expect(it.calls).toEqual([]);
  expect(it.omp.sent).toHaveLength(1);

  expect(await it.rewind({ target, stop: true })).toMatchObject({
    t: "rewound",
    draft: "redis",
  });
  expect(it.calls).toEqual(["stop", "loop exit", `move ${ids[2]}`]);
  expect(
    it.seen.find((f) => f.t === "controlError" && f.clientId === "queued"),
  ).toMatchObject({ action: "prompt", code: "control-failed" });
});

test("a loop between two turns, and queued messages, count as work", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  const target = { entry: ids[2] ?? "" };
  it.omp.loop = true;
  expect((await it.rewind({ target })).t).toBe("controlError");
  it.omp.loop = false;
  it.omp.queued = true;
  expect((await it.rewind({ target })).t).toBe("controlError");
  expect(it.calls).toEqual([]);
});

test("an open plan review keeps the session where it is", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  it.omp.planReview = true;
  expect(
    await it.rewind({ target: { entry: ids[2] ?? "" }, stop: true }),
  ).toMatchObject({
    t: "controlError",
    message: expect.stringMatching(/plan/),
  });
  expect(it.calls).toEqual([]);
});

test("while a summarized move runs, a prompt and a second move are refused; a cancel leaves the session where it was", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  const target = { entry: ids[2] ?? "" };
  const move = it.rewind({ target, summarize: true });
  await it.omp.summarizing.promise;
  it.conn.send({
    t: "prompt",
    sessionId: it.sessionId,
    text: "meanwhile",
    mode: "steer",
    clientId: "late",
  });
  expect(
    await it.next("controlError", (f) => f.clientId === "late"),
  ).toMatchObject({ action: "prompt" });
  expect(it.omp.sent).toEqual([]);
  expect((await it.rewind({ target })).t).toBe("controlError");

  it.conn.send({ t: "rewindCancel", sessionId: it.sessionId, clientId: "x" });
  expect(await move).toMatchObject({
    t: "controlError",
    action: "rewindTo",
    clientId: "move-1",
  });
  expect(manager.getLeafId()).toBe(ids[3] ?? "");

  // The refused prompt goes through when it is sent again.
  it.conn.send({
    t: "prompt",
    sessionId: it.sessionId,
    text: "meanwhile",
    mode: "steer",
    clientId: "late",
  });
  await it.omp.gotPrompt.promise;
  expect(it.omp.sent).toEqual(["meanwhile"]);
});

test("IPC feed: a message sent while omp summarized the branch goes with that branch", async () => {
  const { manager, ids, say } = conversation(TWO_TURNS);
  const it = await connected(manager);
  const move = it.rewind({ target: { entry: ids[2] ?? "" }, summarize: true });
  await it.omp.summarizing.promise;
  say("typed at the desk", "Noted.");
  it.omp.summary.resolve(true);
  expect((await move).t).toBe("rewound");
  expect((await it.next("transcriptRewound")).dropped).toEqual([
    "m:user-3000",
    "m:assistant-4000",
    "m:user-5000",
    "m:assistant-6000",
  ]);
});

test("a row or entry the conversation does not hold is refused", async () => {
  const { manager, ids } = conversation(TWO_TURNS);
  const it = await connected(manager);
  for (const target of [{ row: "m:user-9" }, { entry: "nope" }])
    expect((await it.rewind({ target })).t).toBe("controlError");
  // `/clear` emptied it: the phone shows none of it any more.
  manager.appendResetBoundary();
  expect((await it.rewind({ target: { entry: ids[2] ?? "" } })).t).toBe(
    "controlError",
  );
  expect(it.calls).toEqual([]);
});

test("a treeFetch is answered with the session's conversation, linked past omp's bookkeeping", async () => {
  const { manager, ids, say } = conversation(TWO_TURNS);
  manager.branch(ids[1] ?? "");
  manager.appendCustomEntry("bookkeeping", {});
  say("sqlite\nplease", "SQLite it is.");
  manager.appendCustomEntry("bookkeeping", {});
  const it = await connected(manager);
  it.conn.send({ t: "treeFetch", sessionId: it.sessionId, clientId: "t1" });
  const tree = await it.next("sessionTree");
  expect(tree).toMatchObject({ clientId: "t1", leaf: ids[5] });
  expect(tree.truncated).toBeUndefined();
  expect(
    tree.nodes.map((n): (string | null | undefined)[] => [
      n.id,
      n.parentId,
      n.kind,
      n.text,
    ]),
  ).toEqual([
    [ids[0], null, "user", "pick a store"],
    [ids[1], ids[0], "assistant", "Which one?"],
    [ids[2], ids[1], "user", "redis"],
    [ids[3], ids[2], "assistant", "Redis it is."],
    [ids[4], ids[1], "user", "sqlite please"],
    [ids[5], ids[4], "assistant", "SQLite it is."],
  ]);
});

test("the tree starts after the last /clear and keeps the newest 2000 entries", () => {
  const cleared = conversation(TWO_TURNS);
  cleared.manager.appendResetBoundary();
  expect(sessionTree(cleared.manager)).toEqual({ nodes: [], leaf: null });

  const long = conversation(
    Array.from({ length: 1_001 }, (_, i) => [`q${i}`, `a${i}`]),
  );
  const tree = sessionTree(long.manager);
  expect(tree.truncated).toBe(true);
  expect(tree.nodes).toHaveLength(2_000);
  expect(tree.nodes[0]).toMatchObject({ text: "q1", parentId: null });
  expect(tree.leaf).toBe(long.ids.at(-1) ?? "");
});

test("an assistant message that only calls tools stands for its calls", () => {
  const { manager } = conversation([["list it", "Sure."]]);
  const id = manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "c1",
        name: "bash",
        arguments: { command: "ls -la" },
      },
    ],
    api: "mock",
    provider: "p",
    model: "m",
    usage,
    stopReason: "toolUse",
    timestamp: 9_000,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "bash",
    content: text("total 0"),
    isError: false,
    timestamp: 9_100,
  });
  const { nodes, leaf } = sessionTree(manager);
  expect(nodes.at(-1)).toMatchObject({ id, kind: "tool", text: "bash ls -la" });
  expect(leaf).toBe(id);
});

test("where a branch ends is told by bookkeeping and conversation entries alike, down to the root", () => {
  const { manager, ids } = conversation([["hi", "Hello."]]);
  const note = manager.appendCustomEntry("bookkeeping", {});
  expect(branchLeaf(manager)).toEqual({
    newest: [note, ids[1] ?? ""],
    leaf: [note, ids[1] ?? ""],
  });
  manager.resetLeaf();
  expect(branchLeaf(manager)).toEqual({
    newest: [note, ids[1] ?? ""],
    leaf: [null],
  });
});
