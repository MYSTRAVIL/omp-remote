import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ClientMessage, Scheduler } from "@omp-remote/protocol";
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

const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-rewind-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let svc: AgentService | undefined;
const shutdowns: (() => Promise<void>)[] = [];
afterEach(async () => {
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
    ? `\\\\.\\pipe\\omp-remote-rewind-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-rewind-${Math.random().toString(36).slice(2)}.sock`,
      );
}

const noTimers: Scheduler = {
  setTimer: () => () => {},
  setInterval: () => () => {},
};

/** One of omp's message entries, linked under `parentId`. */
const entry = (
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
  message: { role, content: [{ type: "text", text }], timestamp },
});

/** A fake idle omp session in the IPC feed whose tree a test moves. */
function loadBridge(path: string) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  const tree = {
    branch: [] as unknown[],
    paths: new Map<string, unknown[]>(),
  };
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => "Rewind test",
    getThinkingLevel: () => "high",
    getServiceTiers: () => ({}),
    setServiceTier: noop,
    setThinkingLevel: noop,
    setModel: async () => true,
    sendUserMessage: noop,
  };
  const model = { id: "m", provider: "p", name: "M" };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    sessionManager: {
      getSessionId: () => "s1",
      getSessionFile: () => undefined,
      getHeader: () => null,
      getBranch: (fromId?: string) =>
        fromId === undefined ? tree.branch : (tree.paths.get(fromId) ?? []),
    },
    models: { current: () => model, list: () => [model], resolve: noop },
    isIdle: () => true,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
    setInterval: () => 0,
    clearTimer: noop,
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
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
    /** omp's `navigateTree`: the leaf moves, then `session_tree`. */
    moveTo: async (
      branch: unknown[],
      oldLeafId: string,
      newLeafId: string,
    ): Promise<void> => {
      tree.paths.set(oldLeafId, tree.branch);
      tree.branch = branch;
      await fire("session_tree", {
        type: "session_tree",
        newLeafId,
        oldLeafId,
      });
    },
    tree,
  };
}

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
    next: (match: (m: ClientMessage) => boolean): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ match, resolve });
      return promise;
    },
  };
}

/** The replay a phone opening now gets: its rows and what it drops. */
function replayed(agent: AgentService): string[] {
  return agent
    .replay()
    .flatMap((m) =>
      m.t === "msg"
        ? [`${m.role}: ${m.text}`]
        : m.t === "transcriptRewound"
          ? [`dropped ${m.dropped.join(",")}`]
          : [],
    );
}

test("IPC feed: a desk rewind in place drops the rewound rows for the phone and the replay; a /tree move back brings them back", async () => {
  const path = ipcAddr();
  const { agent, sent, next } = await startAgent(path);
  const omp = loadBridge(path);
  const ask = entry("e1", null, "user", "pick a store", 1_000);
  const which = entry("e2", "e1", "assistant", "Which one?", 2_000);
  const redis = entry("e3", "e2", "user", "redis", 3_000);
  const done = entry("e4", "e3", "assistant", "Redis it is.", 4_000);
  omp.tree.branch = [ask, which, redis, done];
  const listed = next((m) => m.t === "modelCatalog");
  await omp.fire("session_start");
  await listed;
  expect(replayed(agent)).toEqual([
    "user: pick a store",
    "assistant: Which one?",
    "user: redis",
    "assistant: Redis it is.",
  ]);

  // Esc Esc on "redis": the leaf goes back to e2, the session stays.
  const rewound = next((m) => m.t === "transcriptRewound");
  await omp.moveTo([ask, which], "e4", "e2");
  await rewound;
  expect(sent.filter((m) => m.t === "transcriptRewound")).toEqual([
    {
      t: "transcriptRewound",
      sessionId: "s1",
      dropped: ["m:user-3000", "m:assistant-4000"],
    },
  ]);
  expect(replayed(agent)).toEqual([
    "dropped m:user-3000,m:assistant-4000",
    "user: pick a store",
    "assistant: Which one?",
  ]);

  // `/tree` back onto the redis branch: its rows come back, and the replay
  // no longer drops them.
  const back = next((m) => m.t === "msg" && m.msgId === "assistant-4000");
  await omp.moveTo([ask, which, redis, done], "e2", "e4");
  await back;
  expect(replayed(agent)).toEqual([
    "user: pick a store",
    "assistant: Which one?",
    "user: redis",
    "assistant: Redis it is.",
  ]);
});

test("IPC feed: a finished call on the branch a /tree move opens reaches the phone from its start", async () => {
  const path = ipcAddr();
  const { sent, next } = await startAgent(path);
  const omp = loadBridge(path);
  const ask = entry("e1", null, "user", "pick a store", 1_000);
  const call = {
    ...entry("e2", "e1", "assistant", "Reading.", 2_000),
    message: {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
      ],
      timestamp: 2_000,
    },
  };
  const result = {
    ...entry("e3", "e2", "assistant", "", 3_000),
    message: {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "contents" }],
      timestamp: 3_000,
    },
  };
  omp.tree.branch = [ask];
  const listed = next((m) => m.t === "modelCatalog");
  await omp.fire("session_start");
  await listed;

  // A phone that holds only newer rows takes an `end` alone for an old call.
  const ended = next((m) => m.t === "tool" && m.phase === "end");
  await omp.moveTo([ask, call, result], "e1", "e3");
  await ended;
  expect(
    sent.flatMap((m) => (m.t === "tool" ? [`${m.callId} ${m.phase}`] : [])),
  ).toEqual(["c1 start", "c1 end"]);
});
