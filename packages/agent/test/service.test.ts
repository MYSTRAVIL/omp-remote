import {
  afterEach,
  expect,
  onTestFinished,
  setSystemTime,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentTranscriptFrame,
  AgentsFrame,
  AttentionFrame,
  ClientMessage,
  CommandsFrame,
  ControlFrame,
  EmbedFetchFrame,
  EmbedSetFetchFrame,
  Frame,
  HistoryFrame,
  InteractionFrame,
  InteractionReplyFrame,
  MediaChunkFrame,
  MediaInitFrame,
  ModesFrame,
  MsgFrame,
  Scheduler,
  SessionMeta,
  SpawnFrame,
  SpawnTarget,
  TodosFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import {
  BTW_INJECT_KIND,
  TOOL_OUTPUT_CHUNK_CHARS,
  withAttachedFiles,
} from "@omp-remote/protocol";
import { type IpcConn, connectIpc } from "@omp-remote/protocol/ipc";
import { CollabHostFrameSchema } from "../src/collab/schema";
import { CollabTranslator } from "../src/collab/translate";
import type { AgentDiagnostic } from "../src/diagnostics";
import { ModelNames } from "../src/model-names";
import { AgentService } from "../src/service";
import {
  type SpawnOptions,
  type TerminalCommand,
  spawnSession,
} from "../src/spawn";
import { TOOL_OUTPUT_RETAIN_BYTES } from "../src/tool-outputs";
import { launchHandlerPath } from "../src/vscode-launch";
import { devClientSocket, testDevClient } from "./helpers/dev-client";

let svc: AgentService | undefined;
const roots: string[] = [];
afterEach(async () => {
  await svc?.stop();
  svc = undefined;
  setSystemTime();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** A temp omp agent dir whose session store holds `sessions`, each with a
 *  first prompt when it names one. */
function sessionStore(
  sessions: { id: string; cwd: string; prompt?: string }[],
): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-store-"));
  roots.push(root);
  const dir = join(root, "sessions", "-proj");
  mkdirSync(dir, { recursive: true });
  for (const { id, cwd, prompt } of sessions) {
    const lines = [
      { type: "title", v: 1, title: `title ${id}`, pad: "  " },
      {
        type: "session",
        version: 3,
        id,
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd,
      },
      ...(prompt === undefined
        ? []
        : [
            {
              type: "message",
              message: {
                role: "user",
                content: [{ type: "text", text: prompt }],
              },
            },
          ]),
    ];
    writeFileSync(
      join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
  }
  return root;
}
const STORED_A = "aaaaaaaa-0000-4000-8000-000000000001";
const STORED_B = "bbbbbbbb-0000-4000-8000-000000000002";

function ipcAddr() {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\omp-remote-svc-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-svc-${Math.random().toString(36).slice(2)}.sock`,
      );
}
const meta: SessionMeta = {
  id: "s1",
  cwd: "/x/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 3,
  startedAt: 0,
};

function wsOpen(ws: WebSocket): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  ws.addEventListener("open", () => resolve(), { once: true });
  return promise;
}
function wsRecv(ws: WebSocket): Promise<ClientMessage> {
  const { promise, resolve } = Promise.withResolvers<ClientMessage>();
  ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), {
    once: true,
  });
  return promise;
}
async function awaitSessionListed(ws: WebSocket, id: string): Promise<void> {
  let snap = await wsRecv(ws);
  while (!(snap.t === "sessions" && snap.sessions.some((s) => s.id === id)))
    snap = await wsRecv(ws);
}

async function until(condition: () => boolean, steps = 50): Promise<void> {
  for (let step = 0; step < steps && !condition(); step++)
    await new Promise<void>((resolve) => setImmediate(resolve));
}

test("registered session appears in the client snapshot", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    devClient: testDevClient,
  });
  await svc.start();

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });

  const ws = devClientSocket(svc.boundPort);
  await wsOpen(ws);
  await awaitSessionListed(ws, "s1");
  ws.close();
  session.close();
});

test("every replay opens with the agent's build and its control acks, and a replayStart without a build when it has none", () => {
  // An agent dir without omp-manager's launch handler: the terminal only.
  const agentDir = sessionStore([]);
  const replayStart = (build?: { build?: string; version: string }) => {
    svc = new AgentService({
      token: "tok",
      ipcPath: ipcAddr(),
      agentDir,
      ...(build ? { build } : {}),
    });
    const start = svc.replay()[0];
    if (start?.t !== "replayStart") throw new Error("expected a replayStart");
    const { features, ...rest } = start;
    expect(features).toBeArray();
    return rest;
  };
  const terminalOnly: {
    spawnTargets: { default: SpawnTarget; available: SpawnTarget[] };
  } = { spawnTargets: { default: "terminal", available: ["terminal"] } };
  expect(replayStart({ build: "abc1234", version: "0.4.0" })).toEqual({
    t: "replayStart",
    build: "abc1234",
    version: "0.4.0",
    controlAcks: true,
    ...terminalOnly,
  });
  // A build with no commit (no git) still names its version.
  expect(replayStart({ version: "0.4.0" })).toEqual({
    t: "replayStart",
    version: "0.4.0",
    controlAcks: true,
    ...terminalOnly,
  });
  expect(replayStart()).toEqual({
    t: "replayStart",
    controlAcks: true,
    ...terminalOnly,
  });
});

/** Write omp-manager's launch handler file into `agentDir`, naming `launcher`. */
function writeLaunchHandler(agentDir: string, launcher: string): void {
  writeFileSync(
    launchHandlerPath(agentDir),
    JSON.stringify({
      v: 1,
      extension: "mystravil.omp-manager",
      version: "0.4.0",
      launcher,
      updatedAt: 1_794_700_000_000,
    }),
  );
}

test("replayStart offers VS Code only while omp-manager's launch handler is valid, and names agent.spawnIn as the default", () => {
  const agentDir = sessionStore([]);
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    spawnIn: "vscode",
  });
  const targets = () => {
    const start = svc?.replay()[0];
    return start?.t === "replayStart" ? start.spawnTargets : undefined;
  };
  // The default stands even while VS Code cannot be used.
  expect(targets()).toEqual({ default: "vscode", available: ["terminal"] });
  // A launcher that is not an existing file is no handler.
  writeLaunchHandler(agentDir, join(agentDir, "no-such-Code.exe"));
  expect(targets()).toEqual({ default: "vscode", available: ["terminal"] });
  writeLaunchHandler(agentDir, process.execPath);
  expect(targets()).toEqual({
    default: "vscode",
    available: ["terminal", "vscode"],
  });
  // Read on every replay: a handler that goes away is no longer offered.
  rmSync(launchHandlerPath(agentDir));
  expect(targets()).toEqual({ default: "vscode", available: ["terminal"] });
});

test("client prompt is routed to the owning session's IPC conn", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    devClient: testDevClient,
  });
  await svc.start();

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  const { promise: gotDownlink, resolve } = Promise.withResolvers<Frame>();
  session.onFrame(resolve);

  const ws = devClientSocket(svc.boundPort);
  await wsOpen(ws);
  // Deterministic: once the client sees s1 in a snapshot, the hello has been
  // processed and the session's IPC conn is registered for routing.
  await awaitSessionListed(ws, "s1");
  ws.send(
    JSON.stringify({ t: "prompt", sessionId: "s1", text: "hi", mode: "steer" }),
  );

  expect(await gotDownlink).toEqual({
    t: "prompt",
    sessionId: "s1",
    text: "hi",
    mode: "steer",
  });
  ws.close();
  session.close();
});

test("a subscriber receives the initial snapshot, live snapshots, and relayed frames", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const got: ClientMessage[] = [];
  const unsub = svc.subscribe((m) => got.push(m));
  // The initial push is a snapshot (empty session list here).
  expect(got).toEqual([
    { t: "sessions", sessions: [], historyAllProjects: true },
  ]);

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  // A registry change fans a fresh snapshot to the subscriber.
  const listed = Promise.withResolvers<void>();
  const relayed = Promise.withResolvers<ClientMessage>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === "s1"))
      listed.resolve();
    if (m.t === "msg") relayed.resolve(m);
  });
  await listed.promise;
  expect(got.some((m) => m.t === "sessions" && m.sessions.length === 1)).toBe(
    true,
  );

  // A bridge msg frame is relayed to subscribers as an object.
  session.send({
    t: "msg",
    sessionId: "s1",
    phase: "update",
    msgId: "m1",
    role: "assistant",
    text: "hi",
  });
  expect(await relayed.promise).toEqual({
    t: "msg",
    sessionId: "s1",
    phase: "update",
    msgId: "m1",
    role: "assistant",
    text: "hi",
    at: expect.any(Number),
  });

  unsub();
  session.close();
});

test("deliverDownlink routes a prompt to the owning session's IPC conn", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  const gotDownlink = Promise.withResolvers<Frame>();
  session.onFrame(gotDownlink.resolve);

  const listed = Promise.withResolvers<void>();
  const unsub = svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });
  await listed.promise;

  svc.deliverDownlink({
    t: "prompt",
    sessionId: "s1",
    text: "go",
    mode: "steer",
  });
  expect(await gotDownlink.promise).toEqual({
    t: "prompt",
    sessionId: "s1",
    text: "go",
    mode: "steer",
  });

  // An unknown session is a no-op, not a crash.
  svc.deliverDownlink({ t: "interrupt", sessionId: "nope" });

  unsub();
  session.close();
});

test("serviceTier control routes to the IPC feed conn", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  const received = Promise.withResolvers<Frame>();
  session.onFrame(received.resolve);

  const listed = Promise.withResolvers<void>();
  const unsub = svc.subscribe((message) => {
    if (message.t === "sessions" && message.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });
  await listed.promise;

  svc.deliverDownlink({ t: "serviceTier", sessionId: "s1", enabled: true });

  expect(await received.promise).toMatchObject({
    t: "serviceTier",
    enabled: true,
  });
  unsub();
  session.close();
});

test("jobs frame from the bridge is relayed to clients", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const received = Promise.withResolvers<ClientMessage>();
  const listed = Promise.withResolvers<void>();
  svc.subscribe((message) => {
    if (message.t === "jobs") received.resolve(message);
    if (message.t === "sessions" && message.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });
  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  await listed.promise;
  session.send({
    t: "jobs",
    sessionId: "s1",
    running: [
      { id: "j1", type: "task", label: "x", status: "running", startMs: 1 },
    ],
    recent: 0,
  });

  expect(await received.promise).toMatchObject({
    t: "jobs",
    sessionId: "s1",
  });
  session.close();
});
test("downlink media frames are relayed on the feed path", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const received = Promise.withResolvers<ClientMessage>();
  const listed = Promise.withResolvers<void>();
  svc.subscribe((message) => {
    if (message.t === "mediaInit") received.resolve(message);
    if (message.t === "sessions" && message.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });

  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  await listed.promise;
  session.send({
    t: "mediaInit",
    sessionId: "s1",
    mediaId: "s1:0",
    anchor: { kind: "message", msgId: "a1" },
    mimeType: "image/png",
    size: 12,
    totalChunks: 1,
  });

  expect(await received.promise).toMatchObject({
    t: "mediaInit",
    sessionId: "s1",
    mediaId: "s1:0",
    anchor: { kind: "message", msgId: "a1" },
  });
  session.close();
});

test("a control failure from a feed bridge reaches clients", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const received = Promise.withResolvers<ClientMessage>();
  const listed = Promise.withResolvers<void>();
  svc.subscribe((message) => {
    if (message.t === "controlError") received.resolve(message);
    if (message.t === "sessions" && message.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });
  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  await listed.promise;
  session.send({
    t: "controlError",
    sessionId: "s1",
    action: "compact",
    code: "control-failed",
    message: "Compaction failed.",
  });

  expect(await received.promise).toEqual({
    t: "controlError",
    sessionId: "s1",
    action: "compact",
    code: "control-failed",
    message: "Compaction failed.",
  });
  session.close();
});

test("downlink media frames are dropped on the prompt-control path", async () => {
  // Media travels only on the feed (Collab) path, not prompt-control.
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  // A subscriber that never sees the media frame proves it was dropped.
  let sawMedia = false;
  svc.subscribe((message) => {
    if (message.t === "mediaInit") sawMedia = true;
  });

  const control = await connectIpc(path, "tok");
  control.send({
    t: "hello",
    token: "tok",
    session: meta,
    role: "prompt-control",
  });
  control.send({
    t: "mediaInit",
    sessionId: "s1",
    mediaId: "s1:0",
    anchor: { kind: "message", msgId: "a1" },
    mimeType: "image/png",
    size: 12,
    totalChunks: 1,
  });

  // The frame is dropped, so sawMedia remains false.
  expect(sawMedia).toBe(false);
  control.close();
});

test("deliverDownlink launches a session on a spawn frame", async () => {
  const path = ipcAddr();
  const calls: Array<{
    cwd: string;
    model?: string;
    thinkingLevel?: string;
    approvalMode?: string;
    spawnId?: string;
  }> = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    spawn: (opts) => {
      calls.push({
        cwd: opts.cwd,
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        approvalMode: opts.approvalMode,
        spawnId: opts.spawnId,
      });
      return { route: "terminal" };
    },
  });
  await svc.start();

  svc.deliverDownlink({
    t: "spawn",
    machineId: "m1",
    cwd: "/x/proj",
    model: "opus",
    thinkingLevel: "high",
    approvalMode: "yolo",
    spawnId: "spawn-nonce-1",
  });

  expect(calls).toEqual([
    {
      cwd: "/x/proj",
      model: "opus",
      thinkingLevel: "high",
      approvalMode: "yolo",
      spawnId: "spawn-nonce-1",
    },
  ]);
});

test("a spawn launches the omp that agent.ompBin names", async () => {
  const launched: Array<string | undefined> = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    ompBin: "C:/tools/omp/omp.exe",
    spawn: (opts) => {
      launched.push(opts.ompBin);
      return { route: "terminal" };
    },
  });
  await svc.start();

  svc.deliverDownlink({
    t: "spawn",
    machineId: "m1",
    cwd: "/x/proj",
    approvalMode: "yolo",
    spawnId: "spawn-nonce-1",
  });

  expect(launched).toEqual(["C:/tools/omp/omp.exe"]);
});

test("a spawn opens where the phone says, else where agent.spawnIn says, and its log names the route", async () => {
  const agentDir = sessionStore([]);
  const asked: SpawnOptions[] = [];
  const outcomes: AgentDiagnostic[] = [];
  const logged = Promise.withResolvers<void>();
  const spawnFrame = (openIn?: SpawnFrame["openIn"]) => ({
    t: "spawn" as const,
    machineId: "m1",
    cwd: "/x/proj",
    approvalMode: "yolo" as const,
    spawnId: "spawn-nonce-1",
    ...(openIn === undefined ? {} : { openIn }),
  });
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    spawnIn: "vscode",
    spawn: (opts) => {
      asked.push(opts);
      return opts.openIn === "vscode"
        ? { route: "terminal-fallback", fallback: "unclaimed" }
        : { route: "terminal" };
    },
    diagnostic: (event) => {
      if (event.event !== "session_spawned") return;
      outcomes.push(event);
      if (outcomes.length === 2) logged.resolve();
    },
  });
  svc.deliverDownlink(spawnFrame());
  svc.deliverDownlink(spawnFrame("terminal"));
  await logged.promise;
  expect(asked.map((opts) => [opts.openIn, opts.agentDir])).toEqual([
    ["vscode", agentDir],
    ["terminal", agentDir],
  ]);
  expect(outcomes).toEqual([
    {
      event: "session_spawned",
      machineId: "m1",
      outcome: "launched",
      route: "terminal-fallback",
      fallback: "unclaimed",
    },
    {
      event: "session_spawned",
      machineId: "m1",
      outcome: "launched",
      route: "terminal",
    },
  ]);
  // Without agent.spawnIn the terminal is the default.
  await svc.stop();
  asked.length = 0;
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    spawn: (opts) => {
      asked.push(opts);
      return { route: "terminal" };
    },
  });
  svc.deliverDownlink(spawnFrame());
  expect(asked.map((opts) => opts.openIn)).toEqual(["terminal"]);
});

test("a spawn that fails asynchronously is logged and the agent keeps serving", async () => {
  const path = ipcAddr();
  const failed = Promise.withResolvers<AgentDiagnostic>();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    spawn: () => Promise.reject(new Error("ENOENT")),
    diagnostic: (event) => {
      if (event.event === "session_spawned") failed.resolve(event);
    },
  });
  await svc.start();

  svc.deliverDownlink({
    t: "spawn",
    machineId: "m1",
    cwd: "/x/proj",
    approvalMode: "write",
    spawnId: "spawn-nonce-2",
  });

  expect(await failed.promise).toEqual({
    event: "session_spawned",
    machineId: "m1",
    outcome: "failed",
    code: "spawn-failed",
  });
  // Still serving: a bridge can connect and gets listed.
  const listed = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === "s1"))
      listed.resolve();
  });
  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  await listed.promise;
  session.close();
});

test("a spawn frame carrying a command injection is reported failed and starts nothing", async () => {
  const failed = Promise.withResolvers<AgentDiagnostic>();
  const launched: TerminalCommand[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    // The real spawn path; only the final process launch is recorded.
    spawn: (opts) =>
      spawnSession({
        ...opts,
        launch: async (command) => {
          launched.push(command);
          return { pid: 1, kill: () => {} };
        },
      }),
    diagnostic: (event) => {
      if (event.event === "session_spawned") failed.resolve(event);
    },
  });
  await svc.start();

  svc.deliverDownlink({
    t: "spawn",
    machineId: "m1",
    cwd: tmpdir(),
    model: "x&calc",
    approvalMode: "yolo",
    spawnId: "spawn-nonce-3",
  });

  expect(await failed.promise).toEqual({
    event: "session_spawned",
    machineId: "m1",
    outcome: "failed",
    code: "spawn-failed",
  });
  expect(launched).toEqual([]);
});

test("a historyRequest is answered with the cwd's stored sessions, minus the running ones", async () => {
  const path = ipcAddr();
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p" },
    { id: STORED_B, cwd: "/x/p" },
    { id: "cccccccc-0000-4000-8000-000000000003", cwd: "/elsewhere" },
  ]);
  svc = new AgentService({ token: "tok", ipcPath: path, agentDir });
  await svc.start();
  // STORED_B is running now: its bridge is registered.
  const listed = Promise.withResolvers<void>();
  const history = Promise.withResolvers<HistoryFrame>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === STORED_B))
      listed.resolve();
    if (m.t === "history") history.resolve(m);
  });
  const session = await connectIpc(path, "tok");
  session.send({
    t: "hello",
    token: "tok",
    session: { ...meta, id: STORED_B },
  });
  await listed.promise;

  svc.deliverDownlink({ t: "historyRequest", cwd: "/x/p" });

  const answer = await history.promise;
  expect(answer.cwd).toBe("/x/p");
  expect(answer.entries.map((e) => [e.sessionId, e.title])).toEqual([
    [STORED_A, `title ${STORED_A}`],
  ]);
  session.close();
});

test("a historyRequest without a cwd answers every project, minus the running ones", async () => {
  const path = ipcAddr();
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p" },
    { id: STORED_B, cwd: "/x/running" },
    { id: "cccccccc-0000-4000-8000-000000000003", cwd: "/elsewhere" },
  ]);
  svc = new AgentService({ token: "tok", ipcPath: path, agentDir });
  await svc.start();
  const listed = Promise.withResolvers<void>();
  const history = Promise.withResolvers<HistoryFrame>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === STORED_B))
      listed.resolve();
    if (m.t === "history") history.resolve(m);
  });
  const session = await connectIpc(path, "tok");
  session.send({
    t: "hello",
    token: "tok",
    session: { ...meta, id: STORED_B },
  });
  await listed.promise;

  svc.deliverDownlink({ t: "historyRequest" });

  const answer = await history.promise;
  expect("cwd" in answer).toBe(false);
  expect(answer.entries.map((e) => [e.sessionId, e.cwd]).sort()).toEqual(
    [
      [STORED_A, "/x/p"],
      ["cccccccc-0000-4000-8000-000000000003", "/elsewhere"],
    ].sort(),
  );
  session.close();
});

test("hidePrompts leaves stored sessions out of history by their first prompt, while a running one stays listed", async () => {
  const path = ipcAddr();
  const scripted = "BATCH RUN: you are step 4, started 10:00.";
  const STORED_C = "cccccccc-0000-4000-8000-000000000003";
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p", prompt: "fix the parser" },
    { id: STORED_B, cwd: "/x/p", prompt: scripted },
    { id: STORED_C, cwd: "/x/p", prompt: scripted },
  ]);
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir,
    // A pattern that is not a regular expression is skipped.
    hidePrompts: ["(", "^BATCH RUN: you are step \\d+"],
  });
  await svc.start();
  // STORED_C is running now: the session list shows it.
  const listed = Promise.withResolvers<void>();
  const history = Promise.withResolvers<HistoryFrame>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === STORED_C))
      listed.resolve();
    if (m.t === "history") history.resolve(m);
  });
  const session = await connectIpc(path, "tok");
  session.send({
    t: "hello",
    token: "tok",
    session: { ...meta, id: STORED_C },
  });
  await listed.promise;

  svc.deliverDownlink({ t: "historyRequest" });

  expect((await history.promise).entries.map((e) => e.sessionId)).toEqual([
    STORED_A,
  ]);
  expect(svc.snapshot().sessions.map((s) => s.id)).toContain(STORED_C);
  session.close();
});

test("the session snapshot says this agent answers all-projects history", async () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const snapshot = svc.snapshot();
  expect(snapshot).toEqual({
    t: "sessions",
    sessions: [],
    historyAllProjects: true,
  });
});

test("a history listing that fails answers with no entries and a diagnostic", async () => {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-store-"));
  roots.push(root);
  // `sessions` is a file, so the store cannot be listed.
  writeFileSync(join(root, "sessions"), "");
  const failed = Promise.withResolvers<AgentDiagnostic>();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: root,
    diagnostic: (event) => {
      if (event.event === "history_failed") failed.resolve(event);
    },
  });
  await svc.start();
  const history = Promise.withResolvers<HistoryFrame>();
  svc.subscribe((m) => {
    if (m.t === "history") history.resolve(m);
  });

  svc.deliverDownlink({ t: "historyRequest", cwd: "C:\\x\\p" });

  expect(await history.promise).toEqual({
    t: "history",
    cwd: "C:\\x\\p",
    entries: [],
  });
  expect(await failed.promise).toEqual({
    event: "history_failed",
    code: "list-failed",
  });
});

test("a resume spawn launches only a session the store holds for that cwd", async () => {
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p" },
    { id: STORED_B, cwd: "/other" },
  ]);
  const calls: SpawnOptions[] = [];
  const outcomes: AgentDiagnostic[] = [];
  const settled = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    resumeHeld: async () => false,
    spawn: (opts) => {
      calls.push(opts);
      return { route: "terminal" };
    },
    diagnostic: (event) => {
      if (event.event !== "session_spawned") return;
      outcomes.push(event);
      if (outcomes.length === 3) settled.resolve();
    },
  });
  await svc.start();
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
  } as const;

  // Another project's session, and an id the store never held: refused.
  svc.deliverDownlink({ ...spawn, spawnId: "n1", resume: STORED_B });
  svc.deliverDownlink({
    ...spawn,
    spawnId: "n2",
    resume: "dddddddd-0000-4000-8000-000000000004",
  });
  svc.deliverDownlink({
    ...spawn,
    spawnId: "n3",
    model: "opus",
    resume: STORED_A,
  });
  await settled.promise;

  expect(calls.map((c) => [c.spawnId, c.resume])).toEqual([["n3", STORED_A]]);
  const refused: AgentDiagnostic = {
    event: "session_spawned",
    machineId: "m1",
    outcome: "failed",
    code: "resume-not-found",
  };
  expect(
    outcomes.filter(
      (e) => e.event === "session_spawned" && e.outcome === "failed",
    ),
  ).toEqual([refused, refused]);
});

test("a resume of a session another omp holds is never launched unasked", async () => {
  const path = ipcAddr();
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p" },
    { id: STORED_B, cwd: "/x/p" },
  ]);
  const calls: SpawnOptions[] = [];
  const asked: string[] = [];
  const outcomes: AgentDiagnostic[] = [];
  const answers: ClientMessage[] = [];
  let settle = Promise.withResolvers<void>();
  // STORED_A is held. omp 19.5+'s lease reads STORED_B as free: the omp
  // that holds it started before the omp daemon knew it. Asking about
  // anything else fails.
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir,
    spawn: (opts) => {
      calls.push(opts);
      return { route: "terminal" };
    },
    resumeHeld: async (sessionId) => {
      asked.push(sessionId);
      if (sessionId === STORED_A) return true;
      if (sessionId === STORED_B) return false;
      throw new Error("omp session lease failed");
    },
    diagnostic: (event) => {
      if (event.event !== "session_spawned") return;
      outcomes.push(event);
      settle.resolve();
    },
  });
  await svc.start();
  svc.subscribe((m) => {
    if (m.t === "spawnError") answers.push(m);
  });
  // STORED_B's omp runs the bridge: this host lists it.
  const listed = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === STORED_B))
      listed.resolve();
  });
  const bridge = await connectIpc(path, "tok");
  bridge.send({ t: "hello", token: "tok", session: { ...meta, id: STORED_B } });
  await listed.promise;
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
  } as const;
  const deliver = async (frame: SpawnFrame): Promise<void> => {
    settle = Promise.withResolvers<void>();
    svc?.deliverDownlink(frame);
    await settle.promise;
  };

  // Listed: the phone opens the live session, whatever the lease says, and
  // nothing launches.
  await deliver({ ...spawn, spawnId: "n1", resume: STORED_B });
  // Held by an omp this host does not list: refused until the user asks.
  await deliver({ ...spawn, spawnId: "n2", resume: STORED_A });
  expect(calls).toEqual([]);
  expect(answers).toEqual([
    { t: "spawnError", spawnId: "n1", code: "resume-live" },
    { t: "spawnError", spawnId: "n2", code: "resume-held" },
  ]);
  // The user asked for the fork: launched as a resume, with no lease check.
  await deliver({ ...spawn, spawnId: "n3", resume: STORED_A, fork: true });
  expect(calls.map((c) => [c.spawnId, c.resume])).toEqual([["n3", STORED_A]]);
  // A listed session needs no lease check.
  expect(asked).toEqual([STORED_A]);
  expect(outcomes).toEqual([
    {
      event: "session_spawned",
      machineId: "m1",
      outcome: "refused",
      code: "resume-live",
    },
    {
      event: "session_spawned",
      machineId: "m1",
      outcome: "refused",
      code: "resume-held",
    },
    {
      event: "session_spawned",
      machineId: "m1",
      outcome: "launched",
      route: "terminal",
    },
  ]);
  bridge.close();
});

test("a resume whose lease check fails, or finds it free, launches as before", async () => {
  const agentDir = sessionStore([
    { id: STORED_A, cwd: "/x/p" },
    { id: STORED_B, cwd: "/x/p" },
  ]);
  const calls: SpawnOptions[] = [];
  const answers: ClientMessage[] = [];
  let launched = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    spawn: (opts) => {
      calls.push(opts);
      launched.resolve();
      return { route: "terminal" };
    },
    // STORED_A is free; the check for STORED_B fails.
    resumeHeld: async (sessionId) => {
      if (sessionId === STORED_A) return false;
      throw new Error("omp session lease failed");
    },
  });
  await svc.start();
  svc.subscribe((m) => {
    if (m.t === "spawnError") answers.push(m);
  });
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
  } as const;
  svc.deliverDownlink({ ...spawn, spawnId: "n1", resume: STORED_A });
  await launched.promise;
  launched = Promise.withResolvers<void>();
  svc.deliverDownlink({ ...spawn, spawnId: "n2", resume: STORED_B });
  await launched.promise;
  expect(calls.map((c) => [c.spawnId, c.resume])).toEqual([
    ["n1", STORED_A],
    ["n2", STORED_B],
  ]);
  expect(answers).toEqual([]);
});

test("a spawn the host could not launch answers the phone at once, with its reason", async () => {
  const agentDir = sessionStore([{ id: STORED_A, cwd: "/x/p" }]);
  const answers: ClientMessage[] = [];
  let answered = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir,
    resumeHeld: async () => false,
    // The real spawn, with no terminal and a launcher that must not run.
    spawn: (opts) =>
      spawnSession({
        ...opts,
        platform: "linux",
        posixTerminal:
          opts.spawnId === "n3" ? null : "/usr/bin/x-terminal-emulator",
        launch: () => Promise.reject(new Error("launcher exited")),
      }),
  });
  await svc.start();
  svc.subscribe((m) => {
    if (m.t !== "spawnError") return;
    answers.push(m);
    answered.resolve();
  });
  const spawn = {
    t: "spawn",
    machineId: "m1",
    approvalMode: "write",
  } as const;
  const deliver = async (frame: SpawnFrame): Promise<void> => {
    answered = Promise.withResolvers<void>();
    svc?.deliverDownlink(frame);
    await answered.promise;
  };
  await deliver({ ...spawn, spawnId: "n1", cwd: "/x/p", resume: STORED_B });
  await deliver({ ...spawn, spawnId: "n2", cwd: "relative/dir" });
  await deliver({ ...spawn, spawnId: "n3", cwd: "/" });
  await deliver({ ...spawn, spawnId: "n4", cwd: "/" });
  expect(
    answers.map((a) => a.t === "spawnError" && [a.spawnId, a.code]),
  ).toEqual([
    ["n1", "resume-not-found"],
    ["n2", "bad-cwd"],
    ["n3", "no-terminal"],
    ["n4", "spawn-failed"],
  ]);
  const last = answers.at(-1);
  expect(last?.t === "spawnError" && last.detail).toBe("launcher exited");
});

test("prompt control registered before Collab stays out of the session feed", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  const promptFrames: Frame[] = [];
  const gotPrompts = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
    if (frame.t === "prompt") {
      promptFrames.push(frame);
      if (promptFrames.length === 2) gotPrompts.resolve();
    }
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await ready.promise;
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [],
    historyAllProjects: true,
  });

  const collabFrames: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    collabFrames.push(frame),
  );
  // Its bridge is connected, and declared no controls.
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: [] }],
    historyAllProjects: true,
  });

  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "queue",
    mode: "followUp",
  });
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "steer",
    mode: "steer",
  });
  expect(collabFrames).toEqual([]);
  await gotPrompts.promise;
  expect(promptFrames).toEqual([
    {
      t: "prompt",
      sessionId: meta.id,
      text: "queue",
      mode: "followUp",
    },
    {
      t: "prompt",
      sessionId: meta.id,
      text: "steer",
      mode: "steer",
    },
  ]);

  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  expect(collabFrames).toEqual([{ t: "interrupt", sessionId: meta.id }]);
  registration.close();
  control.close();
});

test("closing a superseded collab registration keeps the newer one listed and routed", () => {
  // A restarted omp process re-hosts the same session id; the controller
  // attaches the new room before reaping the old adapter.
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const stale = svc.registerCollabSession(meta, () => {});
  const current: Frame[] = [];
  const restarted = { ...meta, pid: 4 };
  svc.registerCollabSession(restarted, (frame) => current.push(frame));

  stale.close();

  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [restarted],
    historyAllProjects: true,
  });
  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  expect(current).toEqual([{ t: "interrupt", sessionId: meta.id }]);
});

/** Timers fire only when the test calls `fire()`. */
function manualScheduler() {
  const timers = new Set<() => void>();
  const scheduler: Scheduler = {
    setTimer(fn) {
      timers.add(fn);
      return () => timers.delete(fn);
    },
    setInterval() {
      return () => {};
    },
  };
  const fire = () => {
    const due = [...timers];
    timers.clear();
    for (const fn of due) fn();
  };
  return { scheduler, fire };
}

async function openPromptControl(
  path: string,
  session: SessionMeta,
  capabilities?: string[],
) {
  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session,
    ...(capabilities ? { capabilities } : {}),
  });
  await ready.promise;
  return control;
}

/** Every frame a bridge conn receives, plus a wait for the first matching one. */
function inbox(conn: IpcConn) {
  const frames: Frame[] = [];
  const waiters = new Set<{
    match: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
  }>();
  conn.onFrame((frame) => {
    frames.push(frame);
    for (const w of waiters) {
      if (!w.match(frame)) continue;
      waiters.delete(w);
      w.resolve(frame);
    }
  });
  const next = (match: (f: Frame) => boolean): Promise<Frame> => {
    const already = frames.find(match);
    if (already) return Promise.resolve(already);
    const { promise, resolve } = Promise.withResolvers<Frame>();
    waiters.add({ match, resolve });
    return promise;
  };
  return { frames, next };
}

test("a jobs frame from a prompt-control bridge is relayed to clients", async () => {
  // Collab carries no async-job snapshot; the prompt-control bridge supplies it.
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const received = Promise.withResolvers<ClientMessage>();
  svc.subscribe((message) => {
    if (message.t === "jobs") received.resolve(message);
  });
  const control = await openPromptControl(path, meta);
  const jobs: Frame = {
    t: "jobs",
    sessionId: "s1",
    running: [
      { id: "bg_5", type: "bash", label: "x", status: "running", startMs: 1 },
    ],
    recent: 2,
  };
  control.send(jobs);

  expect(await received.promise).toEqual(jobs);
  control.close();
});

test.each([
  ["prompt-control", true],
  ["feed", false],
] as const)(
  "closeSession reaches a capable %s bridge",
  async (_role, promptControl) => {
    const path = ipcAddr();
    svc = new AgentService({ token: "tok", ipcPath: path });
    await svc.start();
    const errors: ClientMessage[] = [];
    svc.subscribe((message) => {
      if (message.t === "controlError") errors.push(message);
    });
    let bridge: IpcConn;
    if (promptControl) {
      bridge = await openPromptControl(path, meta, ["closeSession"]);
    } else {
      const listed = Promise.withResolvers<void>();
      const unsubscribe = svc.subscribe((m) => {
        if (m.t === "sessions" && m.sessions.some((s) => s.id === meta.id))
          listed.resolve();
      });
      bridge = await connectIpc(path, "tok");
      bridge.send({
        t: "hello",
        token: "tok",
        session: meta,
        capabilities: ["closeSession"],
      });
      await listed.promise;
      unsubscribe();
    }
    const got = inbox(bridge);

    svc.deliverDownlink({ t: "closeSession", sessionId: "s1" });

    expect(await got.next((f) => f.t === "closeSession")).toEqual({
      t: "closeSession",
      sessionId: "s1",
    });
    expect(errors).toEqual([]);
    bridge.close();
  },
);

test("closeSession is withheld from a bridge without the capability and the phone is told why", async () => {
  const path = ipcAddr();
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();
  const error = Promise.withResolvers<ClientMessage>();
  svc.subscribe((message) => {
    if (message.t === "controlError") error.resolve(message);
  });
  // An older bridge: no capabilities in its hello. Its decoder would drop the
  // socket on an unknown frame type.
  const control = await openPromptControl(path, meta);
  const got = inbox(control);

  svc.deliverDownlink({ t: "closeSession", sessionId: "s1" });

  expect(await error.promise).toEqual({
    t: "controlError",
    sessionId: "s1",
    action: "closeSession",
    code: "close-unsupported",
    message:
      "This session's remote bridge is too old to end it from the phone. Restart OMP once to enable End session.",
  });
  // Frames arrive in order: once a later prompt lands, a closeSession sent
  // before it would already be in the inbox.
  svc.deliverDownlink({
    t: "prompt",
    sessionId: "s1",
    text: "still here",
    mode: "steer",
  });
  await got.next((f) => f.t === "prompt");
  expect(got.frames.map((f) => f.t)).not.toContain("closeSession");
  expect(diagnostics).toContainEqual({
    event: "control_outcome",
    action: "closeSession",
    sessionId: "s1",
    route: "ipc-prompt-control",
    outcome: "rejected",
    execution: "unconfirmed",
    code: "close-unsupported",
  });
  control.close();
});

test("closeSession for a session with no bridge reports close-unsupported", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const errors: ClientMessage[] = [];
  svc.subscribe((message) => {
    if (message.t === "controlError") errors.push(message);
  });
  svc.registerCollabSession(meta, () => {});

  svc.deliverDownlink({ t: "closeSession", sessionId: "s1" });

  expect(errors).toMatchObject([
    { t: "controlError", action: "closeSession", code: "close-unsupported" },
  ]);
});

/** A prompt-control bridge for `session` whose inbox records every frame the
 *  host sends it from its hello on, ready once the host said so. */
async function helloPromptControl(
  path: string,
  session: SessionMeta,
  capabilities: string[],
) {
  const conn = await connectIpc(path, "tok");
  const got = inbox(conn);
  conn.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session,
    capabilities,
  });
  await got.next((f) => f.t === "promptControlReady");
  return { conn, got };
}

const ALL_CONTROLS = [
  "closeSession",
  "setMode",
  "renameSession",
  "files",
  "commands",
];

test("the session list offers the controls of a session's connected bridge, and none once it is gone", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const registration = svc.registerCollabSession(meta, () => {});
  // A Collab room alone has no bridge to take controls.
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [meta],
    historyAllProjects: true,
  });
  const lists: SessionMeta[][] = [];
  svc.subscribe((m) => {
    if (m.t === "sessions") lists.push(m.sessions);
  });

  const control = await openPromptControl(path, meta, ALL_CONTROLS);
  // The phone hears it as soon as the bridge is up.
  expect(lists.at(-1)).toEqual([{ ...meta, controls: ALL_CONTROLS }]);

  control.close();
  await until(() => lists.at(-1)?.[0]?.controls === undefined);
  expect(lists.at(-1)).toEqual([meta]);
  registration.close();
});

test("setMode and renameSession reach a bridge that declared them, acked like every control and acted on once", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const control = await openPromptControl(path, meta, ALL_CONTROLS);
  const got = inbox(control);
  const setMode: ControlFrame = {
    t: "setMode",
    sessionId: meta.id,
    request: { mode: "goal", action: "enter", objective: "Ship the release" },
    clientId: "c1",
  };
  const rename: ControlFrame = {
    t: "renameSession",
    sessionId: meta.id,
    name: "Release prep",
    clientId: "c2",
  };

  svc.deliverDownlink(setMode);
  svc.deliverDownlink(rename);
  // The phone sends it again: the link dropped before it heard the ack.
  svc.deliverDownlink(setMode);
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "go on",
    mode: "steer",
  });
  await got.next((f) => f.t === "prompt");

  expect(got.frames.filter((f) => f.t !== "prompt")).toEqual([setMode, rename]);
  expect(
    sent.filter((m) => m.t === "controlAck" || m.t === "controlError"),
  ).toEqual([
    { t: "controlAck", clientId: "c1" },
    { t: "controlAck", clientId: "c2" },
    { t: "controlAck", clientId: "c1" },
  ]);
  control.close();
});

test("setMode and renameSession are withheld from a session whose bridge did not declare them, and the phone is told to restart omp", async () => {
  const path = ipcAddr();
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  // A bridge from before these controls: its decoder would drop the socket
  // on either frame.
  const control = await openPromptControl(path, meta, ["closeSession"]);
  const got = inbox(control);
  // A Collab session with no bridge at all, long after the host started: a
  // bridge that is only reconnecting would be back by now.
  const roomOnly: SessionMeta = { ...meta, id: "s2" };
  const registration = svc.registerCollabSession(roomOnly, () => {});
  setSystemTime(Date.now() + 31_000);

  svc.deliverDownlink({
    t: "setMode",
    sessionId: meta.id,
    request: { mode: "plan", action: "enter" },
    clientId: "c1",
  });
  svc.deliverDownlink({
    t: "renameSession",
    sessionId: roomOnly.id,
    name: "Release prep",
    clientId: "c2",
  });

  expect(
    sent.filter((m) => m.t === "controlAck" || m.t === "controlError"),
  ).toMatchObject([
    {
      t: "controlError",
      sessionId: meta.id,
      action: "setMode",
      code: "unsupported",
    },
    { t: "controlAck", clientId: "c1" },
    {
      t: "controlError",
      sessionId: roomOnly.id,
      action: "renameSession",
      code: "unsupported",
    },
    { t: "controlAck", clientId: "c2" },
  ]);
  // Frames arrive in order: a later prompt lands after anything sent before.
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "still here",
    mode: "steer",
  });
  await got.next((f) => f.t === "prompt");
  expect(got.frames.map((f) => f.t)).toEqual(["prompt"]);
  expect(diagnostics).toContainEqual({
    event: "control_outcome",
    action: "setMode",
    sessionId: meta.id,
    route: "ipc-prompt-control",
    outcome: "rejected",
    execution: "unconfirmed",
    code: "unsupported",
  });
  registration.close();
  control.close();
});

test("a control for a session that no longer runs says so, never to restart omp", () => {
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    diagnostic: (event) => diagnostics.push(event),
  });
  const errors: ClientMessage[] = [];
  svc.subscribe((m) => {
    if (m.t === "controlError") errors.push(m);
  });
  const sessionId = "gone";
  const controls: Exclude<ControlFrame, { t: "spawn" | "rewindCancel" }>[] = [
    { t: "closeSession", sessionId, clientId: "c1" },
    {
      t: "setMode",
      sessionId,
      request: { mode: "plan", action: "enter" },
      clientId: "c2",
    },
    { t: "renameSession", sessionId, name: "New name", clientId: "c3" },
    { t: "cancelJob", sessionId, jobId: "j1", clientId: "c4" },
    { t: "rewindTo", sessionId, target: { row: "m:u1" }, clientId: "c5" },
  ];
  for (const frame of controls) svc.deliverDownlink(frame);
  expect(errors).toEqual(
    controls.map((frame) => ({
      t: "controlError",
      sessionId,
      action: frame.t,
      code: "control-failed",
      message: "This session is no longer running.",
      clientId: frame.clientId,
    })),
  );
  expect(diagnostics.map((d) => "code" in d && d.code)).toEqual(
    controls.map(() => "session-not-found"),
  );
});

test("a control for a Collab session whose bridge is reconnecting says to try again, not to restart omp", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const errors: ClientMessage[] = [];
  svc.subscribe((m) => {
    if (m.t === "controlError") errors.push(m);
  });
  const registration = svc.registerCollabSession(meta, () => {});
  const bridge = await openPromptControl(path, meta, ALL_CONTROLS);
  bridge.close();
  await until(() => !svc?.hasPromptControl(meta.id));
  // Past the host's own start: it is the bridge it had that counts.
  setSystemTime(Date.now() + 31_000);

  svc.deliverDownlink({ t: "closeSession", sessionId: meta.id });
  expect(errors).toEqual([
    {
      t: "controlError",
      sessionId: meta.id,
      action: "closeSession",
      code: "prompt-control-unavailable",
      message:
        "This session's remote bridge is reconnecting. Try again in a moment.",
    },
  ]);
  registration.close();
});

/** A Collab room's `state`: it names the model, never the fast mode. */
function roomState(modelId: string): UplinkFrame {
  return {
    t: "state",
    sessionId: meta.id,
    model: "Model",
    modelId,
    streaming: false,
    title: "T",
  };
}

/** The catalog of a bridge whose current model is `currentId`. */
function fastCatalog(currentId: string, currentFast?: boolean): Frame {
  return {
    t: "modelCatalog",
    sessionId: meta.id,
    models: [],
    roles: [],
    currentId,
    ...(currentFast === undefined ? {} : { currentFast }),
  };
}

test("a Collab session's footer shows the fast mode its bridge tells, follows it and the model, and drops it with the bridge", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir: sessionStore([]),
  });
  await svc.start();
  const shown: (boolean | undefined)[] = [];
  let next = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t !== "state") return;
    shown.push(m.fastMode);
    next.resolve();
    next = Promise.withResolvers<void>();
  });
  const replayed = () =>
    svc?.replay().flatMap((m) => (m.t === "state" ? [m.fastMode] : []));
  const registration = svc.registerCollabSession(meta, () => {});
  // The room is back before its bridge, as after a host-agent restart.
  registration.emit(roomState("anthropic/opus"));
  expect(shown).toEqual([undefined]);

  const bridge = await openPromptControl(path, meta, ["serviceTier"]);
  let changed = next.promise;
  bridge.send(fastCatalog("anthropic/opus", false));
  await changed;
  // Turned on at the desk.
  changed = next.promise;
  bridge.send(fastCatalog("anthropic/opus", true));
  await changed;
  expect(shown).toEqual([undefined, false, true]);
  // The room's own states keep it.
  registration.emit(roomState("anthropic/opus"));
  expect(shown).toEqual([undefined, false, true, true]);
  expect(replayed()).toEqual([true]);

  // Another provider's model: the room tells first, then the bridge.
  registration.emit(roomState("openai/gpt"));
  expect(shown.at(-1)).toBeUndefined();
  changed = next.promise;
  bridge.send(fastCatalog("openai/gpt", false));
  await changed;
  expect(shown.at(-1)).toBe(false);
  // A model with no fast mode: the bridge tells first, then the room.
  changed = next.promise;
  bridge.send(fastCatalog("local/llama"));
  await changed;
  expect(shown.at(-1)).toBeUndefined();
  registration.emit(roomState("local/llama"));
  expect(replayed()).toEqual([undefined]);

  // Back to the first, and the bridge goes: nothing could switch it.
  registration.emit(roomState("anthropic/opus"));
  changed = next.promise;
  bridge.send(fastCatalog("anthropic/opus", true));
  await changed;
  expect(shown.at(-1)).toBe(true);
  changed = next.promise;
  bridge.close();
  await changed;
  expect(shown.at(-1)).toBeUndefined();
  registration.close();
});

test("the fast mode switch of a Collab session goes to its bridge, and is refused for one that would ignore it", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const errors: ClientMessage[] = [];
  svc.subscribe((m) => {
    if (m.t === "controlError") errors.push(m);
  });
  const toRoom: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (f) => toRoom.push(f));
  const fast: ControlFrame = {
    t: "serviceTier",
    sessionId: meta.id,
    enabled: true,
    clientId: "c1",
  };
  const bridge = await openPromptControl(path, meta, ["serviceTier"]);
  const got = inbox(bridge);
  svc.deliverDownlink(fast);
  expect(await got.next((f) => f.t === "serviceTier")).toEqual(fast);
  expect(errors).toEqual([]);
  bridge.close();
  await until(() => !svc?.hasPromptControl(meta.id));

  const old = await openPromptControl(path, meta, ALL_CONTROLS);
  svc.deliverDownlink({ ...fast, clientId: "c2" });
  expect(errors).toMatchObject([
    {
      sessionId: meta.id,
      action: "serviceTier",
      code: "unsupported",
      message: expect.stringContaining("Restart OMP once"),
    },
  ]);
  expect(toRoom).toEqual([]);
  old.close();
  registration.close();
});

test.each(["prompt-control", "feed"] as const)(
  "a session's modes and commands from its %s bridge are replayed, the latest of each, until the bridge goes",
  async (role) => {
    const path = ipcAddr();
    svc = new AgentService({
      token: "tok",
      ipcPath: path,
      agentDir: sessionStore([]),
    });
    await svc.start();
    // A prompt-control bridge serves a session Collab lists.
    const registration =
      role === "prompt-control"
        ? svc.registerCollabSession(meta, () => {})
        : undefined;
    const bridge =
      role === "prompt-control"
        ? await openPromptControl(path, meta, ALL_CONTROLS)
        : await openFeed(svc, path);
    const modes: ModesFrame = {
      t: "modes",
      sessionId: meta.id,
      plan: { status: "active" },
      goal: { status: "inactive" },
      controllable: true,
    };
    const commands: CommandsFrame = {
      t: "commands",
      sessionId: meta.id,
      commands: [
        { name: "skill:review", description: "Review a diff", source: "skill" },
      ],
    };
    const goal: ModesFrame = {
      ...modes,
      plan: { status: "inactive" },
      goal: { status: "active", objective: "Ship it", tokensUsed: 1200 },
    };
    const relayed: ClientMessage[] = [];
    const third = Promise.withResolvers<void>();
    svc.subscribe((m) => {
      if (m.t !== "modes" && m.t !== "commands") return;
      relayed.push(m);
      if (relayed.length === 3) third.resolve();
    });
    bridge.send(modes);
    bridge.send(commands);
    bridge.send(goal);
    await third.promise;

    expect(relayed).toEqual([modes, commands, goal]);
    const kept = () =>
      svc?.replay().filter((m) => m.t === "modes" || m.t === "commands");
    expect(kept()).toEqual([goal, commands]);

    bridge.close();
    await until(() => kept()?.length === 0);
    expect(kept()).toEqual([]);
    registration?.close();
  },
);

test("a phone spawn's start reaches its session's bridge once, as soon as that bridge takes controls", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    spawn: () => ({ route: "terminal" }),
  });
  await svc.start();
  svc.deliverDownlink({
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "yolo",
    spawnId: "nonce-1",
    start: { mode: "goal", objective: "Fix the flaky upload test" },
  });
  const spawned: SessionMeta = { ...meta, spawnId: "nonce-1" };

  const first = await helloPromptControl(path, spawned, ALL_CONTROLS);
  expect(await first.got.next((f) => f.t === "setMode")).toEqual({
    t: "setMode",
    sessionId: meta.id,
    request: {
      mode: "goal",
      action: "enter",
      objective: "Fix the flaky upload test",
    },
  });

  // The bridge reconnects (an agent or omp hiccup): the session is not
  // started on its goal again.
  first.conn.close();
  const second = await helloPromptControl(path, spawned, ALL_CONTROLS);
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "status?",
    mode: "steer",
  });
  await second.got.next((f) => f.t === "prompt");
  expect(second.got.frames.map((f) => f.t)).toEqual([
    "promptControlReady",
    "prompt",
  ]);
  expect(first.got.frames.filter((f) => f.t === "setMode")).toHaveLength(1);
  second.conn.close();
});

test("a phone spawn's start is dropped when the spawn fails; when its bridge is too late or lacks setMode the phone is told", async () => {
  const path = ipcAddr();
  const { scheduler, fire } = manualScheduler();
  const failed = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    scheduler,
    spawn: (opts) =>
      opts.spawnId === "bad"
        ? Promise.reject(new Error("ENOENT"))
        : { route: "terminal" },
    diagnostic: (event) => {
      if (event.event === "session_spawned" && event.outcome === "failed")
        failed.resolve();
    },
  });
  await svc.start();
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const spawn = (spawnId: string) =>
    svc?.deliverDownlink({
      t: "spawn",
      machineId: "m1",
      cwd: "/x/p",
      approvalMode: "yolo",
      spawnId,
      start: { mode: "plan" },
    });

  spawn("bad");
  await failed.promise;
  spawn("late");
  // No bridge of it came up within its wait.
  fire();
  spawn("old");

  const bad = await helloPromptControl(
    path,
    { ...meta, id: "s-bad", spawnId: "bad" },
    ALL_CONTROLS,
  );
  const late = await helloPromptControl(
    path,
    { ...meta, id: "s-late", spawnId: "late" },
    ALL_CONTROLS,
  );
  // A bridge from before setMode cannot take it.
  const old = await helloPromptControl(
    path,
    { ...meta, id: "s-old", spawnId: "old" },
    ["closeSession"],
  );
  // The late one again: the phone was told, once.
  const again = await helloPromptControl(
    path,
    { ...meta, id: "s-late", spawnId: "late" },
    ALL_CONTROLS,
  );
  again.conn.close();
  for (const [id, bridge] of [
    ["s-bad", bad],
    ["s-old", old],
  ] as const) {
    svc.deliverDownlink({
      t: "prompt",
      sessionId: id,
      text: "hello",
      mode: "steer",
    });
    await bridge.got.next((f) => f.t === "prompt");
    expect(bridge.got.frames.map((f) => f.t)).toEqual([
      "promptControlReady",
      "prompt",
    ]);
  }
  expect(late.got.frames.map((f) => f.t)).toEqual(["promptControlReady"]);
  expect(sent.filter((m) => m.t === "controlError")).toMatchObject([
    {
      sessionId: "s-late",
      action: "setMode",
      code: "control-failed",
      message: "omp took too long to start, so plan mode was not turned on.",
    },
    {
      t: "controlError",
      sessionId: "s-old",
      action: "setMode",
      code: "unsupported",
    },
  ]);
  for (const { conn } of [bad, late, old]) conn.close();
});

test("an agentTranscriptFetch goes to the session's Collab adapter, whose answer is relayed and kept nowhere; any other session is answered at once", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  const routed: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    routed.push(frame),
  );
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const fetch = {
    t: "agentTranscriptFetch",
    sessionId: meta.id,
    agentId: "0-Explore",
    reqId: "r1",
  } as const;

  svc.deliverDownlink(fetch);
  expect(routed).toEqual([fetch]);
  const answer: AgentTranscriptFrame = {
    t: "agentTranscript",
    sessionId: meta.id,
    agentId: "0-Explore",
    reqId: "r1",
    frames: [
      {
        t: "msg",
        sessionId: meta.id,
        phase: "end",
        msgId: "e1",
        role: "user",
        text: "Map the upload path",
      },
    ],
    older: false,
  };
  registration.answer(answer);
  expect(sent.at(-1)).toEqual(answer);
  // A subagent's row is not the session's: nothing of it is replayed.
  expect(svc.replay()).not.toContainEqual(answer);
  expect(svc.replay().some((m) => m.t === "msg")).toBe(false);

  svc.deliverDownlink({ ...fetch, sessionId: "elsewhere", reqId: "r2" });
  expect(sent.at(-1)).toEqual({
    t: "agentTranscript",
    sessionId: "elsewhere",
    agentId: "0-Explore",
    reqId: "r2",
    frames: [],
    older: false,
    error: "This session's subagent transcripts are not available.",
  });
  // A read, not a control: nothing is acked.
  expect(sent.some((m) => m.t === "controlAck")).toBe(false);
  registration.close();
});

test("an agentChat goes to the session's Collab adapter and is acked; any other session's is refused as unsupported, naming its clientId, and acked too", () => {
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
    diagnostic: (event) => diagnostics.push(event),
  });
  const routed: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    routed.push(frame),
  );
  const sent: ClientMessage[] = [];
  // The session list may go out too; only the answers to chats count here.
  svc.subscribe((m) => {
    if (m.t === "controlError" || m.t === "controlAck") sent.push(m);
  });
  const chat = {
    t: "agentChat",
    sessionId: meta.id,
    agentId: "0-Explore",
    text: "PRIVATE_CHAT_BODY",
    clientId: "c1",
  } as const;

  svc.deliverDownlink(chat);
  expect(routed).toEqual([chat]);
  expect(sent).toEqual([{ t: "controlAck", clientId: "c1" }]);

  svc.deliverDownlink({ ...chat, sessionId: "elsewhere", clientId: "c2" });
  expect(sent.slice(1)).toEqual([
    {
      t: "controlError",
      sessionId: "elsewhere",
      action: "agentChat",
      code: "unsupported",
      message: "This session's subagents cannot take messages from the phone.",
      clientId: "c2",
    },
    { t: "controlAck", clientId: "c2" },
  ]);
  expect(routed).toEqual([chat]);
  expect(
    diagnostics.filter((event) => event.event === "control_outcome"),
  ).toEqual([
    {
      event: "control_outcome",
      action: "agentChat",
      sessionId: meta.id,
      route: "collab",
      outcome: "forwarded",
      execution: "unconfirmed",
    },
    {
      event: "control_outcome",
      action: "agentChat",
      sessionId: "elsewhere",
      route: "none",
      outcome: "rejected",
      execution: "unconfirmed",
      code: "unsupported",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_");
  registration.close();
});

test("replayStart lists agentChat among what the agent supports, so the phone offers a chat with a subagent", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  const start = svc.replay()[0];
  if (start?.t !== "replayStart") throw new Error("expected a replayStart");
  expect(start.features).toContain("agentChat");
});

test("a Collab session's agents and todos are kept, the latest of each, never settle its wait, and go with the session", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  const registration = svc.registerCollabSession(meta, () => {});
  const agents = (status: string): AgentsFrame => ({
    t: "agents",
    sessionId: meta.id,
    agents: [
      {
        id: "main",
        name: "main",
        kind: "main",
        status: "running",
        createdAt: 1,
        lastActivity: 5,
        hasTranscript: true,
      },
      {
        id: "0-Explore",
        name: "Explore",
        kind: "sub",
        parentId: "main",
        status,
        createdAt: 2,
        lastActivity: 4,
        hasTranscript: true,
        activity: "Reading the upload path",
        tokens: 5400,
      },
    ],
  });
  const todos = (status: string): TodosFrame => ({
    t: "todos",
    sessionId: meta.id,
    phases: [{ name: "Fix", tasks: [{ content: "Repro the bug", status }] }],
  });
  const wait: AttentionFrame = { ...idleWait, at: 9 };
  registration.emit(wait);
  registration.emit(agents("running"));
  registration.emit(todos("in_progress"));
  registration.emit(agents("idle"));
  registration.emit(todos("completed"));

  expect(svc.replay()).toEqual([
    REPLAY_START,
    { t: "sessions", sessions: [meta], historyAllProjects: true },
    AWAY_POLICY,
    agents("idle"),
    todos("completed"),
    wait,
    REPLAY_END,
  ]);

  registration.emit({ t: "bye", sessionId: meta.id });
  expect(
    svc.replay().filter((m) => m.t === "agents" || m.t === "todos"),
  ).toEqual([]);
  registration.close();
});

test("a running session with no transcript source is listed unreachable after the grace period", async () => {
  const path = ipcAddr();
  const { scheduler, fire } = manualScheduler();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    scheduler,
  });
  await svc.start();
  const control = await openPromptControl(path, meta, ["setMode"]);

  // Collab discovery normally attaches it within the grace period.
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [],
    historyAllProjects: true,
  });
  fire();
  // Listed with the controls its bridge declared, as a reachable one is.
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: ["setMode"], reachable: false }],
    historyAllProjects: true,
  });

  // A Collab room appears: listed normally.
  const registration = svc.registerCollabSession(meta, () => {});
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: ["setMode"] }],
    historyAllProjects: true,
  });

  // The room goes away (host stopped) while omp still runs: unreachable again.
  registration.close();
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: ["setMode"], reachable: false }],
    historyAllProjects: true,
  });

  // omp exits: gone.
  control.close();
  await until(() => {
    const snap = svc?.snapshot();
    return snap?.t === "sessions" && snap.sessions.length === 0;
  });
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [],
    historyAllProjects: true,
  });
});

test("replay backfills a fresh client with retained transcript and state", async () => {
  // A phone opening a session (or reconnecting) must see prior history and the
  // footer (effort/model), not an empty view, even for a session that streamed
  // before this client connected.
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    devClient: testDevClient,
  });
  await svc.start();

  const registration = svc.registerCollabSession(meta, () => {});
  registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "hi",
  });
  registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "a1",
    role: "assistant",
    text: "hello",
  });
  registration.emit({
    t: "state",
    sessionId: meta.id,
    model: "opus",
    thinkingLevel: "xhigh",
    streaming: false,
    title: "T",
  });

  const ws = devClientSocket(svc.boundPort);
  const frames: ClientMessage[] = [];
  const gotState = Promise.withResolvers<void>();
  ws.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as ClientMessage;
    frames.push(frame);
    if (frame.t === "state") gotState.resolve();
  });
  await gotState.promise;

  expect(frames.find((f) => f.t === "sessions")).toEqual({
    t: "sessions",
    sessions: [meta],
    historyAllProjects: true,
  });
  expect(frames.flatMap((f) => (f.t === "msg" ? [f.text] : []))).toEqual([
    "hi",
    "hello",
  ]);
  expect(frames.find((f) => f.t === "state")).toMatchObject({
    model: "opus",
    thinkingLevel: "xhigh",
  });

  ws.close();
  registration.close();
});

test("the session list carries the live title so a fresh client paints it first", async () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  await svc.start();
  const untitled = { ...meta, title: "" };
  const registration = svc.registerCollabSession(untitled, () => {});
  const lists: ClientMessage[] = [];
  svc.subscribe((msg) => {
    if (msg.t === "sessions") lists.push(msg);
  });
  const state = {
    t: "state",
    sessionId: meta.id,
    model: "opus",
    streaming: false,
  } as const;

  registration.emit({ ...state, title: "Fix the login bug" });
  // The live list is re-broadcast with the title...
  const titled: ClientMessage = {
    t: "sessions",
    sessions: [{ ...untitled, title: "Fix the login bug" }],
    historyAllProjects: true,
  };
  expect(lists.at(-1)).toEqual(titled);
  // ...and a reconnecting client's backfill leads with it.
  expect(svc.replay()[1]).toEqual(titled);

  // An empty title (omp has not named it, or a synthetic lifecycle state)
  // never blanks a known title, and an unchanged title is not re-broadcast.
  const broadcasts = lists.length;
  registration.emit({ ...state, title: "" });
  registration.emit({ ...state, title: "Fix the login bug" });
  expect(lists.length).toBe(broadcasts);
  expect(svc.snapshot()).toEqual(titled);

  registration.close();
});

test("disconnecting prompt control preserves Collab and reports prompt failure", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const collabFrames: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    collabFrames.push(frame),
  );
  const emitted: ClientMessage[] = [];
  const unsubscribe = svc.subscribe((frame) => emitted.push(frame));
  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
  });
  control.onClose(closed.resolve);
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await ready.promise;
  control.close();
  await until(() => !svc?.hasPromptControl(meta.id));
  expect(svc.hasPromptControl(meta.id)).toBe(false);
  await closed.promise;

  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [meta],
    historyAllProjects: true,
  });
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "queue",
    mode: "followUp",
  });
  expect(collabFrames).toEqual([]);
  // Its bridge served it this run: it is reconnecting, not too old.
  expect(emitted.at(-1)).toEqual({
    t: "controlError",
    sessionId: meta.id,
    action: "prompt",
    code: "prompt-control-unavailable",
    message:
      "This session's remote bridge is reconnecting. Try again in a moment.",
  });

  unsubscribe();
  registration.close();
});

test("a Collab session whose bridge never connected is told to restart OMP only after the reconnect grace", async () => {
  setSystemTime(new Date(1_000_000));
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  await svc.start();
  const registration = svc.registerCollabSession(meta, () => {});
  const errors: string[] = [];
  svc.subscribe((m) => {
    if (m.t === "controlError") errors.push(m.message);
  });
  const prompt = {
    t: "prompt",
    sessionId: meta.id,
    text: "hi",
    mode: "steer",
  } as const;
  // Just after a host-agent restart, bridges are still reconnecting.
  svc.deliverDownlink(prompt);
  setSystemTime(new Date(1_000_000 + 30_000));
  svc.deliverDownlink(prompt);
  expect(errors).toEqual([
    "This session's remote bridge is reconnecting. Try again in a moment.",
    "Queue and Steer are unavailable for this session. Restart OMP to load the updated remote bridge, then try again.",
  ]);
  registration.close();
});

test("an older prompt-control disconnect cannot evict its replacement", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const collabFrames: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    collabFrames.push(frame),
  );
  const first = await connectIpc(path, "tok");
  const firstReady = Promise.withResolvers<void>();
  const firstClosed = Promise.withResolvers<void>();
  first.onFrame((frame) => {
    if (frame.t === "promptControlReady") firstReady.resolve();
  });
  first.onClose(firstClosed.resolve);
  first.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await firstReady.promise;

  const second = await connectIpc(path, "tok");
  const secondReady = Promise.withResolvers<void>();
  const secondPrompt = Promise.withResolvers<Frame>();
  second.onFrame((frame) => {
    if (frame.t === "promptControlReady") secondReady.resolve();
    if (frame.t === "prompt") secondPrompt.resolve(frame);
  });
  second.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await secondReady.promise;
  await firstClosed.promise;

  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "after reconnect",
    mode: "steer",
  });
  expect(collabFrames).toEqual([]);
  expect(await secondPrompt.promise).toEqual({
    t: "prompt",
    sessionId: meta.id,
    text: "after reconnect",
    mode: "steer",
  });
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: [] }],
    historyAllProjects: true,
  });

  second.close();
  registration.close();
});

/** A prompt-control bridge connected to `path` for `session`, recording the
 *  frames the host sends it. */
async function promptControl(path: string, session: SessionMeta) {
  const conn = await connectIpc(path, "tok");
  const frames: Frame[] = [];
  let arrived = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  conn.onFrame((frame) => {
    frames.push(frame);
    arrived.resolve();
  });
  conn.onClose(closed.resolve);
  conn.send({ t: "hello", token: "tok", role: "prompt-control", session });
  return {
    conn,
    frames,
    closed: closed.promise,
    /** Resolves once a frame matching `match` has arrived. */
    async next(match: (frame: Frame) => boolean): Promise<Frame> {
      for (;;) {
        const found = frames.find(match);
        if (found) return found;
        arrived = Promise.withResolvers<void>();
        await arrived.promise;
      }
    },
  };
}

test("a second live omp on a session waits for the first instead of trading prompt control", async () => {
  const path = ipcAddr();
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();
  const registration = svc.registerCollabSession(meta, () => {});
  const isReady = (f: Frame) => f.t === "promptControlReady";
  const isPrompt = (f: Frame) => f.t === "prompt";

  const holder = await promptControl(path, meta);
  await holder.next(isReady);
  const parked: UplinkFrame = {
    t: "jobs",
    sessionId: meta.id,
    running: [],
    recent: 2,
  };
  const newcomer = await promptControl(path, { ...meta, pid: 99 });
  await until(() => diagnostics.some((e) => e.event === "ipc_session_parked"));
  newcomer.conn.send(parked);

  // The holder keeps the session: it is not closed, prompts reach it.
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "one",
    mode: "steer",
  });
  expect(await holder.next(isPrompt)).toMatchObject({ text: "one" });
  expect(newcomer.frames).toEqual([]);
  expect(svc.replay().some((m) => m.t === "jobs")).toBe(false);
  expect(diagnostics.filter((e) => e.event === "ipc_session_parked")).toEqual([
    { event: "ipc_session_parked", sessionId: meta.id, role: "prompt-control" },
  ]);

  // The holder's omp goes: the waiting bridge takes over with what it sent.
  holder.conn.close();
  await newcomer.next(isReady);
  expect(svc.replay()).toContainEqual(parked);
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "two",
    mode: "steer",
  });
  expect(await newcomer.next(isPrompt)).toMatchObject({ text: "two" });
  expect(holder.frames.filter(isPrompt)).toHaveLength(1);

  newcomer.conn.close();
  registration.close();
});

test("a prompt-control bridge's catalog and jobs live as long as it does", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const catalog: UplinkFrame = {
    t: "modelCatalog",
    sessionId: meta.id,
    models: [],
    roles: [],
  };
  const relayed = (t: string) => svc?.replay().some((m) => m.t === t) ?? false;

  // A restarted omp's bridge sends its catalog before the old room is reaped:
  // the old room's close keeps it.
  const old = svc.registerCollabSession(meta, () => {});
  const control = await promptControl(path, { ...meta, pid: 7 });
  await control.next((f) => f.t === "promptControlReady");
  control.conn.send(catalog);
  await until(() => relayed("modelCatalog"));
  old.close();
  const current = svc.registerCollabSession({ ...meta, pid: 7 }, () => {});
  expect(svc.replay()).toContainEqual(catalog);

  // The bridge goes (an `omp -p` run ends): its catalog goes with it.
  current.close();
  control.conn.close();
  await control.closed;
  await until(() => !svc?.hasPromptControl(meta.id));
  const again = svc.registerCollabSession(meta, () => {});
  expect(relayed("modelCatalog")).toBe(false);
  again.close();
});

test("a Collab room listed after its prompt-control bridge sent its catalog, jobs, modes and commands brings them after its listing", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const catalog: UplinkFrame = {
    t: "modelCatalog",
    sessionId: meta.id,
    models: [],
    roles: [],
    currentId: "p/m",
  };
  const jobs: UplinkFrame = {
    t: "jobs",
    sessionId: meta.id,
    running: [
      { id: "j1", type: "task", label: "x", status: "running", startMs: 1 },
    ],
    recent: 0,
  };
  const modes: UplinkFrame = {
    t: "modes",
    sessionId: meta.id,
    plan: { status: "active" },
    goal: { status: "inactive" },
    controllable: true,
  };
  const commands: UplinkFrame = {
    t: "commands",
    sessionId: meta.id,
    commands: [
      { name: "skill:review", description: "Review a diff", source: "skill" },
    ],
  };
  // A bridge reconnects to a restarted host-agent before the controller
  // finds its room: its frames go out while no list carries the session.
  const heard: ClientMessage[] = [];
  svc.subscribe((m) => heard.push(m));
  const control = await promptControl(path, meta);
  await control.next((f) => f.t === "promptControlReady");
  for (const frame of [catalog, jobs, modes, commands])
    control.conn.send(frame);
  await until(() => heard.some((m) => m.t === "commands"));

  // A phone that missed them has them not replayed.
  const replay = svc.replay();
  for (const frame of [catalog, jobs, modes, commands])
    expect(replay).not.toContainEqual(frame);
  const phone: ClientMessage[] = [];
  svc.subscribe((m) => phone.push(m));
  const listed = { ...meta, controls: [] };
  const room = svc.registerCollabSession(meta, () => {});
  // The listing comes first, so the phone places them under the session.
  expect(phone).toEqual([
    { t: "sessions", sessions: [], historyAllProjects: true },
    { t: "sessions", sessions: [listed], historyAllProjects: true },
    catalog,
    jobs,
    modes,
    commands,
  ]);

  // The room closes and comes back while the bridge stays: a phone dropped
  // the catalog with the listing, so they follow the new one.
  phone.length = 0;
  room.close();
  const back = svc.registerCollabSession(meta, () => {});
  expect(phone).toEqual([
    { t: "sessions", sessions: [], historyAllProjects: true },
    { t: "sessions", sessions: [listed], historyAllProjects: true },
    catalog,
    jobs,
    modes,
    commands,
  ]);

  // A restarted omp re-registers the room while it is still listed: nothing
  // left the list, so nothing goes again.
  phone.length = 0;
  const restarted = svc.registerCollabSession({ ...meta, pid: 4 }, () => {});
  expect(phone).toEqual([
    {
      t: "sessions",
      sessions: [{ ...listed, pid: 4 }],
      historyAllProjects: true,
    },
  ]);
  back.close();
  restarted.close();
  control.conn.close();
});

test("a restarted host-agent names a Collab room's model in the listing it sends before the room's footer and bridge come back, by the names its last run heard", async () => {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-names-"));
  roots.push(root);
  const path = join(root, "model-names.json");
  const qwen = {
    provider: "litellm-local",
    id: "qwen38-27b-w8a16",
    name: "Qwen3.8 27B",
  };
  const coder = { provider: "litellm-local", id: "coder", name: "Coder" };
  /** A room as the Collab controller lists it: its model's ids, no name. */
  const room = (id: string, model: { provider: string; id: string }) => ({
    ...meta,
    id,
    model: model.id,
    modelId: `${model.provider}/${model.id}`,
  });

  const heard = new ModelNames({ path });
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    modelNames: heard,
  });
  const registration = svc.registerCollabSession(room("s1", qwen), () => {});
  // Its name not heard yet: listed by its ids alone.
  expect(svc.snapshot().sessions).toEqual([room("s1", qwen)]);
  // The room's footer names its model, its bridge's catalog the others.
  const translator = new CollabTranslator("s1", () => {});
  const state = CollabHostFrameSchema.parse({
    t: "state",
    state: { isStreaming: false, model: qwen },
  });
  for (const frame of translator.host(state)) registration.emit(frame);
  registration.emit({
    t: "modelCatalog",
    sessionId: "s1",
    models: [
      {
        id: "litellm-local/coder",
        name: "Coder",
        provider: "litellm-local",
        efforts: [],
      },
    ],
    roles: [],
  });
  expect(svc.snapshot().sessions).toEqual([
    { ...room("s1", qwen), modelName: "Qwen3.8 27B" },
  ]);
  // Kept on disk once saved.
  await heard.learn([]);
  registration.close();
  await svc.stop();

  // Restarted, it lists the rooms before their footers or bridges are back.
  const kept = new ModelNames({ path });
  await kept.load();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    modelNames: kept,
  });
  svc.registerCollabSession(room("s1", qwen), () => {});
  svc.registerCollabSession(room("s2", coder), () => {});
  expect(svc.snapshot().sessions).toEqual([
    { ...room("s1", qwen), modelName: "Qwen3.8 27B" },
    { ...room("s2", coder), modelName: "Coder" },
  ]);
});

test("a session whose bridge sends no catalog soon after its hello has none, as the phones are told; one whose bridge sent its catalog keeps it", async () => {
  const path = ipcAddr();
  const { scheduler, fire } = manualScheduler();
  svc = new AgentService({ token: "tok", ipcPath: path, scheduler });
  await svc.start();
  const heard: ClientMessage[] = [];
  svc.subscribe((m) => heard.push(m));
  const catalog: UplinkFrame = {
    t: "modelCatalog",
    sessionId: "fed",
    models: [],
    roles: [],
    currentId: "p/m",
    configured: true,
  };
  // A Collab room whose prompt-control bridge predates catalogs, and an IPC
  // feed that sends its catalog at once.
  const room = svc.registerCollabSession(meta, () => {});
  const old = await promptControl(path, meta);
  await old.next((f) => f.t === "promptControlReady");
  const fed = await connectIpc(path, "tok");
  fed.send({ t: "hello", token: "tok", session: { ...meta, id: "fed" } });
  fed.send(catalog);
  await until(() => heard.some((m) => m.t === "modelCatalog"));
  expect(heard.filter((m) => m.t === "modelCatalog")).toEqual([catalog]);

  fire();
  const none: UplinkFrame = {
    t: "modelCatalog",
    sessionId: meta.id,
    models: [],
    roles: [],
  };
  expect(heard.filter((m) => m.t === "modelCatalog")).toEqual([catalog, none]);
  const replay = svc.replay();
  expect(replay).toContainEqual(none);
  expect(replay).toContainEqual(catalog);
  room.close();
  old.conn.close();
  fed.close();
});

test("a host-agent that just started sends no session list and answers no replay until its Collab rooms are found, then sends the list once before each replay that waited", async () => {
  const path = ipcAddr();
  const discovered = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    devClient: testDevClient,
    sessionsListed: discovered.promise,
  });
  await svc.start();
  const heard: ClientMessage[] = [];
  svc.subscribe((m) => heard.push(m));
  // A phone syncs over the uplink, a local client opens.
  const replays: ClientMessage[][] = [];
  svc.whenListed(() => replays.push(svc?.replay("sync-1") ?? []));
  const local: ClientMessage[] = [];
  const ws = devClientSocket(svc.boundPort);
  const localEnd = Promise.withResolvers<void>();
  ws.addEventListener("message", (e) => {
    const msg: ClientMessage = JSON.parse(String(e.data));
    local.push(msg);
    if (msg.t === "replayEnd") localEnd.resolve();
  });
  await wsOpen(ws);

  // The controller lists its rooms one by one: no list goes out meanwhile.
  const first = svc.registerCollabSession(meta, () => {});
  const second = svc.registerCollabSession({ ...meta, id: "s2" }, () => {});
  expect(heard).toEqual([]);
  expect(replays).toEqual([]);

  discovered.resolve();
  await discovered.promise;
  const listed = svc.snapshot();
  expect(listed.sessions.map((s) => s.id)).toEqual(["s1", "s2"]);
  expect(heard).toEqual([listed]);
  expect(replays).toHaveLength(1);
  expect(replays[0]?.find((m) => m.t === "sessions")).toEqual(listed);
  // The local client's replay waited too: every list it got names the rooms.
  await localEnd.promise;
  const localLists = local.filter((m) => m.t === "sessions");
  expect(localLists.length).toBeGreaterThan(0);
  for (const list of localLists) expect(list).toEqual(listed);
  // Confirmed: a later replay goes at once.
  svc.whenListed(() => replays.push([]));
  expect(replays).toHaveLength(2);
  ws.close();
  first.close();
  second.close();
});

test("a session list the Collab discovery never confirms goes out once the hold runs out", () => {
  const { scheduler, fire } = manualScheduler();
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    scheduler,
    // A wedged registry read: the first pass never ends.
    sessionsListed: Promise.withResolvers<void>().promise,
  });
  const heard: ClientMessage[] = [];
  svc.subscribe((m) => heard.push(m));
  let answered = false;
  svc.whenListed(() => {
    answered = true;
  });
  expect(answered).toBe(false);
  fire();
  expect(answered).toBe(true);
  expect(heard).toEqual([
    { t: "sessions", sessions: [], historyAllProjects: true },
  ]);
});

test("a restarted host-agent restores the wait of a Collab session idle on its reply", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const translator = new CollabTranslator(meta.id, () => {});
  const host = (raw: unknown) => {
    for (const frame of translator.host(CollabHostFrameSchema.parse(raw)))
      registration.emit(frame);
  };
  const welcome = {
    t: "welcome",
    proto: 3,
    header: { title: "t" },
    state: { isStreaming: false, cwd: "/x" },
    entryCount: 2,
  };
  const turn = (stopReason: string) => [
    { type: "message", id: "u1", message: { role: "user", content: "go" } },
    {
      type: "message",
      id: "a1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason,
        timestamp: 1_700,
      },
    },
  ];
  host(welcome);
  host({ t: "snapshot-chunk", final: true, entries: turn("stop") });
  const waits = () => svc?.replay().filter((m) => m.t === "attention");
  // Named by the turn's own time, as the live wait was, and flagged as
  // re-stated by the snapshot.
  expect(waits()).toEqual([
    {
      t: "attention",
      sessionId: meta.id,
      reason: "idle",
      at: 1_700,
      restored: true,
    },
  ]);
  // A session that stopped mid-call does not wait on the user's reply.
  registration.close();
  const again = svc.registerCollabSession(meta, () => {});
  const fresh = new CollabTranslator(meta.id, () => {});
  for (const raw of [
    welcome,
    { t: "snapshot-chunk", final: true, entries: turn("toolUse") },
  ])
    for (const frame of fresh.host(CollabHostFrameSchema.parse(raw)))
      again.emit(frame);
  expect(waits()).toEqual([]);
  again.close();
});

test("a Collab session reopened in a new omp process does not wait on the reply its last process ended on", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const reopen = async (startedAt: number, turnAt: number) => {
    const control = await promptControl(path, { ...meta, startedAt });
    await control.next((f) => f.t === "promptControlReady");
    const registration = svc?.registerCollabSession(meta, () => {});
    const translator = new CollabTranslator(meta.id, () => {});
    for (const raw of [
      {
        t: "welcome",
        proto: 3,
        header: { title: "t" },
        state: { isStreaming: false, cwd: "/x" },
        entryCount: 1,
      },
      {
        t: "snapshot-chunk",
        final: true,
        entries: [
          {
            type: "message",
            id: "a1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Done." }],
              stopReason: "stop",
              timestamp: turnAt,
            },
          },
        ],
      },
    ])
      for (const frame of translator.host(CollabHostFrameSchema.parse(raw)))
        registration?.emit(frame);
    const waits = svc?.replay().filter((m) => m.t === "attention");
    registration?.close();
    control.conn.close();
    await control.closed;
    await until(() => !svc?.hasPromptControl(meta.id));
    return waits;
  };
  // An editor window reopens the session: its bridge opened it after the
  // reply its previous process ended on, so the user has nothing new to see.
  expect(await reopen(2_000, 1_700)).toEqual([]);
  // A reply this process ended on, re-stated after a host-agent restart,
  // still waits.
  expect(await reopen(1_000, 1_700)).toEqual([
    {
      t: "attention",
      sessionId: meta.id,
      reason: "idle",
      at: 1_700,
      restored: true,
    },
  ]);
});

test("a Collab session whose room is gone is listed unreachable until it is back", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  registration.reachable(false);
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, reachable: false }],
    historyAllProjects: true,
  });
  registration.reachable(true);
  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [meta],
    historyAllProjects: true,
  });
  registration.close();
});

test("a Collab session whose room link is lost is listed as relinking until it is back", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const lists: ClientMessage[] = [];
  svc.subscribe((m) => lists.push(m));
  lists.length = 0;
  registration.relinking(true);
  registration.relinking(true);
  registration.relinking(false);
  registration.relinking(true);
  // A restarted omp's room is a new link; the old one says nothing more.
  const current = svc.registerCollabSession(meta, () => {});
  registration.relinking(true);
  expect(
    lists.flatMap((m) =>
      m.t === "sessions" ? m.sessions.map((s) => s.relinking) : [],
    ),
  ).toEqual([true, undefined, true, undefined]);
  current.close();
});

/** A prompt-control bridge's word on the dialog only its desk shows. */
const dialog = (text?: string): Frame => ({
  t: "deskWait",
  sessionId: meta.id,
  ...(text === undefined ? {} : { text }),
});

test("a Collab session's footer names the dialog its bridge says only the desk shows, live and in a replay, until it closes or the bridge goes", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir: sessionStore([]),
  });
  await svc.start();
  const shown: (string | undefined)[] = [];
  svc.subscribe((m) => {
    if (m.t === "state") shown.push(m.deskWait);
  });
  const replayed = () =>
    svc?.replay().flatMap((m) => (m.t === "state" ? [m.deskWait] : []));
  const room = svc.registerCollabSession(meta, () => {});
  room.emit(stateFrame(true));
  const bridge = await openPromptControl(path, meta, []);
  bridge.send(dialog("Sign in"));
  await until(() => shown.length === 2);
  // The room's own states keep it.
  room.emit(stateFrame(true));
  expect(shown).toEqual([undefined, "Sign in", "Sign in"]);
  expect(replayed()).toEqual(["Sign in"]);
  bridge.send(dialog());
  await until(() => shown.length === 4);
  expect(replayed()).toEqual([undefined]);
  bridge.send(dialog("Sign in"));
  await until(() => shown.length === 5);
  bridge.close();
  await until(() => shown.length === 6);
  expect(shown.at(-1)).toBeUndefined();
  room.close();
});

test("a Collab session's footer carries the prompt cache its bridge tells of, live and in a replay, until the bridge takes it back or goes", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir: sessionStore([]),
  });
  await svc.start();
  const shown: (string | undefined)[] = [];
  svc.subscribe((m) => {
    if (m.t === "state") shown.push(m.promptCache?.state);
  });
  const replayed = () =>
    svc
      ?.replay()
      .flatMap((m) => (m.t === "state" ? [m.promptCache?.expiresAt] : []));
  const room = svc.registerCollabSession(meta, () => {});
  room.emit(stateFrame(false));
  const bridge = await openPromptControl(path, meta, []);
  const warm: Frame = {
    t: "promptCache",
    sessionId: meta.id,
    cache: { state: "warm", expiresAt: 5000, tokens: 10 },
  };
  bridge.send(warm);
  await until(() => shown.length === 2);
  // The room's own states keep it.
  room.emit(stateFrame(false));
  expect(shown).toEqual([undefined, "warm", "warm"]);
  expect(replayed()).toEqual([5000]);
  bridge.send({ t: "promptCache", sessionId: meta.id });
  await until(() => shown.length === 4);
  expect(replayed()).toEqual([undefined]);
  bridge.send(warm);
  await until(() => shown.length === 5);
  bridge.close();
  await until(() => shown.length === 6);
  expect(shown.at(-1)).toBeUndefined();
  room.close();
});

test("a dialog the room asks the phone about is not told as one only the desk shows, also not once the phone answered it", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const shown: (string | undefined)[] = [];
  let jobs = 0;
  svc.subscribe((m) => {
    if (m.t === "state") shown.push(m.deskWait);
    if (m.t === "jobs") jobs++;
  });
  const room = svc.registerCollabSession(meta, () => {});
  room.emit(stateFrame(true));
  const bridge = await openPromptControl(path, meta, []);
  /** The bridge's frames so far have arrived. */
  const arrived = async (): Promise<void> => {
    const before = jobs;
    bridge.send({ t: "jobs", sessionId: meta.id, running: [], recent: 0 });
    await until(() => jobs > before);
  };
  room.emit({
    t: "interaction",
    sessionId: meta.id,
    id: "q1",
    payload: { kind: "ask", questions: [{ question: "Which?" }] },
  });
  bridge.send(dialog("A dialog at the desk"));
  await arrived();
  svc.deliverDownlink({
    t: "interactionReply",
    sessionId: meta.id,
    id: "q1",
    response: { kind: "ask", answers: ["this"] },
  });
  room.emit(stateFrame(true));
  expect(shown).toEqual([undefined, undefined]);
  // omp closed it; the next dialog is the desk's alone.
  bridge.send(dialog());
  bridge.send(dialog("A dialog at the desk"));
  await until(() => shown.length === 3);
  expect(shown.at(-1)).toBe("A dialog at the desk");
  // The room asks the phone about it after all.
  room.emit({
    t: "interaction",
    sessionId: meta.id,
    id: "q2",
    payload: { kind: "ask", questions: [{ question: "Which?" }] },
  });
  expect(shown.at(-1)).toBeUndefined();
  room.close();
  bridge.close();
});

test("control diagnostics record prompt routes and modes without prompt bodies", async () => {
  const path = ipcAddr();
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();

  const feed = await connectIpc(path, "tok");
  feed.send({ t: "hello", token: "tok", session: meta });
  const listed = Promise.withResolvers<void>();
  const unsubscribe = svc.subscribe((message) => {
    if (
      message.t === "sessions" &&
      message.sessions.some((session) => session.id === meta.id)
    )
      listed.resolve();
  });
  await listed.promise;

  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "PRIVATE_FOLLOW_UP_BODY",
    mode: "followUp",
  });

  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await ready.promise;
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "PRIVATE_STEER_BODY",
    mode: "steer",
  });

  expect(
    diagnostics.filter((event) => event.event === "control_outcome"),
  ).toEqual([
    {
      event: "control_outcome",
      action: "prompt",
      sessionId: meta.id,
      mode: "followUp",
      route: "ipc-feed",
      outcome: "forwarded",
      execution: "unconfirmed",
    },
    {
      event: "control_outcome",
      action: "prompt",
      sessionId: meta.id,
      mode: "steer",
      route: "ipc-prompt-control",
      outcome: "forwarded",
      execution: "unconfirmed",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_");

  unsubscribe();
  control.close();
  feed.close();
});

test("control diagnostics report rejected and Collab-routed controls", async () => {
  const path = ipcAddr();
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();

  const registration = svc.registerCollabSession(meta, () => {});
  svc.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "PRIVATE_REJECTED_BODY",
    mode: "followUp",
  });
  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  svc.deliverDownlink({ t: "interrupt", sessionId: "missing-session" });

  expect(
    diagnostics.filter((event) => event.event === "control_outcome"),
  ).toEqual([
    {
      event: "control_outcome",
      action: "prompt",
      sessionId: meta.id,
      mode: "followUp",
      route: "none",
      outcome: "rejected",
      execution: "unconfirmed",
      code: "prompt-control-unavailable",
    },
    {
      event: "control_outcome",
      action: "interrupt",
      sessionId: meta.id,
      route: "collab",
      outcome: "forwarded",
      execution: "unconfirmed",
    },
    {
      event: "control_outcome",
      action: "interrupt",
      sessionId: "missing-session",
      route: "none",
      outcome: "rejected",
      execution: "unconfirmed",
      code: "session-not-found",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_");
  registration.close();
});

test("a collab session's snapshot is enriched with the spawnId and movedFrom from the bridge hello", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  // The bridge's prompt-control hello carries the phone's spawn nonce and the
  // id omp moved the session off...
  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: { ...meta, spawnId: "nonce-1", movedFrom: "s0" },
  });
  await ready.promise;

  // ...while the collab controller registers the session with meta that has none.
  const registration = svc.registerCollabSession(meta, () => {});
  const snap = svc.snapshot();
  const listed = snap.t === "sessions" ? snap.sessions[0] : undefined;
  expect(listed?.id).toBe("s1");
  expect(listed?.spawnId).toBe("nonce-1");
  expect(listed?.movedFrom).toBe("s0");

  registration.close();
  control.close();
});

test("a collab tool-result image relays reassemblable media frames to a client", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();

  const media: UplinkFrame[] = [];
  svc.subscribe((m) => {
    if (m.t === "mediaInit" || m.t === "mediaChunk") media.push(m);
  });
  const registration = svc.registerCollabSession(meta, () => {});

  const translator = new CollabTranslator(meta.id);
  const png = Buffer.from([9, 8, 7, 6, 5]).toString("base64");
  const host = CollabHostFrameSchema.parse({
    t: "event",
    event: {
      type: "tool_execution_end",
      toolCallId: "call-x",
      toolName: "read",
      result: {
        content: [{ type: "image", data: png, mimeType: "image/png" }],
      },
    },
  });
  for (const frame of translator.host(host)) registration.emit(frame);

  expect(media.find((f) => f.t === "mediaInit")).toMatchObject({
    t: "mediaInit",
    sessionId: meta.id,
    anchor: { kind: "tool", callId: "call-x" },
    mimeType: "image/png",
  });
  const joined = media
    .filter((f) => f.t === "mediaChunk")
    .map((f) => (f.t === "mediaChunk" ? f.data : ""))
    .join("");
  expect(joined).toBe(png);
  registration.close();
});

/** One image as the relay path retains it: the live init, then two chunks. */
function image(mediaId: string) {
  const init: MediaInitFrame = {
    t: "mediaInit",
    sessionId: meta.id,
    mediaId,
    anchor: { kind: "tool", callId: "call-r" },
    mimeType: "image/png",
    size: 6,
    totalChunks: 2,
  };
  const chunks: MediaChunkFrame[] = ["AAAA", "BBBB"].map((data, index) => ({
    t: "mediaChunk",
    sessionId: meta.id,
    mediaId,
    index,
    data,
  }));
  return { init, chunks };
}

test("a replay announces retained images deferred and never carries their chunks", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  const registration = svc.registerCollabSession(meta, () => {});
  const shot = image("s1:0");
  for (const frame of [shot.init, ...shot.chunks]) registration.emit(frame);

  // The phone paints a placeholder and fetches the bytes only when it needs them.
  expect(svc.replay()).toEqual([
    REPLAY_START,
    { t: "sessions", sessions: [meta], historyAllProjects: true },
    AWAY_POLICY,
    { ...shot.init, deferred: true },
    REPLAY_END,
  ]);
  registration.close();
});

test("mediaFetch sends a retained image in full, and expired once it is gone", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const shot = image("s1:0");
  for (const frame of [shot.init, ...shot.chunks]) registration.emit(frame);
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const fetch = {
    t: "mediaFetch",
    sessionId: meta.id,
    mediaId: "s1:0",
  } as const;

  let before = sent.length;
  svc.deliverDownlink(fetch);
  // The live init (not `deferred`: its chunks follow), then every chunk in order.
  expect(sent.slice(before)).toStrictEqual([shot.init, ...shot.chunks]);

  // The session retires its images; fetching one now says it expired.
  registration.emit({ t: "bye", sessionId: meta.id });
  before = sent.length;
  svc.deliverDownlink(fetch);
  expect(sent.slice(before)).toEqual([
    { t: "mediaError", sessionId: meta.id, mediaId: "s1:0", code: "expired" },
  ]);
  registration.close();
});

test("embedFetch sends a file only for a kept message that shows it", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "omp-embed-fetch-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "voice.mp3"), "sound");
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession({ ...meta, cwd }, () => {});
  registration.emit({
    t: "msg",
    sessionId: meta.id,
    msgId: "a1",
    role: "assistant",
    text: '<iframe src="voice.mp3" title="Voice"></iframe>',
    phase: "end",
  });
  let answered = Promise.withResolvers<ClientMessage>();
  svc.subscribe((m) => {
    if (m.t === "embedData" || m.t === "embedError") answered.resolve(m);
  });
  const ask = async (msgId: string, src: string) => {
    answered = Promise.withResolvers<ClientMessage>();
    svc?.deliverDownlink({
      t: "embedFetch",
      sessionId: meta.id,
      msgId,
      src,
      part: 0,
      offset: 0,
    });
    return answered.promise;
  };
  expect(await ask("a1", "voice.mp3")).toEqual({
    t: "embedData",
    sessionId: meta.id,
    msgId: "a1",
    src: "voice.mp3",
    part: 0,
    mimeType: "audio/mpeg",
    size: 5,
    original: { name: "voice.mp3" },
    offset: 0,
    data: btoa("sound"),
  });
  // A file no reply shows, and a reply the host does not have.
  writeFileSync(join(cwd, "other.mp3"), "other");
  expect(await ask("a1", "other.mp3")).toMatchObject({ code: "missing" });
  expect(await ask("a2", "voice.mp3")).toMatchObject({ code: "missing" });
  registration.close();
});

test("a set is listed and sent only for a kept message that shows it", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "omp-embed-set-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const gif = "GIF89a";
  for (const name of ["a.gif", "b.gif"]) writeFileSync(join(cwd, name), gif);
  writeFileSync(join(cwd, "c.png"), "other");
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession({ ...meta, cwd }, () => {});
  registration.emit({
    t: "msg",
    sessionId: meta.id,
    msgId: "a1",
    role: "assistant",
    text: '<iframe src="*.gif" title="Looks"></iframe>',
    phase: "end",
  });
  let answered = Promise.withResolvers<ClientMessage>();
  svc.subscribe((m) => {
    if (m.t === "embedSet" || m.t === "embedData" || m.t === "embedError")
      answered.resolve(m);
  });
  const of = { sessionId: meta.id, msgId: "a1", src: "*.gif" };
  const ask = async (frame: EmbedFetchFrame | EmbedSetFetchFrame) => {
    answered = Promise.withResolvers<ClientMessage>();
    svc?.deliverDownlink(frame);
    return answered.promise;
  };
  expect(await ask({ t: "embedSetFetch", ...of })).toEqual({
    t: "embedSet",
    ...of,
    files: ["a.gif", "b.gif"],
  });
  expect(await ask({ t: "embedSetFetch", ...of, src: "*" })).toEqual({
    t: "embedError",
    ...of,
    src: "*",
    part: 0,
    code: "missing",
  });
  const fetch = { t: "embedFetch", ...of, part: 0, offset: 0 } as const;
  expect(await ask({ ...fetch, file: "b.gif" })).toEqual({
    t: "embedData",
    ...of,
    part: 0,
    file: "b.gif",
    mimeType: "image/gif",
    size: gif.length,
    original: { name: "b.gif" },
    offset: 0,
    data: btoa(gif),
  });
  expect(await ask({ ...fetch, file: "c.png" })).toMatchObject({
    t: "embedError",
    file: "c.png",
    code: "missing",
  });
  registration.close();
});

/** A finished call's end frame, its preview cut (`truncated`) or whole. */
function toolEnd(
  callId: string,
  truncated: boolean,
): Extract<UplinkFrame, { t: "tool" }> {
  return {
    t: "tool",
    sessionId: meta.id,
    phase: "end",
    callId,
    name: "bash",
    status: "done",
    preview: "head",
    title: "",
    ...(truncated ? { truncated: true } : {}),
  };
}

test("toolOutputFetch sends a kept output as ordered chunks, and expired once it is gone", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  // Three chunks: two full ones and a short tail, each piece numbered.
  const text = `${"a".repeat(TOOL_OUTPUT_CHUNK_CHARS)}${"b".repeat(TOOL_OUTPUT_CHUNK_CHARS)}tail`;
  expect(registration.retainToolOutput("c1", text)).toBe(true);
  registration.emit(toolEnd("c1", true));
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const fetch = {
    t: "toolOutputFetch",
    sessionId: meta.id,
    callId: "c1",
  } as const;

  let before = sent.length;
  svc.deliverDownlink(fetch);
  const answer = sent.slice(before);
  expect(answer.map((m) => (m.t === "toolOutput" ? m.index : -1))).toEqual([
    0, 1, 2,
  ]);
  for (const m of answer)
    expect(m).toMatchObject({
      t: "toolOutput",
      sessionId: meta.id,
      callId: "c1",
      count: 3,
    });
  expect(answer.map((m) => (m.t === "toolOutput" ? m.text : "")).join("")).toBe(
    text,
  );

  // A call the host never kept, and every call once the session retires.
  before = sent.length;
  svc.deliverDownlink({ ...fetch, callId: "unknown" });
  registration.emit({ t: "bye", sessionId: meta.id });
  svc.deliverDownlink(fetch);
  expect(sent.slice(before)).toEqual([
    {
      t: "toolOutputError",
      sessionId: meta.id,
      callId: "unknown",
      code: "expired",
    },
    { t: "bye", sessionId: meta.id },
    { t: "toolOutputError", sessionId: meta.id, callId: "c1", code: "expired" },
  ]);
  registration.close();
});

test("a replay offers the full output only of cards whose output is still kept", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  // Each card takes the host time it was first seen.
  setSystemTime(7_000);
  const registration = svc.registerCollabSession(meta, () => {});
  const half = "x".repeat(TOOL_OUTPUT_RETAIN_BYTES / 2);
  for (const callId of ["old", "mid", "new"]) {
    expect(registration.retainToolOutput(callId, half)).toBe(true);
    registration.emit(toolEnd(callId, true));
  }
  registration.emit(toolEnd("whole", false));

  // "old" was evicted to make room for "new": its card offers no fetch now.
  const replayed = svc.replay().filter((m) => m.t === "tool");
  expect(replayed).toEqual([
    { ...toolEnd("old", false), at: 7_000 },
    { ...toolEnd("mid", true), at: 7_000 },
    { ...toolEnd("new", true), at: 7_000 },
    { ...toolEnd("whole", false), at: 7_000 },
  ]);
  registration.close();
});

/** Resolve with the next msg frame the service relays. */
function nextMsg(service: AgentService): Promise<MsgFrame> {
  const { promise, resolve } = Promise.withResolvers<MsgFrame>();
  const unsubscribe = service.subscribe((m) => {
    if (m.t === "msg") resolve(m);
  });
  return promise.finally(unsubscribe);
}

/** Connect an IPC feed bridge for `meta` and wait until the service lists it. */
async function openFeed(
  service: AgentService,
  path: string,
  capabilities?: string[],
) {
  const listed = Promise.withResolvers<void>();
  const unsubscribe = service.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === meta.id))
      listed.resolve();
  });
  const feed = await connectIpc(path, "tok");
  feed.send({
    t: "hello",
    token: "tok",
    session: meta,
    ...(capabilities ? { capabilities } : {}),
  });
  await listed.promise;
  unsubscribe();
  return feed;
}

test.each(["prompt-control", "feed"] as const)(
  "cancelJob reaches a %s bridge that declared it, acked once; one that did not gets a controlError",
  async (role) => {
    const path = ipcAddr();
    svc = new AgentService({ token: "tok", ipcPath: path });
    await svc.start();
    const sent: ClientMessage[] = [];
    svc.subscribe((m) => sent.push(m));
    // A prompt-control bridge serves a Collab session; the cancel goes through
    // it, not the Collab room.
    const registration =
      role === "prompt-control"
        ? svc.registerCollabSession(meta, () => {})
        : undefined;
    const cancel: ControlFrame = {
      t: "cancelJob",
      sessionId: meta.id,
      jobId: "j1",
      clientId: "c1",
    };

    const declared = [...ALL_CONTROLS, "cancelJob"];
    const bridge =
      role === "prompt-control"
        ? await openPromptControl(path, meta, declared)
        : await openFeed(svc, path, declared);
    const got = inbox(bridge);
    svc.deliverDownlink(cancel);
    // The phone sends it again: the link dropped before it heard the ack.
    svc.deliverDownlink(cancel);
    svc.deliverDownlink({
      t: "prompt",
      sessionId: meta.id,
      text: "go on",
      mode: "steer",
    });
    await got.next((f) => f.t === "prompt");
    expect(got.frames.filter((f) => f.t !== "prompt")).toEqual([cancel]);
    expect(
      sent.filter((m) => m.t === "controlAck" || m.t === "controlError"),
    ).toEqual([
      { t: "controlAck", clientId: "c1" },
      { t: "controlAck", clientId: "c1" },
    ]);
    bridge.close();
    await until(() => svc?.snapshot().sessions[0]?.controls === undefined);

    // A bridge on an omp without `ctx.cancelAsyncJob` leaves it out.
    sent.length = 0;
    const plain =
      role === "prompt-control"
        ? await openPromptControl(path, meta, ALL_CONTROLS)
        : await openFeed(svc, path, ALL_CONTROLS);
    const plainGot = inbox(plain);
    svc.deliverDownlink({ ...cancel, clientId: "c2" });
    svc.deliverDownlink({
      t: "prompt",
      sessionId: meta.id,
      text: "still here",
      mode: "steer",
    });
    await plainGot.next((f) => f.t === "prompt");
    expect(plainGot.frames.map((f) => f.t)).toEqual(["prompt"]);
    expect(
      sent.filter((m) => m.t === "controlAck" || m.t === "controlError"),
    ).toMatchObject([
      {
        t: "controlError",
        sessionId: meta.id,
        action: "cancelJob",
        code: "unsupported",
      },
      { t: "controlAck", clientId: "c2" },
    ]);
    plain.close();
    registration?.close();
  },
);

test.each(["prompt-control", "feed"] as const)(
  "the phone's rewind and tree reach a %s bridge that offers rewind, and its answers the phone; one that does not refuses them by clientId",
  async (role) => {
    const path = ipcAddr();
    svc = new AgentService({ token: "tok", ipcPath: path });
    await svc.start();
    const sent: ClientMessage[] = [];
    svc.subscribe((m) => sent.push(m));
    const sessionId = meta.id;
    const commands = [
      { t: "rewindTo", sessionId, target: { row: "m:e3" }, clientId: "c1" },
      { t: "rewindCancel", sessionId, clientId: "c2" },
      { t: "treeFetch", sessionId, clientId: "c3" },
    ] as const;
    const registration =
      role === "prompt-control"
        ? svc.registerCollabSession(meta, () => {})
        : undefined;
    const connect = (capabilities: string[]): Promise<IpcConn> => {
      if (!svc) throw new Error("no agent");
      return role === "prompt-control"
        ? openPromptControl(path, meta, capabilities)
        : openFeed(svc, path, capabilities);
    };

    const bridge = await connect([...ALL_CONTROLS, "rewind"]);
    const got = inbox(bridge);
    for (const command of commands) svc.deliverDownlink(command);
    await got.next((f) => f.t === "treeFetch");
    expect(got.frames).toEqual([...commands]);
    const answers = [
      { t: "rewound", sessionId, clientId: "c1", draft: "redis" },
      { t: "sessionTree", sessionId, clientId: "c3", nodes: [], leaf: null },
    ] satisfies Frame[];
    for (const answer of answers) bridge.send(answer);
    await until(() => sent.some((m) => m.t === "sessionTree"));
    expect(
      sent.filter((m) => m.t === "rewound" || m.t === "sessionTree"),
    ).toEqual(answers);
    expect(sent.filter((m) => m.t === "controlError")).toEqual([]);
    bridge.close();
    await until(() => svc?.snapshot().sessions[0]?.controls === undefined);

    const older = await connect(ALL_CONTROLS);
    for (const command of commands)
      svc.deliverDownlink({ ...command, clientId: `old-${command.clientId}` });
    expect(
      sent.flatMap((m) =>
        m.t === "controlError" ? [[m.action, m.code, m.clientId]] : [],
      ),
    ).toEqual([
      ["rewindTo", "unsupported", "old-c1"],
      ["rewindTo", "unsupported", "old-c2"],
      ["treeFetch", "unsupported", "old-c3"],
    ]);
    older.close();
    registration?.close();
  },
);

test("where a Collab session's branch ends goes to its room, also one that attaches later, and to no phone", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  const control = await connectIpc(path, "tok");
  const got = inbox(control);
  control.send({ t: "hello", role: "prompt-control", session: meta });
  expect(await got.next((f) => f.t === "promptControlReady")).toEqual({
    t: "promptControlReady",
    sessionId: meta.id,
    accepts: ["branchLeaf", "deskWait", "promptCache"],
  });
  const endsAt = (leaf: string): Frame => ({
    t: "branchLeaf",
    sessionId: meta.id,
    newest: ["e4"],
    leaf: [leaf],
  });
  const jobs = (recent: number): Frame => ({
    t: "jobs",
    sessionId: meta.id,
    running: [],
    recent,
  });
  control.send(endsAt("e2"));
  control.send(jobs(1));
  await until(() => sent.some((m) => m.t === "jobs" && m.recent === 1));
  const told: Frame[] = [];
  const room = svc.registerCollabSession(
    meta,
    () => {},
    (frame) => told.push(frame),
  );
  expect(told).toEqual([endsAt("e2")]);
  control.send(endsAt("e4"));
  control.send(jobs(2));
  await until(() => sent.some((m) => m.t === "jobs" && m.recent === 2));
  expect(told).toEqual([endsAt("e2"), endsAt("e4")]);
  expect(sent.map((m) => String(m.t))).not.toContain("branchLeaf");
  room.close();
  control.close();
});

test("an IPC msg frame is stamped with the time the host first saw its message", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const feed = await openFeed(svc, path);

  setSystemTime(1_000);
  let relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "start",
    msgId: "m1",
    role: "assistant",
    text: "Hi",
  });
  expect((await relayed).at).toBe(1_000);

  // A later update of the same message keeps its first-seen time...
  setSystemTime(5_000);
  relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "update",
    msgId: "m1",
    role: "assistant",
    text: "Hi there",
  });
  expect((await relayed).at).toBe(1_000);
  // ...and so does a reconnecting client's backfill.
  expect(svc.replay().find((m) => m.t === "msg")).toMatchObject({
    msgId: "m1",
    text: "Hi there",
    at: 1_000,
  });

  // A new message is stamped with its own first-seen time.
  relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m2",
    role: "user",
    text: "Next",
  });
  expect((await relayed).at).toBe(5_000);
  feed.close();
});

test("an IPC msg frame that carries at keeps it, and its updates inherit it", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const feed = await openFeed(svc, path);
  setSystemTime(9_000);

  let relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "start",
    msgId: "m1",
    role: "assistant",
    text: "Hi",
    at: 42,
  });
  expect((await relayed).at).toBe(42);

  relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m1",
    role: "assistant",
    text: "Hi there",
  });
  expect((await relayed).at).toBe(42);
  feed.close();
});

test("a frame a bridge sends outside the contract is skipped and logged once by field, and its session stays connected", async () => {
  const path = ipcAddr();
  const events: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => events.push(event),
  });
  await svc.start();
  const feed = await openFeed(svc, path);
  const bad: Frame = {
    t: "commands",
    sessionId: meta.id,
    commands: [{ name: "PRIVATE".repeat(50), source: "skill" }],
  };
  feed.send(bad);
  feed.send(bad);
  const relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m1",
    role: "assistant",
    text: "still here",
  });
  await relayed;

  expect(svc.hasIpcSession(meta.id)).toBe(true);
  expect(events.filter((e) => e.event === "ipc_frame_skipped")).toEqual([
    {
      event: "ipc_frame_skipped",
      sessionId: meta.id,
      code: "invalid-frame",
      type: "commands",
      problem: "commands.0.name too_big",
    },
  ]);
  expect(events.some((e) => e.event === "ipc_session_disconnected")).toBe(
    false,
  );
  feed.close();
});

test("a replaced feed's late bye leaves the resumed session registered with its history", async () => {
  const path = ipcAddr();
  let helloes = 0;
  const resumedHello = Promise.withResolvers<void>();
  const oldClosed = Promise.withResolvers<void>();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (d) => {
      if (d.event === "ipc_session_disconnected") oldClosed.resolve();
      if (d.event !== "ipc_session_connected") return;
      helloes += 1;
      if (helloes === 2) resumedHello.resolve();
    },
  });
  await svc.start();
  const old = await openFeed(svc, path);
  const relayed = nextMsg(svc);
  // The old process asks a question it will never see answered.
  old.send(ask);
  old.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m1",
    role: "assistant",
    text: "Before the resume",
  });
  await relayed;
  expect(svc.replay().some((m) => m.t === "interaction")).toBe(true);

  // `omp --resume` keeps the id: the new bridge says hello while the old
  // process is still shutting down...
  const resumed = await connectIpc(path, "tok");
  const interrupted = Promise.withResolvers<Frame>();
  resumed.onFrame(interrupted.resolve);
  resumed.send({ t: "hello", token: "tok", session: meta });
  await resumedHello.promise;
  // ...and the old bridge's shutdown bye lands after that hello.
  old.send({ t: "bye", sessionId: meta.id });
  old.close();
  await oldClosed.promise;

  expect(svc.snapshot()).toEqual({
    t: "sessions",
    sessions: [{ ...meta, controls: [] }],
    historyAllProjects: true,
  });
  const replayed = svc.replay();
  expect(replayed.find((m) => m.t === "msg")).toMatchObject({
    msgId: "m1",
    text: "Before the resume",
  });
  // The dead process's question goes with it; the resumed bridge re-asks
  // whatever its own omp still waits on.
  expect(replayed.some((m) => m.t === "interaction")).toBe(false);
  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  expect(await interrupted.promise).toEqual({
    t: "interrupt",
    sessionId: meta.id,
  });
  resumed.close();
});

test("retaining past the transcript cap still replays the state, catalog and jobs", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const state = stateFrame(false);
  const catalog: UplinkFrame = {
    t: "modelCatalog",
    sessionId: meta.id,
    models: [],
    roles: [],
  };
  const jobs: UplinkFrame = {
    t: "jobs",
    sessionId: meta.id,
    running: [],
    recent: 0,
  };
  // The bridge publishes these on connect, before any transcript entry.
  registration.emit(state);
  registration.emit(catalog);
  registration.emit(jobs);
  // A long session: two more transcript entries than the host retains.
  for (let i = 0; i < 1002; i++)
    registration.emit({
      t: "msg",
      sessionId: meta.id,
      phase: "end",
      msgId: `m${i}`,
      role: "assistant",
      text: `entry ${i}`,
      at: 1,
    });

  const replayed = svc.replay();
  // Most of it stays behind; the replay says so first...
  expect(replayed[3]).toEqual({
    t: "transcriptTrimmed",
    sessionId: meta.id,
    older: 900,
    oldest: "m:m2",
  });
  // ...the newest rows follow, and none of the singletons was evicted.
  expect(replayed.slice(-4, -1)).toEqual([state, catalog, jobs]);
  const msgIds = replayed.flatMap((m) => (m.t === "msg" ? [m.msgId] : []));
  expect(msgIds).toHaveLength(100);
  expect(msgIds[0]).toBe("m902");
  expect(msgIds.at(-1)).toBe("m1001");

  // Paging back reaches the oldest kept row: only the oldest were evicted.
  const pages: ClientMessage[] = [];
  const unsubscribe = svc.subscribe((m) => pages.push(m));
  const paged: string[] = [];
  let before = "m:m902";
  for (;;) {
    pages.length = 0;
    svc.deliverDownlink({ t: "transcriptFetch", sessionId: meta.id, before });
    const page = pages[0];
    if (page?.t !== "transcriptPage") throw new Error("no page");
    expect(page.before).toBe(before);
    const ids = page.frames.flatMap((f) => (f.t === "msg" ? [f.msgId] : []));
    paged.unshift(...ids);
    expect(page.older).toBe(Number(ids[0]?.slice(1)) - 2);
    if (page.older === 0) break;
    before = `m:${ids[0]}`;
  }
  expect(paged).toEqual(Array.from({ length: 900 }, (_, i) => `m${i + 2}`));
  unsubscribe();
  registration.close();
});

test("a replay keeps each session's newest rows within its size bound, and their images", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  setSystemTime(7_000);
  const registration = svc.registerCollabSession(meta, () => {});
  // A synthetic large session: 400 turns of a 2000-char reply and a tool card
  // with a 1500-char preview, an image on the oldest card, a pending question.
  const tool = (i: number): Extract<UplinkFrame, { t: "tool" }> => ({
    t: "tool",
    sessionId: meta.id,
    phase: "end",
    callId: `c${i}`,
    name: "bash",
    status: "done",
    title: `step ${i}`,
    preview: "x".repeat(1500),
  });
  for (let i = 0; i < 400; i++) {
    registration.emit({
      t: "msg",
      sessionId: meta.id,
      phase: "end",
      msgId: `m${i}`,
      role: "assistant",
      text: "y".repeat(2000),
      at: 1,
    });
    registration.emit(tool(i));
  }
  const init: UplinkFrame = {
    t: "mediaInit",
    sessionId: meta.id,
    mediaId: "img",
    anchor: { kind: "tool", callId: "c0" },
    name: "a.png",
    mimeType: "image/png",
    size: 3,
    totalChunks: 1,
  };
  registration.emit(init);
  registration.emit({
    t: "mediaChunk",
    sessionId: meta.id,
    mediaId: "img",
    index: 0,
    data: "AAAA",
  });
  registration.emit(ask);

  const replayed = svc.replay();
  const rows = replayed.filter((m) => m.t === "msg" || m.t === "tool");
  const chars = rows.reduce((n, m) => n + JSON.stringify(m).length, 0);
  expect(chars).toBeLessThanOrEqual(64 * 1024);
  expect(rows.length).toBeGreaterThan(0);
  // The newest rows, in order, ending with the newest.
  expect(rows.at(-1)).toEqual({ ...tool(399), at: 7_000 });
  const trimmed = replayed.find((m) => m.t === "transcriptTrimmed");
  expect(trimmed).toEqual({
    t: "transcriptTrimmed",
    sessionId: meta.id,
    older: 800 - rows.length,
    oldest: "m:m0",
  });
  // The question is still asked; the image waits for its row's page.
  expect(replayed).toContainEqual(ask);
  expect(replayed.some((m) => m.t === "mediaInit")).toBe(false);

  // The whole retained history, as an unbounded replay would send it.
  const full = 800 * JSON.stringify(rows.at(-1)).length;
  const sent = replayed.reduce((n, m) => n + JSON.stringify(m).length, 0);
  console.log(`replay: ${sent} chars bounded vs ~${full} chars whole`);
  expect(sent * 10).toBeLessThan(full);

  // Paging to the start brings the image with its card.
  const heard: ClientMessage[] = [];
  const unsubscribe = svc.subscribe((m) => heard.push(m));
  const first = rows[0];
  let before =
    first?.t === "msg"
      ? `m:${first.msgId}`
      : first?.t === "tool"
        ? `t:${first.callId}`
        : "";
  for (;;) {
    heard.length = 0;
    svc.deliverDownlink({ t: "transcriptFetch", sessionId: meta.id, before });
    const page = heard[0];
    if (page?.t !== "transcriptPage") throw new Error("no page");
    const pageRows = page.frames.filter((f) => f.t !== "mediaInit");
    expect(
      pageRows.reduce((n, f) => n + JSON.stringify(f).length, 0),
    ).toBeLessThanOrEqual(64 * 1024);
    const head = pageRows[0];
    if (page.older === 0) {
      expect(head).toMatchObject({ t: "msg", msgId: "m0" });
      expect(page.frames.at(-1)).toEqual({ ...init, deferred: true });
      break;
    }
    expect(page.frames.some((f) => f.t === "mediaInit")).toBe(false);
    before =
      head?.t === "msg"
        ? `m:${head.msgId}`
        : head?.t === "tool"
          ? `t:${head.callId}`
          : "";
  }
  // A row the host does not keep answers an empty page.
  heard.length = 0;
  svc.deliverDownlink({
    t: "transcriptFetch",
    sessionId: meta.id,
    before: "m:gone",
  });
  expect(heard).toEqual([
    {
      t: "transcriptPage",
      sessionId: meta.id,
      before: "m:gone",
      frames: [],
      older: 0,
    },
  ]);
  unsubscribe();
  registration.close();
});

const ask: InteractionFrame = {
  t: "interaction",
  sessionId: meta.id,
  id: "q1",
  at: 5,
  payload: { kind: "ask", questions: [{ question: "Deploy now?" }] },
};

test("a replay re-asks pending interactions after the transcript until they settle", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  const routed: Frame[] = [];
  const registration = svc.registerCollabSession(meta, (frame) =>
    routed.push(frame),
  );
  const said: MsgFrame = {
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "a1",
    role: "assistant",
    text: "Ready to deploy.",
    at: 1,
  };
  const approval: InteractionFrame = {
    t: "interaction",
    sessionId: meta.id,
    id: "q2",
    at: 6,
    payload: { kind: "approval", tool: "bash", choices: ["allow", "deny"] },
  };
  const list: ClientMessage = {
    t: "sessions",
    sessions: [meta],
    historyAllProjects: true,
  };
  for (const frame of [said, ask, approval]) registration.emit(frame);
  expect(svc.replay()).toEqual([
    REPLAY_START,
    list,
    AWAY_POLICY,
    said,
    ask,
    approval,
    REPLAY_END,
  ]);

  // Settled without the phone (answered at the desk): no longer asked.
  registration.emit({
    t: "interactionEnd",
    sessionId: meta.id,
    id: "q1",
    reason: "resolved",
  });
  expect(svc.replay()).toEqual([
    REPLAY_START,
    list,
    AWAY_POLICY,
    said,
    approval,
    REPLAY_END,
  ]);

  // Answered from the phone: routed to the session, and not asked again even
  // though no interactionEnd follows.
  const reply: InteractionReplyFrame = {
    t: "interactionReply",
    sessionId: meta.id,
    id: "q2",
    response: { kind: "approval", decision: "allow" },
  };
  svc.deliverDownlink(reply);
  expect(routed).toEqual([reply]);
  expect(svc.replay()).toEqual([
    REPLAY_START,
    list,
    AWAY_POLICY,
    said,
    REPLAY_END,
  ]);

  // A new question, then the session says bye: none of it is replayed.
  registration.emit(ask);
  registration.emit({ t: "bye", sessionId: meta.id });
  expect(svc.replay()).toEqual([REPLAY_START, list, AWAY_POLICY, REPLAY_END]);
  registration.close();
});

test("a question of a Collab session's bridge outlives its room and ends with the bridge", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir: sessionStore([]),
  });
  await svc.start();
  const toRoom: Frame[] = [];
  const room = svc.registerCollabSession(meta, (frame) => toRoom.push(frame));
  const seen: ClientMessage[] = [];
  svc.subscribe((message) => seen.push(message));
  const asks = () => seen.filter((m) => m.t === "interaction");
  const { conn } = await helloPromptControl(path, meta, ["interactionReply"]);
  conn.send(ask);
  await until(() => asks().length > 0);
  expect(asks()).toEqual([ask]);

  // The room closes and another opens while omp, and its question, live on.
  room.close();
  const again = svc.registerCollabSession(meta, () => {});
  expect(asks()).toEqual([ask, ask]);
  expect(svc.replay()).toContainEqual(ask);
  // The same omp's room registered over the open one keeps it too.
  const newest = svc.registerCollabSession(meta, () => {});
  again.close();
  expect(svc.replay()).toContainEqual(ask);

  conn.close();
  await until(() => seen.some((m) => m.t === "interactionEnd"));
  expect(seen).toContainEqual({
    t: "interactionEnd",
    sessionId: meta.id,
    id: ask.id,
    reason: "cancelled",
  });
  expect(svc.replay()).not.toContainEqual(ask);
  expect(toRoom).toEqual([]);
  newest.close();
});

test("a question of a bridge that takes no answers in a Collab session stays off the phone", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const room = svc.registerCollabSession(meta, () => {});
  const seen: ClientMessage[] = [];
  svc.subscribe((message) => seen.push(message));
  // A bridge omp loaded before it could take one: the answer would be lost.
  const { conn } = await helloPromptControl(path, meta, ["commands"]);
  conn.send(ask);
  conn.send({ t: "jobs", sessionId: meta.id, running: [], recent: 0 });
  await until(() => seen.some((m) => m.t === "jobs"));
  expect(seen.some((m) => m.t === "jobs")).toBe(true);
  expect(seen.some((m) => m.t === "interaction")).toBe(false);
  conn.close();
  room.close();
});

test("a question of a second live omp's bridge waits until that bridge takes the session over", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const room = svc.registerCollabSession(meta, () => {});
  const seen: ClientMessage[] = [];
  svc.subscribe((message) => seen.push(message));
  const holder = await helloPromptControl(path, meta, ["interactionReply"]);
  const second = await connectIpc(path, "tok");
  const got = inbox(second);
  second.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: { ...meta, pid: meta.pid + 1 },
    capabilities: ["interactionReply"],
  });
  second.send(ask);
  second.send({ t: "jobs", sessionId: meta.id, running: [], recent: 7 });
  holder.conn.send({ t: "jobs", sessionId: meta.id, running: [], recent: 1 });
  await until(() => seen.some((m) => m.t === "jobs"));
  expect(seen.some((m) => m.t === "interaction")).toBe(false);
  holder.conn.close();
  await got.next((f) => f.t === "promptControlReady");
  await until(() => seen.some((m) => m.t === "interaction"));
  expect(seen).toContainEqual(ask);
  svc.deliverDownlink({
    t: "interactionReply",
    sessionId: meta.id,
    id: ask.id,
    response: { kind: "ask", answers: ["Yes"] },
  });
  expect(await got.next((f) => f.t === "interactionReply")).toMatchObject({
    id: ask.id,
  });
  second.close();
  room.close();
});

test("a question a reply asks again at once stays in the replay", () => {
  svc = new AgentService({
    token: "tok",
    ipcPath: ipcAddr(),
    agentDir: sessionStore([]),
  });
  // A Collab session that cannot take the phone's answer asks it again
  // while the reply is delivered.
  const registration = svc.registerCollabSession(meta, (frame) => {
    if (frame.t === "interactionReply") registration.emit(ask);
  });
  registration.emit(ask);
  svc.deliverDownlink({
    t: "interactionReply",
    sessionId: meta.id,
    id: "q1",
    response: { kind: "ask", answers: ["typed"] },
  });
  expect(svc.replay()).toContainEqual(ask);
  registration.close();
});

test("a restarted omp re-registering its session drops the dead process's questions", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const stale = svc.registerCollabSession(meta, () => {});
  stale.emit(ask);
  expect(svc.replay()).toContainEqual(ask);
  // The new process registers before the old adapter is reaped, so the old
  // registration's close finds itself replaced and clears nothing.
  const current = svc.registerCollabSession({ ...meta, pid: 4 }, () => {});
  stale.close();
  expect(svc.replay()).not.toContainEqual(ask);
  current.close();
});

test("a bridge that drops mid-question leaves nothing pending when its session returns", async () => {
  const path = ipcAddr();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    agentDir: sessionStore([]),
  });
  await svc.start();
  const feed = await openFeed(svc, path);
  const asked = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<void>();
  const unsubscribe = svc.subscribe((m) => {
    if (m.t === "interaction") asked.resolve();
    if (m.t === "sessions" && m.sessions.length === 0) gone.resolve();
  });
  feed.send(ask);
  await asked.promise;
  expect(svc.replay()).toContainEqual(ask);

  // The bridge dies with the question open, and its answer waiter with it. The
  // same session returns on a new bridge that never asked anything.
  feed.close();
  await gone.promise;
  unsubscribe();
  const again = await openFeed(svc, path);
  expect(svc.replay()).toEqual([
    REPLAY_START,
    {
      t: "sessions",
      sessions: [{ ...meta, controls: [] }],
      historyAllProjects: true,
    },
    AWAY_POLICY,
    REPLAY_END,
  ]);
  again.close();
});

/** The bracket every replay comes in, from an agent whose omp agent dir has
 *  no launch handler. */
const REPLAY_START: ClientMessage = {
  t: "replayStart",
  controlAcks: true,
  features: [
    "spawnStart",
    "agents",
    "todos",
    "agentChat",
    "rewind",
    "windows",
    "embeds",
    "embedNotes",
  ],
  spawnTargets: { default: "terminal", available: ["terminal"] },
};
const REPLAY_END: ClientMessage = { t: "replayEnd" };
/** The machine's away time, which leads every replay after the session list. */
const AWAY_POLICY: ClientMessage = { t: "awayPolicy", awaySec: 120 };

const idleWait: AttentionFrame = {
  t: "attention",
  sessionId: meta.id,
  reason: "idle",
};
const approvalWait: AttentionFrame = { ...idleWait, reason: "approval" };
function stateFrame(streaming: boolean): UplinkFrame {
  return { t: "state", sessionId: meta.id, model: "m", streaming, title: "T" };
}
function said(role: string): UplinkFrame {
  return {
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: `${role}-1`,
    role,
    text: "words",
    at: 1,
  };
}
const toolStarted: UplinkFrame = {
  t: "tool",
  sessionId: meta.id,
  phase: "start",
  callId: "c1",
  name: "bash",
  status: "running",
  preview: "",
};

test("a replay ends a session's backfill with its unsettled attention, until a frame settles it", () => {
  const cases: [string, AttentionFrame, UplinkFrame[], boolean][] = [
    ["idle, then a user message", idleWait, [said("user")], false],
    ["idle, then back at work", idleWait, [stateFrame(true)], false],
    ["idle, then a new question", idleWait, [ask], false],
    ["idle, then bye", idleWait, [{ t: "bye", sessionId: meta.id }], false],
    ["idle, then its own words", idleWait, [said("assistant")], true],
    ["idle, then a tool", idleWait, [toolStarted], true],
    ["idle, still idle", idleWait, [stateFrame(false)], true],
    ["approval, then the tools move on", approvalWait, [toolStarted], false],
    [
      "approval, then the agent speaks",
      approvalWait,
      [said("assistant")],
      false,
    ],
    ["approval, then a user message", approvalWait, [said("user")], false],
    ["approval, still working", approvalWait, [stateFrame(true)], true],
    [
      "approval, stopped then working again",
      approvalWait,
      [stateFrame(false), stateFrame(true)],
      false,
    ],
  ];
  for (const [name, wait, after, kept] of cases) {
    svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
    const registration = svc.registerCollabSession(meta, () => {});
    setSystemTime(1_000);
    registration.emit(stateFrame(true));
    registration.emit(wait);
    for (const frame of after) registration.emit(frame);
    const replayed = svc.replay();
    const waits = replayed.filter((frame) => frame.t === "attention");
    expect([name, waits]).toEqual([name, kept ? [{ ...wait, at: 1_000 }] : []]);
    // It closes the session's backfill, after its transcript and questions.
    if (kept) expect(replayed.at(-2)).toEqual({ ...wait, at: 1_000 });
    registration.close();
  }
});

test("each attention is stamped once with when its wait began, a newer one later even in the same millisecond", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const relayed: ClientMessage[] = [];
  const unsubscribe = svc.subscribe((frame) => relayed.push(frame));
  setSystemTime(2_000);
  registration.emit(idleWait);
  registration.emit(approvalWait);
  // One that carries its own time keeps it.
  registration.emit({ ...idleWait, at: 42 });
  expect(relayed.filter((frame) => frame.t === "attention")).toEqual([
    { ...idleWait, at: 2_000 },
    { ...approvalWait, at: 2_001 },
    { ...idleWait, at: 42 },
  ]);
  // The newest replaces the rest.
  expect(svc.replay().filter((frame) => frame.t === "attention")).toEqual([
    { ...idleWait, at: 42 },
  ]);
  unsubscribe();
  registration.close();
});

test("an interaction is stamped with when the host first saw it, and a re-sent one keeps that", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const registration = svc.registerCollabSession(meta, () => {});
  const relayed: ClientMessage[] = [];
  const unsubscribe = svc.subscribe((frame) => relayed.push(frame));
  const { at: _, ...unstamped } = ask;
  setSystemTime(3_000);
  registration.emit(unstamped);
  setSystemTime(9_000);
  registration.emit(unstamped);
  expect(relayed.filter((frame) => frame.t === "interaction")).toEqual([
    { ...unstamped, at: 3_000 },
    { ...unstamped, at: 3_000 },
  ]);
  expect(svc.replay()).toContainEqual({ ...unstamped, at: 3_000 });
  unsubscribe();
  registration.close();
});

test("an IPC feed bridge's attention reaches clients and the replay", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const feed = await openFeed(svc, path);
  const relayed = Promise.withResolvers<ClientMessage>();
  const unsubscribe = svc.subscribe((frame) => {
    if (frame.t === "attention") relayed.resolve(frame);
  });
  setSystemTime(4_000);
  feed.send(idleWait);
  expect(await relayed.promise).toEqual({ ...idleWait, at: 4_000 });
  expect(svc.replay().at(-2)).toEqual({ ...idleWait, at: 4_000 });
  unsubscribe();
  feed.close();
});

test("the host names each phone prompt on the user message omp makes of it, lists the rest at replayEnd, and replays an overtaken reply below the steer", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const registration = svc.registerCollabSession(meta, () => {});
  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await ready.promise;

  const prompt = (text: string, clientId: string) =>
    svc?.deliverDownlink({
      t: "prompt",
      sessionId: meta.id,
      text,
      mode: "steer",
      clientId,
    });
  const said = (msgId: string, role: string, text: string): MsgFrame => ({
    t: "msg",
    sessionId: meta.id,
    phase: role === "user" ? "end" : "update",
    msgId,
    role,
    text,
    at: 1,
  });
  prompt("go", "c1");
  prompt("go", "c2");
  registration.emit(said("a1", "assistant", "Reading"));
  // A /btw request with the same words is no phone prompt: it names none.
  registration.emit({ ...said("b1", "user", "go"), kind: BTW_INJECT_KIND });
  // omp takes the first "go" in: the oldest prompt with that text is named.
  registration.emit(said("u1", "user", "go"));
  // A re-sent copy of that message (a reconnect's snapshot) claims nothing more.
  registration.emit(said("u1", "user", "go"));
  // The reply streams on after the steer: the replay puts it below the steer.
  registration.emit(said("a1", "assistant", "Reading. Going now."));
  const replay = svc.replay("sync-7");
  expect(
    replay.flatMap((f) =>
      f.t === "msg" ? [`${f.msgId}${f.clientId ? `:${f.clientId}` : ""}`] : [],
    ),
  ).toEqual(["b1", "u1:c1", "a1"]);
  expect(replay.at(-1)).toEqual({
    t: "replayEnd",
    syncId: "sync-7",
    queued: ["c2"],
  });
  control.close();
  registration.close();
});

/** A Collab session with a prompt-control conn that records every prompt it
 *  is handed; `next()` resolves with the next one. */
async function promptControlFixture(service: AgentService, path: string) {
  const registration = service.registerCollabSession(meta, () => {});
  const control = await connectIpc(path, "tok");
  const ready = Promise.withResolvers<void>();
  const handed: string[] = [];
  let waiting: PromiseWithResolvers<string> | undefined;
  control.onFrame((frame) => {
    if (frame.t === "promptControlReady") ready.resolve();
    if (frame.t !== "prompt" || frame.clientId === undefined) return;
    handed.push(frame.clientId);
    waiting?.resolve(frame.clientId);
    waiting = undefined;
  });
  control.send({
    t: "hello",
    token: "tok",
    role: "prompt-control",
    session: meta,
  });
  await ready.promise;
  return {
    registration,
    control,
    handed,
    prompt: (text: string, clientId: string) =>
      service.deliverDownlink({
        t: "prompt",
        sessionId: meta.id,
        text,
        mode: "followUp",
        clientId,
      }),
    next: (): Promise<string> => {
      waiting = Promise.withResolvers<string>();
      return waiting.promise;
    },
  };
}

test("a prompt resent under its clientId is handed to omp once, and once taken in it gets its echo again", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const echoes: MsgFrame[] = [];
  const unsubscribe = svc.subscribe((frame) => {
    if (frame.t === "msg") echoes.push(frame);
  });

  let next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  // Resent while omp still holds it: nothing is handed over, nothing echoed.
  fx.prompt("go", "c1");
  expect(echoes).toEqual([]);
  expect(svc.replay("s").at(-1)).toEqual({
    t: "replayEnd",
    syncId: "s",
    queued: ["c1"],
  });

  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "go",
    at: 5,
  });
  const echo: MsgFrame = {
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "go",
    at: 5,
    clientId: "c1",
  };
  expect(echoes).toEqual([echo]);
  // Resent after omp took it in: the same echo again, still not handed over.
  fx.prompt("go", "c1");
  expect(echoes).toEqual([echo, echo]);

  // The next prompt is the next one omp sees: the resends never reached it.
  next = fx.next();
  fx.prompt("more", "c2");
  expect(await next).toBe("c2");
  expect(fx.handed).toEqual(["c1", "c2"]);
  unsubscribe();
  fx.control.close();
  fx.registration.close();
});

test("omp's user message with the attached-video note still settles the phone's prompt", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const echoes: MsgFrame[] = [];
  const unsubscribe = svc.subscribe((frame) => {
    if (frame.t === "msg") echoes.push(frame);
  });

  const next = fx.next();
  fx.prompt("what happens here?", "c1");
  expect(await next).toBe("c1");
  // The bridge added the note; the phone's copy of the text never had it.
  const text = withAttachedFiles("what happens here?", [
    {
      kind: "video",
      path: "C:\\Temp\\omp-remote-uploads\\s\\a-clip.mp4",
      mimeType: "video/mp4",
      size: 3_000_000,
    },
  ]);
  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text,
    at: 5,
  });
  expect(echoes).toEqual([
    {
      t: "msg",
      sessionId: meta.id,
      phase: "end",
      msgId: "u1",
      role: "user",
      text,
      at: 5,
      clientId: "c1",
    },
  ]);
  // Taken in: no longer listed as waiting.
  expect(svc.replay("s").at(-1)).toEqual({ t: "replayEnd", syncId: "s" });
  unsubscribe();
  fx.control.close();
  fx.registration.close();
});

test("a prompt command's user message is named by the expansion its bridge reports, past a desk message that came first and a steer that overtook a follow-up", async () => {
  const path = ipcAddr();
  const service = new AgentService({ token: "tok", ipcPath: path });
  svc = service;
  await service.start();
  const listed = Promise.withResolvers<void>();
  const echoes: MsgFrame[] = [];
  const third = Promise.withResolvers<void>();
  const unsubscribe = service.subscribe((m) => {
    if (m.t === "sessions" && m.sessions.some((s) => s.id === meta.id))
      listed.resolve();
    if (m.t !== "msg") return;
    echoes.push(m);
    if (echoes.length === 3) third.resolve();
  });
  const feed = await connectIpc(path, "tok");
  const got = inbox(feed);
  feed.send({
    t: "hello",
    token: "tok",
    session: meta,
    capabilities: ["commands"],
  });
  await listed.promise;
  for (const [clientId, mode] of [
    ["review", "followUp"],
    ["fix", "steer"],
  ] as const)
    service.deliverDownlink({
      t: "prompt",
      sessionId: meta.id,
      text: `/${clientId}`,
      mode,
      clientId,
      command: { name: clientId, args: "" },
    });
  await got.next((f) => f.t === "prompt" && f.clientId === "fix");
  // The bridge reports each expansion before omp gets it.
  for (const [clientId, text] of [
    ["review", "Review the diff."],
    ["fix", "Fix the build."],
  ] as const)
    feed.send({ t: "promptExpanded", sessionId: meta.id, clientId, text });
  const user = (msgId: string, text: string): Frame => ({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId,
    role: "user",
    text,
  });
  // Typed at the desk while both wait.
  feed.send(user("u1", "how is it going?"));
  // The steer is taken in first.
  feed.send(user("u2", "Fix the build."));
  feed.send(user("u3", "Review the diff."));
  await third.promise;

  expect(echoes.map((m) => [m.msgId, m.clientId])).toEqual([
    ["u1", undefined],
    ["u2", "fix"],
    ["u3", "review"],
  ]);
  unsubscribe();
  feed.close();
});

test("a command prompt for a bridge that runs no commands is refused with its clientId and never counted as handed over", async () => {
  const path = ipcAddr();
  const service = new AgentService({ token: "tok", ipcPath: path });
  svc = service;
  await service.start();
  const sent: ClientMessage[] = [];
  service.subscribe((m) => sent.push(m));
  const registration = service.registerCollabSession(meta, () => {});
  // A bridge from before commands: it would strip `command` and send the
  // typed `/fix 12` to the model.
  const old = await helloPromptControl(path, meta, ["closeSession"]);
  const fix: ControlFrame = {
    t: "prompt",
    sessionId: meta.id,
    text: "/fix 12",
    mode: "steer",
    clientId: "c1",
    command: { name: "fix", args: "12" },
  };
  service.deliverDownlink(fix);
  service.deliverDownlink({
    t: "prompt",
    sessionId: meta.id,
    text: "plain",
    mode: "steer",
    clientId: "c2",
  });
  await old.got.next((f) => f.t === "prompt");

  expect(
    old.got.frames.flatMap((f) => (f.t === "prompt" ? [f.clientId] : [])),
  ).toEqual(["c2"]);
  expect(sent.filter((m) => m.t === "controlError")).toMatchObject([
    {
      t: "controlError",
      sessionId: meta.id,
      action: "prompt",
      code: "unsupported",
      clientId: "c1",
    },
  ]);
  // Only the plain prompt waits on omp.
  expect(service.replay("s").at(-1)).toEqual({
    t: "replayEnd",
    syncId: "s",
    queued: ["c2"],
  });

  // Restarted with a bridge that runs commands, the phone's resend goes.
  const fresh = await helloPromptControl(path, meta, ["commands"]);
  service.deliverDownlink(fix);
  await fresh.got.next((f) => f.t === "prompt");
  expect(
    fresh.got.frames.flatMap((f) => (f.t === "prompt" ? [f.command] : [])),
  ).toEqual([{ name: "fix", args: "12" }]);
  fresh.conn.close();
  old.conn.close();
  registration.close();
});

test("a bounded replay reaches back to the echo of a phone prompt the host still records, so the phone confirms it", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  // omp takes it in, then a long run of replies pushes its echo out of the
  // replay's bound (100 rows).
  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m0",
    role: "assistant",
    text: "before",
    at: 1,
  });
  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "go",
    at: 2,
  });
  for (let i = 1; i <= 150; i++)
    fx.registration.emit({
      t: "msg",
      sessionId: meta.id,
      phase: "end",
      msgId: `m${i}`,
      role: "assistant",
      text: `entry ${i}`,
      at: 3,
    });

  const replayed = svc.replay("s");
  const msgIds = replayed.flatMap((m) => (m.t === "msg" ? [m.msgId] : []));
  // The window starts at the echo, keeping it contiguous with the rest, so
  // paging back still asks for the rows before it.
  expect(msgIds[0]).toBe("u1");
  expect(msgIds).toHaveLength(151);
  expect(replayed).toContainEqual(
    expect.objectContaining({ msgId: "u1", clientId: "c1" }),
  );
  expect(replayed.find((m) => m.t === "transcriptTrimmed")).toEqual({
    t: "transcriptTrimmed",
    sessionId: meta.id,
    older: 1,
    oldest: "m:m0",
  });
  expect(replayed.at(-1)).toEqual({ t: "replayEnd", syncId: "s" });
  fx.control.close();
  fx.registration.close();
});

test("a refused prompt resent under its clientId goes through again", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const refused = Promise.withResolvers<void>();
  const unsubscribe = svc.subscribe((frame) => {
    if (frame.t === "controlError") refused.resolve();
  });

  let next = fx.next();
  fx.prompt("look", "c1");
  expect(await next).toBe("c1");
  fx.control.send({
    t: "controlError",
    sessionId: meta.id,
    action: "prompt",
    code: "control-failed",
    message: "The attached image never reached this machine.",
    clientId: "c1",
  });
  await refused.promise;

  next = fx.next();
  fx.prompt("look", "c1");
  expect(await next).toBe("c1");
  // Handed over again, it waits once more; a third send is held back.
  fx.prompt("look", "c1");
  next = fx.next();
  fx.prompt("then", "c2");
  expect(await next).toBe("c2");
  expect(fx.handed).toEqual(["c1", "c1", "c2"]);
  unsubscribe();
  fx.control.close();
  fx.registration.close();
});

test("a resent prompt the replaced omp never took in goes through; one it took in does not", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  let next = fx.next();
  fx.prompt("first", "c1");
  expect(await next).toBe("c1");
  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "first",
    at: 5,
  });
  next = fx.next();
  fx.prompt("second", "c2");
  expect(await next).toBe("c2");
  // The old omp's room is replaced while its bridge is still connected: that
  // omp may live on, so its prompts are its own.
  const again = svc.registerCollabSession(meta, () => {});
  fx.prompt("second", "c2");
  expect(fx.handed).toEqual(["c1", "c2"]);
  // Its process is gone with its bridge, and the new one connects.
  fx.control.close();
  await until(() => !svc?.hasPromptControl(meta.id));
  const restarted = await openPromptControl(path, { ...meta, pid: 4 });
  const bridge = inbox(restarted);
  fx.prompt("first", "c1");
  fx.prompt("second", "c2");
  expect(await bridge.next((frame) => frame.t === "prompt")).toMatchObject({
    clientId: "c2",
  });
  restarted.close();
  again.close();
  fx.registration.close();
});

test("the resend record holds a resend back for an hour, taken in or still queued", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  setSystemTime(1_000);
  let next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  next = fx.next();
  fx.prompt("later", "c2");
  expect(await next).toBe("c2");
  fx.registration.emit({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "go",
    at: 5,
  });
  // Within the hour both resends are held back.
  setSystemTime(1_000 + 60 * 60 * 1000);
  fx.prompt("go", "c1");
  fx.prompt("later", "c2");
  setSystemTime(1_000 + 60 * 60 * 1000 + 1);
  next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  next = fx.next();
  fx.prompt("later", "c2");
  expect(await next).toBe("c2");
  // Both went through again, and wait to be taken in.
  expect(svc.replay("s").at(-1)).toEqual({
    t: "replayEnd",
    syncId: "s",
    queued: ["c1", "c2"],
  });
  expect(fx.handed).toEqual(["c1", "c2", "c1", "c2"]);
  fx.control.close();
  fx.registration.close();
});

test("each control frame with a clientId is acked once handled, and a repeat is acked again without being acted on", async () => {
  const path = ipcAddr();
  const log: string[] = [];
  const diagnostics: AgentDiagnostic[] = [];
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    spawn: (opts) => {
      log.push(`spawn:${opts.spawnId}`);
      return { route: "terminal" };
    },
    diagnostic: (event) => diagnostics.push(event),
  });
  await svc.start();
  const registration = svc.registerCollabSession(meta, (frame) =>
    log.push(`collab:${frame.t}`),
  );
  const control = await openPromptControl(path, meta);
  const bridge = inbox(control);
  const unsubscribe = svc.subscribe((message) => {
    if (message.t === "controlAck") log.push(`ack:${message.clientId}`);
  });
  const frames: ControlFrame[] = [
    { t: "interrupt", sessionId: meta.id, clientId: "i1" },
    {
      t: "interactionReply",
      sessionId: meta.id,
      id: "q1",
      response: { kind: "approval", decision: "deny" },
      clientId: "r1",
    },
    { t: "setModel", sessionId: meta.id, model: "opus", clientId: "m1" },
    {
      t: "spawn",
      machineId: "m",
      cwd: "/x/p",
      approvalMode: "write",
      spawnId: "n1",
      clientId: "p1",
    },
  ];
  for (const frame of frames) svc.deliverDownlink(frame);
  // The acks were lost with the link: the phone sends every frame again.
  for (const frame of frames) svc.deliverDownlink(frame);

  expect(log).toEqual([
    "collab:interrupt",
    "ack:i1",
    "collab:interactionReply",
    "ack:r1",
    "ack:m1",
    "spawn:n1",
    "ack:p1",
    "ack:i1",
    "ack:r1",
    "ack:m1",
    "ack:p1",
  ]);
  // The bridge got the model change once: a later frame lands after it alone.
  svc.deliverDownlink({
    t: "compact",
    sessionId: meta.id,
    clientId: "c1",
  });
  await bridge.next((frame) => frame.t === "compact");
  expect(
    bridge.frames.flatMap((frame) =>
      frame.t === "setModel" || frame.t === "compact" ? [frame.t] : [],
    ),
  ).toEqual(["setModel", "compact"]);
  expect(
    diagnostics.flatMap((event) =>
      event.event === "control_outcome" && event.outcome === "duplicate"
        ? [event.action]
        : [],
    ),
  ).toEqual(["interrupt", "interactionReply", "setModel"]);
  // A frame without an id (an older phone) gets no ack.
  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  expect(log.at(-1)).toBe("collab:interrupt");
  unsubscribe();
  control.close();
  registration.close();
});

test("a prompt is acked on every send, and its repeat is still handed to omp once", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const acks: string[] = [];
  const unsubscribe = svc.subscribe((message) => {
    if (message.t === "controlAck") acks.push(message.clientId);
  });
  let next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  fx.prompt("go", "c1");
  next = fx.next();
  fx.prompt("more", "c2");
  expect(await next).toBe("c2");
  expect(acks).toEqual(["c1", "c1", "c2"]);
  expect(fx.handed).toEqual(["c1", "c2"]);
  unsubscribe();
  fx.control.close();
  fx.registration.close();
});

test("a prompt-control bridge that closes with no other to take over forgets the prompts omp had not taken in", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const fx = await promptControlFixture(svc, path);
  const next = fx.next();
  fx.prompt("go", "c1");
  expect(await next).toBe("c1");
  expect(svc.replay("s1").at(-1)).toEqual({
    t: "replayEnd",
    syncId: "s1",
    queued: ["c1"],
  });

  // The bridge dies before omp takes the prompt in.
  fx.control.close();
  await until(() => !svc?.hasPromptControl(meta.id));
  expect(svc.hasPromptControl(meta.id)).toBe(false);
  // The replay no longer lists it as waiting, so the phone shows it as not
  // delivered, and its Resend reaches the bridge that comes back.
  expect(svc.replay("s2").at(-1)).toEqual({ t: "replayEnd", syncId: "s2" });
  const back = await openPromptControl(path, meta);
  const bridge = inbox(back);
  fx.prompt("go", "c1");
  expect(await bridge.next((frame) => frame.t === "prompt")).toMatchObject({
    t: "prompt",
    clientId: "c1",
  });
  back.close();
  fx.registration.close();
});

test("a wait that begins in a focused terminal while the user is at the desk is told as seen, live and ahead of it in a replay; an unfocused one is not", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path, hostIdleMs: () => 0 });
  await svc.start();

  const seen = Promise.withResolvers<void>();
  const live: ClientMessage[] = [];
  svc.subscribe((message) => {
    if (message.t !== "attention" && message.t !== "deskSeen") return;
    live.push(message);
    if (message.t === "deskSeen") seen.resolve();
  });
  const front = await connectIpc(path, "tok");
  front.send({ t: "hello", token: "tok", session: meta });
  const back = await connectIpc(path, "tok");
  back.send({ t: "hello", token: "tok", session: { ...meta, id: "s2" } });
  back.send({ t: "focus", sessionId: "s2", focused: false });
  back.send({ t: "attention", sessionId: "s2", reason: "idle" });
  await until(() => live.length === 1);
  front.send({ t: "focus", sessionId: "s1", focused: true });
  // It began long before the user's last input.
  front.send({ t: "attention", sessionId: "s1", reason: "idle", at: 1 });
  await seen.promise;

  const [, wait, told] = live;
  if (wait?.t !== "attention") throw new Error("no wait was relayed");
  expect(told).toEqual({ t: "deskSeen", sessionId: "s1", at: wait.at });
  expect(
    svc
      .replay()
      .filter((frame) => frame.t === "attention" || frame.t === "deskSeen")
      .map((frame) => [frame.t, frame.sessionId]),
  ).toEqual([
    ["deskSeen", "s1"],
    ["attention", "s1"],
    ["attention", "s2"],
  ]);
  front.close();
  back.close();
});

test("a wait the app says it had on screen is told as seen to every device, but not one the app names wrongly or not at all", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const live: ClientMessage[] = [];
  svc.subscribe((message) => {
    if (message.t === "attention" || message.t === "deskSeen")
      live.push(message);
  });
  const session = await connectIpc(path, "tok");
  session.send({ t: "hello", token: "tok", session: meta });
  session.send({ t: "attention", sessionId: "s1", reason: "idle", at: 7 });
  await until(() => live.length === 1);

  // A dismissed notification names no wait; an earlier wait is not this one.
  svc.deliverDownlink({ t: "noticeSeen", sessionId: "s1" });
  svc.deliverDownlink({ t: "noticeSeen", sessionId: "s1", at: 6 });
  expect(live).toHaveLength(1);
  svc.deliverDownlink({ t: "noticeSeen", sessionId: "s1", at: 7 });
  svc.deliverDownlink({ t: "noticeSeen", sessionId: "s1", at: 7 });
  expect(live.slice(1)).toEqual([{ t: "deskSeen", sessionId: "s1", at: 7 }]);
  session.close();
});

test("a prompt omp never took in is told as not delivered when its bridge goes, once per prompt and ahead of the list without the session", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const feed = await openFeed(svc, path);
  const bridge = inbox(feed);
  for (const clientId of ["c1", "c2"])
    svc.deliverDownlink({
      t: "prompt",
      sessionId: meta.id,
      text: clientId,
      mode: "followUp",
      clientId,
    });
  await bridge.next((f) => f.t === "prompt" && f.clientId === "c2");
  // omp took the first one in.
  const relayed = nextMsg(svc);
  feed.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "c1",
  });
  await relayed;
  const sent: ClientMessage[] = [];
  const gone = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    sent.push(m);
    if (m.t === "sessions" && m.sessions.length === 0) gone.resolve();
  });
  sent.length = 0;
  feed.close();
  await gone.promise;
  expect(sent.map((m) => (m.t === "controlError" ? m.clientId : m.t))).toEqual([
    "c2",
    "sessions",
  ]);
  expect(sent[0]).toMatchObject({
    t: "controlError",
    sessionId: meta.id,
    action: "prompt",
    code: "control-failed",
  });
});

test("an IPC-feed session whose omp ends it says bye to the phone ahead of the list without it; one whose bridge only lost its link does not", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const sent: string[] = [];
  let gone = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t === "bye") sent.push(`bye ${m.sessionId}`);
    if (m.t !== "sessions") return;
    sent.push(`list ${m.sessions.length}`);
    if (m.sessions.length === 0) gone.resolve();
  });

  const dropped = await openFeed(svc, path);
  sent.length = 0;
  gone = Promise.withResolvers<void>();
  dropped.close();
  await gone.promise;
  expect(sent).toEqual(["list 0"]);

  // The bridge is back; now omp exits.
  const feed = await openFeed(svc, path);
  sent.length = 0;
  gone = Promise.withResolvers<void>();
  feed.send({ t: "bye", sessionId: meta.id });
  feed.close();
  await gone.promise;
  expect(sent).toEqual([`bye ${meta.id}`, "list 0"]);
});

test.each([
  ["gone at once", [false]],
  ["gone a moment later", [true, false]],
])(
  "an IPC-feed session whose omp died mid-run, its process %s, says bye as unexpected ahead of the list without it",
  async (_when, alive) => {
    const path = ipcAddr();
    const { scheduler, fire } = manualScheduler();
    const asked: number[] = [];
    svc = new AgentService({
      token: "tok",
      ipcPath: path,
      scheduler,
      ompAlive: (pid) => {
        asked.push(pid);
        return alive[asked.length - 1] ?? false;
      },
    });
    await svc.start();
    const feed = await openFeed(svc, path);
    const sent: ClientMessage[] = [];
    svc.subscribe((m) => {
      if (m.t === "bye" || m.t === "state" || m.t === "sessions") sent.push(m);
    });
    feed.send(stateFrame(true));
    await until(() => sent.some((m) => m.t === "state"));
    sent.length = 0;
    feed.close();
    await until(() => asked.length > 0);
    if (alive.length > 1) {
      // Still listed while its bridge may come back.
      expect(sent.map((m) => m.t)).toEqual(["sessions"]);
      expect(svc.snapshot().sessions).toHaveLength(1);
      sent.length = 0;
      fire();
    }
    expect(asked.every((pid) => pid === meta.pid)).toBe(true);
    expect(sent).toMatchObject([
      { t: "bye", sessionId: meta.id, unexpected: true },
      { t: "sessions", sessions: [] },
    ]);
  },
);

test("an IPC-feed session whose bridge only lost its link mid-run stays listed until it is back, and leaves without a bye when it is not", async () => {
  const path = ipcAddr();
  const { scheduler, fire } = manualScheduler();
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    scheduler,
    ompAlive: () => true,
  });
  await svc.start();
  const byes: ClientMessage[] = [];
  let states = 0;
  svc.subscribe((m) => {
    if (m.t === "bye") byes.push(m);
    if (m.t === "state") states++;
  });
  const drop = async (): Promise<void> => {
    const feed = await openFeed(svc as AgentService, path, ["setMode"]);
    const before = states;
    feed.send(stateFrame(true));
    await until(() => states > before);
    feed.close();
    // Listed without the controls of a bridge.
    await until(() => svc?.snapshot().sessions[0]?.controls === undefined);
  };
  await drop();
  expect(svc.snapshot().sessions).toHaveLength(1);
  // Back within the wait: that wait is over.
  const back = await openFeed(svc, path, ["setMode"]);
  await until(() => svc?.snapshot().sessions[0]?.controls !== undefined);
  fire();
  expect(svc.snapshot().sessions).toHaveLength(1);
  back.send({ t: "bye", sessionId: meta.id });
  back.close();
  await until(() => svc?.snapshot().sessions.length === 0);
  expect(byes).toEqual([{ t: "bye", sessionId: meta.id }]);

  await drop();
  fire();
  expect(svc.snapshot().sessions).toEqual([]);
  expect(byes).toHaveLength(1);
});

test("an IPC-feed session omp moves to a new id says no bye: the phone follows it", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const byes: string[] = [];
  let listed = Promise.withResolvers<void>();
  let want = "";
  svc.subscribe((m) => {
    if (m.t === "bye") byes.push(m.sessionId);
    if (m.t !== "sessions") return;
    const ids = m.sessions.map((s) => s.id).sort();
    if (ids.join() === want) listed.resolve();
  });
  const lists = (ids: string): Promise<void> => {
    want = ids;
    listed = Promise.withResolvers<void>();
    return listed.promise;
  };
  const old = await openFeed(svc, path);
  // The new id's bridge says hello while the old one is still connected.
  let next = lists("s1,s2");
  const moved = await connectIpc(path, "tok");
  moved.send({ t: "hello", session: { ...meta, id: "s2", movedFrom: "s1" } });
  await next;
  next = lists("s2");
  old.send({ t: "bye", sessionId: "s1" });
  old.close();
  await next;
  expect(byes).toEqual([]);

  // Another omp resumes the old id and ends it there: that one did end.
  next = lists("s1,s2");
  const resumed = await connectIpc(path, "tok");
  resumed.send({ t: "hello", session: { ...meta, pid: 9 } });
  await next;
  next = lists("s2");
  resumed.send({ t: "bye", sessionId: "s1" });
  resumed.close();
  await next;
  expect(byes).toEqual(["s1"]);
  moved.close();
});

test("a control for a session that is not running is answered with an error ahead of its ack", () => {
  svc = new AgentService({ token: "tok", ipcPath: ipcAddr() });
  const sent: ClientMessage[] = [];
  svc.subscribe((m) => sent.push(m));
  sent.length = 0;
  const frames: ControlFrame[] = [
    {
      t: "prompt",
      sessionId: "gone",
      text: "go",
      mode: "steer",
      clientId: "p1",
    },
    { t: "interrupt", sessionId: "gone", clientId: "i1" },
    { t: "setModel", sessionId: "gone", model: "m", clientId: "m1" },
    { t: "serviceTier", sessionId: "gone", enabled: true, clientId: "s1" },
  ];
  for (const frame of frames) svc.deliverDownlink(frame);
  expect(
    sent.map((m) =>
      m.t === "controlError" ? `${m.action}:${m.clientId}` : m.t,
    ),
  ).toEqual([
    "prompt:p1",
    "controlAck",
    "interrupt:i1",
    "controlAck",
    "setModel:m1",
    "controlAck",
    "serviceTier:s1",
    "controlAck",
  ]);
  expect(sent[2]).toMatchObject({
    code: "control-failed",
    message: "This session is no longer running.",
  });
});

test("a command with long arguments goes to a bridge that takes them, and is refused with a reason for one that does not", async () => {
  const path = ipcAddr();
  svc = new AgentService({ token: "tok", ipcPath: path });
  await svc.start();
  const args = "x".repeat(20_000);
  const prompt: Frame = {
    t: "prompt",
    sessionId: meta.id,
    text: `/fix ${args}`,
    mode: "steer",
    clientId: "c1",
    command: { name: "fix", args },
  };
  const errors: ClientMessage[] = [];
  svc.subscribe((m) => {
    if (m.t === "controlError") errors.push(m);
  });
  const old = await openPromptControl(path, meta, ["commands"]);
  svc.deliverDownlink(prompt);
  expect(errors).toEqual([
    expect.objectContaining({
      action: "prompt",
      code: "unsupported",
      clientId: "c1",
      message: expect.stringContaining("8000"),
    }),
  ]);
  old.close();
  await until(() => !svc?.hasPromptControl(meta.id));

  const now = await openPromptControl(path, meta, ["commands", "longCommands"]);
  const bridge = inbox(now);
  svc.deliverDownlink(prompt);
  expect(await bridge.next((f) => f.t === "prompt")).toEqual(prompt);
  expect(errors).toHaveLength(1);
  now.close();
});

test("closing the newer of two omps on one session gives it back to the older one, with its transcript, footer and question", async () => {
  const path = ipcAddr();
  const events: AgentDiagnostic[] = [];
  let waiting: { of: AgentDiagnostic["event"]; done: () => void } | undefined;
  svc = new AgentService({
    token: "tok",
    ipcPath: path,
    diagnostic: (event) => {
      events.push(event);
      if (event.event === waiting?.of) waiting.done();
    },
  });
  const nextEvent = (of: AgentDiagnostic["event"]): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting = { of, done: resolve };
    return promise;
  };
  await svc.start();
  const older = await openFeed(svc, path);
  const prompts = inbox(older);
  const relayed = nextMsg(svc);
  older.send({
    t: "state",
    sessionId: meta.id,
    model: "older",
    streaming: false,
    title: "T",
  });
  older.send(ask);
  older.send({
    t: "msg",
    sessionId: meta.id,
    phase: "end",
    msgId: "m1",
    role: "assistant",
    text: "from the older",
  });
  await relayed;

  // A second live omp resumes the same session: the phone follows that one.
  let connected = nextEvent("ipc_session_connected");
  const newer = await connectIpc(path, "tok");
  newer.send({ t: "hello", session: { ...meta, pid: 4 } });
  await connected;
  const state = Promise.withResolvers<void>();
  svc.subscribe((m) => {
    if (m.t === "state" && m.model === "newer") state.resolve();
  });
  newer.send({
    t: "state",
    sessionId: meta.id,
    model: "newer",
    streaming: true,
    title: "T",
  });
  await state.promise;
  expect(svc.replay().some((m) => m.t === "interaction")).toBe(false);

  connected = nextEvent("ipc_session_connected");
  newer.send({ t: "bye", sessionId: meta.id });
  newer.close();
  await connected;
  expect(svc.snapshot().sessions).toEqual([
    expect.objectContaining({ id: meta.id, pid: meta.pid }),
  ]);
  const replay = svc.replay();
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "msg", text: "from the older" }),
  );
  expect(replay).toContainEqual(
    expect.objectContaining({ t: "state", model: "older" }),
  );
  expect(replay.some((m) => m.t === "interaction")).toBe(true);
  // Its controls reach the older omp again.
  svc.deliverDownlink({ t: "interrupt", sessionId: meta.id });
  await prompts.next((f) => f.t === "interrupt");
  expect(events.filter((e) => e.event === "ipc_session_parked")).toEqual([
    { event: "ipc_session_parked", sessionId: meta.id, role: "feed" },
  ]);
  older.close();
});

test.each(["prompt-control", "feed"] as const)(
  "a %s bridge that says hello again after a /move lists its session in the new folder",
  async (role) => {
    const path = ipcAddr();
    svc = new AgentService({ token: "tok", ipcPath: path });
    await svc.start();
    const from: SessionMeta = { ...meta, repo: "main", worktree: "wt" };
    const registration =
      role === "feed" ? undefined : svc.registerCollabSession(from, () => {});
    const conn =
      role === "feed"
        ? await openFeed(svc, path)
        : await openPromptControl(path, from);
    const moved = Promise.withResolvers<SessionMeta | undefined>();
    svc.subscribe((m) => {
      if (m.t === "sessions" && m.sessions[0]?.cwd === "/y/q")
        moved.resolve(m.sessions[0]);
    });
    conn.send({
      t: "hello",
      session: { ...meta, cwd: "/y/q", project: "q" },
      ...(role === "feed" ? {} : { role }),
    });
    const listed = await moved.promise;
    expect(listed).toMatchObject({ id: meta.id, cwd: "/y/q", project: "q" });
    expect(listed).not.toHaveProperty("repo");
    expect(listed).not.toHaveProperty("worktree");
    expect(svc.snapshot().sessions).toHaveLength(1);
    conn.close();
    registration?.close();
  },
);
