import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionApprovalAnswer,
  ExtensionApprovalPrompt,
  ExtensionContext,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-approve-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let server: IpcServer | undefined;
const shutdowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  await server?.close();
  server = undefined;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function ipcAddr(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\omp-remote-approve-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-approve-${Math.random().toString(36).slice(2)}.sock`,
      );
}

/** An IPC server standing in for the host-agent: every frame the bridge
 *  sends, and its connection to send the phone's replies back. */
async function listen() {
  const path = ipcAddr();
  server = new IpcServer({ token });
  const seen: Frame[] = [];
  const waiters: {
    match: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
  }[] = [];
  const conn = Promise.withResolvers<IpcConn>();
  server.onConnection((c) => {
    conn.resolve(c);
    c.onFrame((frame) => {
      seen.push(frame);
      for (const w of [...waiters]) {
        if (!w.match(frame)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(frame);
      }
    });
  });
  await server.listen(path);
  /** The first frame of type `t` the bridge sent that `match`es. */
  const next = <T extends Frame["t"]>(
    t: T,
    match: (f: Extract<Frame, { t: T }>) => boolean = () => true,
  ): Promise<Extract<Frame, { t: T }>> => {
    const is = (f: Frame): f is Extract<Frame, { t: T }> => f.t === t;
    const already = seen.find((f) => is(f) && match(f));
    if (already && is(already)) return Promise.resolve(already);
    const { promise, resolve } =
      Promise.withResolvers<Extract<Frame, { t: T }>>();
    waiters.push({
      match: (f) => is(f) && match(f),
      resolve: (f) => {
        if (is(f)) resolve(f);
      },
    });
    return promise;
  };
  return { path, seen, conn: conn.promise, next };
}

/** omp's prompt for an `edit` under `always-ask-cached`: a session choice and
 *  both grants. */
const PROMPT: ExtensionApprovalPrompt = {
  full: "Allow tool: edit\nPath: src/a.ts",
  compact: "Allow tool: edit\nPath: src/a.ts",
  session: "Approve edit for this session",
  grants: [
    {
      scope: "folder",
      label: "Approve Directory: ~/src",
      alwaysLabel: "Always Approve Directory: ~/src",
    },
    {
      scope: "target",
      label: "Approve File",
      alwaysLabel: "Always Approve File",
    },
  ],
};

function requested(
  approvalId: string,
  extra: Partial<ToolApprovalRequestedEvent> = {},
): ToolApprovalRequestedEvent {
  return {
    type: "tool_approval_requested",
    sessionId: "s1",
    approvalId,
    toolCallId: `call-${approvalId}`,
    toolName: "edit",
    approvalMode: "always-ask-cached",
    prompt: PROMPT,
    safetyChecks: false,
    answerable: true,
    ...extra,
  };
}

function resolvedAtDesk(approvalId: string): ToolApprovalResolvedEvent {
  return {
    type: "tool_approval_resolved",
    sessionId: "s1",
    approvalId,
    toolCallId: `call-${approvalId}`,
    toolName: "edit",
    approved: true,
    by: "local",
  };
}

/** omp's open approvals, as `ctx.resolveToolApproval` and
 *  `ctx.getPendingToolApprovals` see them. */
class Approvals {
  readonly open = new Map<string, ToolApprovalRequestedEvent>();
  readonly answers: [string, ExtensionApprovalAnswer][] = [];
  #answered = Promise.withResolvers<void>();

  /** Resolves on the next answer omp takes. */
  get answered(): Promise<void> {
    return this.#answered.promise;
  }

  readonly resolveToolApproval = (
    approvalId: string,
    answer: ExtensionApprovalAnswer,
  ): boolean => {
    if (!this.open.delete(approvalId)) return false;
    this.answers.push([approvalId, answer]);
    this.#answered.resolve();
    this.#answered = Promise.withResolvers<void>();
    return true;
  };

  readonly getPendingToolApprovals = (): ToolApprovalRequestedEvent[] => [
    ...this.open.values(),
  ];
}

/** Load the bridge into a fake omp session, launched with `flag` as its
 *  `--omp-remote-approval` value when given. */
function loadBridge(
  mode: "feed" | "collab",
  path: string,
  approvals = new Approvals(),
  flag?: string,
) {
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
    getFlag: (name: string) =>
      name === "omp-remote-approval" ? flag : undefined,
    getSessionName: () => "Approvals",
    getThinkingLevel: () => "medium",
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
      getBranch: () => [],
    },
    models: { current: () => model, list: () => [model], resolve: noop },
    isIdle: () => false,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => null,
    setInterval: () => 0,
    clearTimer: noop,
    resolveToolApproval: approvals.resolveToolApproval,
    getPendingToolApprovals: approvals.getPendingToolApprovals,
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  // Test fake: the bridge reads only the fields `ctx` defines above.
  const c = ctx as unknown as ExtensionContext;
  const fire = async (name: string, event: unknown = {}): Promise<void> => {
    await Promise.all((handlers.get(name) ?? []).map((h) => h(event, c)));
  };
  shutdowns.push(() => fire("session_shutdown"));
  return {
    approvals,
    fire,
    /** omp asks for `event`'s approval: open in omp, then announced. */
    ask: (event: ToolApprovalRequestedEvent) => {
      approvals.open.set(event.approvalId, event);
      return fire("tool_approval_requested", event);
    },
    /** omp's `tool_call` for a call: what the bridge answers for it. */
    toolCall: async (toolName: string, input: unknown): Promise<unknown> => {
      const [gate, ...others] = handlers.get("tool_call") ?? [];
      if (!gate || others.length > 0)
        throw new Error("the bridge registers one tool_call handler");
      return gate({ type: "tool_call", toolCallId: "c1", toolName, input }, c);
    },
  };
}

test("an IPC-feed approval reaches the phone with omp's own choices, and the phone's pick answers omp", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await omp.ask(requested("a1"));

  const asked = await ipc.next("interaction");
  expect(asked).toMatchObject({
    sessionId: "s1",
    payload: {
      kind: "approval",
      tool: "edit",
      reason: "Path: src/a.ts",
      choices: [
        "Approve Directory: ~/src",
        "Approve File",
        "Always Approve Directory: ~/src",
        "Always Approve File",
        "Approve Once",
        "Approve edit for this session",
        "Deny",
      ],
      decisions: ["allow", "allow", "allow", "allow", "allow", "allow", "deny"],
      terminal: true,
    },
  });
  // The card is the wait the phone and the push show; no attention besides.
  expect(ipc.seen.filter((f) => f.t === "attention")).toEqual([]);

  (await ipc.conn).send({
    t: "interactionReply",
    sessionId: "s1",
    id: asked.id,
    response: {
      kind: "approval",
      decision: "allow",
      choice: "Always Approve Directory: ~/src",
    },
  });
  await omp.approvals.answered;
  expect(omp.approvals.answers).toEqual([
    ["a1", { grant: "folder", always: true }],
  ]);
});

test("a pick that contradicts its decision answers by the decision alone", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  const conn = await ipc.conn;

  await omp.ask(requested("a1"));
  const first = await ipc.next("interaction");
  conn.send({
    t: "interactionReply",
    sessionId: "s1",
    id: first.id,
    response: { kind: "approval", decision: "deny", choice: "Approve File" },
  });
  await omp.approvals.answered;

  await omp.ask(requested("a2"));
  const second = await ipc.next("interaction", (f) => f.id !== first.id);
  conn.send({
    t: "interactionReply",
    sessionId: "s1",
    id: second.id,
    response: { kind: "approval", decision: "allow" },
  });
  await omp.approvals.answered;
  expect(omp.approvals.answers).toEqual([
    ["a1", "deny"],
    ["a2", "once"],
  ]);
});

test("an approval answered at the desk, or aborted, withdraws the phone's card", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");

  await omp.ask(requested("a1"));
  const desk = await ipc.next("interaction");
  await omp.fire("tool_approval_resolved", resolvedAtDesk("a1"));
  expect(
    await ipc.next("interactionEnd", (f) => f.id === desk.id),
  ).toMatchObject({ sessionId: "s1", reason: "cancelled" });

  const call = new AbortController();
  await omp.ask(requested("a2", { signal: call.signal }));
  const aborted = await ipc.next("interaction", (f) => f.id !== desk.id);
  call.abort();
  expect(
    await ipc.next("interactionEnd", (f) => f.id === aborted.id),
  ).toMatchObject({ sessionId: "s1", reason: "cancelled" });
  expect(omp.approvals.answers).toEqual([]);
});

test("a bridge that attaches late asks about the approvals omp still waits on", async () => {
  const ipc = await listen();
  const approvals = new Approvals();
  approvals.open.set("a1", requested("a1"));
  const omp = loadBridge("feed", ipc.path, approvals);
  await omp.fire("session_start");

  const asked = await ipc.next("interaction");
  expect(asked.payload).toMatchObject({ kind: "approval", tool: "edit" });
  (await ipc.conn).send({
    t: "interactionReply",
    sessionId: "s1",
    id: asked.id,
    response: { kind: "approval", decision: "allow", choice: "Approve Once" },
  });
  await approvals.answered;
  expect(approvals.answers).toEqual([["a1", "once"]]);
});

test("an approval only the desk can answer raises no card, only the attention", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await omp.fire(
    "tool_approval_requested",
    requested("a1", { answerable: false }),
  );

  expect(await ipc.next("attention")).toMatchObject({
    sessionId: "s1",
    reason: "approval",
  });
  expect(ipc.seen.filter((f) => f.t === "interaction")).toEqual([]);
});

test("a Collab session raises nothing from the bridge: the room carries omp's dialog", async () => {
  const ipc = await listen();
  const omp = loadBridge("collab", ipc.path);
  await omp.fire("session_start");
  await omp.ask(requested("a1"));
  // A frame sent after the approval: nothing came before it.
  await omp.fire("session_clear");
  await ipc.next("transcriptCleared");

  expect(
    ipc.seen.filter((f) => f.t === "interaction" || f.t === "attention"),
  ).toEqual([]);
});

test("a relaunch that still carries the retired --omp-remote-approval flag runs no tools", async () => {
  // omp's `/restart` replays the old launch, `--approval-mode yolo` included.
  const asking = loadBridge("feed", ipcAddr(), new Approvals(), "write");
  expect(await asking.toolCall("read", { path: "src/a.ts" })).toEqual({
    block: true,
    reason:
      "omp-remote: read blocked. This session was launched with the retired --omp-remote-approval flag and runs with omp's tool approval off. Ask the user to start a new session.",
  });

  const yolo = loadBridge("collab", ipcAddr(), new Approvals(), "yolo");
  expect(await yolo.toolCall("bash", { command: "ls" })).toBeUndefined();
  const plain = loadBridge("feed", ipcAddr());
  expect(await plain.toolCall("bash", { command: "ls" })).toBeUndefined();
});
