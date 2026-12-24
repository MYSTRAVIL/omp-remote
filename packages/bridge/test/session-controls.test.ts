import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionModeRequest,
  SessionModeResult,
  SessionModeState,
} from "@oh-my-pi/pi-coding-agent";
import { expandPromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import type { OmpCommandHost } from "../src/commands";
import ompRemoteBridge from "../src/index";
import type { OmpSettingsLayers } from "../src/modes";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-ctl-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
const skillDir = join(stateDir, "skills", "demo");
await mkdir(skillDir, { recursive: true });
await writeFile(join(skillDir, "SKILL.md"), "---\nname: demo\n---\nDo it.\n");
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let server: IpcServer | undefined;
let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  setSystemTime();
  await shutdown?.();
  shutdown = undefined;
  await server?.close();
  server = undefined;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** An IPC server standing in for the host-agent: every frame the bridge
 *  sends, and its connection to send frames back. */
async function listen() {
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-ctl-${Math.random().toString(36).slice(2)}`
      : join(
          tmpdir(),
          `omp-remote-ctl-${Math.random().toString(36).slice(2)}.sock`,
        );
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

/** omp's expansion and skill rendering; one markdown command `fix`. */
const host: OmpCommandHost = {
  discoverSlashCommands: async () => [
    {
      name: "fix",
      description: "Fix",
      content: "Fix issue $1 now.",
      source: "via test",
    },
  ],
  discoverPromptTemplates: async () => [],
  expandPromptTemplate,
  buildSkillPromptMessage,
};

/** What a fake omp's async jobs look like: `running` maps a job id to its
 *  label; `canCancel` false is an omp before 19.3 (a snapshot, no cancel). */
interface FakeJobs {
  running: Map<string, string>;
  canCancel?: boolean;
}

/** The bridge against a fake interactive omp session in IPC-feed mode, or in
 *  Collab mode (`collab`). */
function loadBridge(
  path: string,
  answer: (r: SessionModeRequest) => SessionModeResult,
  settings?: OmpSettingsLayers,
  options: {
    jobs?: FakeJobs;
    collab?: boolean;
    /** omp's `setModel`, for the one model it knows, `p/known`. */
    setModel?: () => Promise<boolean>;
    setThinkingLevel?: () => void;
    /** An omp whose queue the bridge can read; nothing waits in it. */
    readableQueue?: boolean;
  } = {},
) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = options.collab ? "collab" : "";
  const { jobs } = options;
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  const sent: { content: unknown; options: unknown }[] = [];
  const messages: { message: unknown; options: unknown }[] = [];
  const delivered = { next: Promise.withResolvers<void>() };
  const record = <T>(list: T[], item: T) => {
    list.push(item);
    delivered.next.resolve();
    delivered.next = Promise.withResolvers<void>();
  };
  const title: { name: string | undefined; source?: "user" | "auto" } = {
    name: "Auto title",
    source: "auto",
  };
  const nameListeners = new Set<() => void>();
  let modeState: SessionModeState = {
    plan: { status: "inactive" },
    vibe: { status: "inactive" },
    precise: { status: "inactive" },
    goal: { status: "inactive" },
    loop: { status: "inactive" },
  };
  const session = { id: "s1" };
  /** `ctx.setTimeout` timers, by handle; `scheduled` resolves on the next. */
  const timers: { run: () => unknown; cleared: boolean }[] = [];
  const scheduled = { next: Promise.withResolvers<void>() };
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => title.name,
    setSessionName: async (name: string) => {
      title.name = name;
      title.source = "user";
      for (const listener of nameListeners) listener();
    },
    getThinkingLevel: () => "medium",
    getServiceTiers: () => ({}),
    setServiceTier: noop,
    setThinkingLevel: options.setThinkingLevel ?? noop,
    setModel: options.setModel ?? (async () => true),
    getCommands: () => [
      { name: "skill:demo", source: "skill", path: join(skillDir, "SKILL.md") },
    ],
    sendUserMessage: (content: unknown, options: unknown) =>
      record(sent, { content, options }),
    sendMessage: (message: unknown, options: unknown) =>
      record(messages, { message, options }),
  };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => session.id,
      getSessionFile: () => undefined,
      getHeader: () => ({ titleSource: title.source }),
      getBranch: () => [],
      onSessionNameChanged: (cb: () => void) => {
        nameListeners.add(cb);
        return () => nameListeners.delete(cb);
      },
    },
    models: {
      current: () => ({ id: "m", provider: "p", name: "M" }),
      list: () => [],
      resolve: (spec: string) =>
        spec === "p/known"
          ? { id: "known", provider: "p", name: "Known" }
          : undefined,
    },
    sessionModes: {
      getState: () => modeState,
      set: async (request: SessionModeRequest) => {
        const result = answer(request);
        modeState = result.state;
        return result;
      },
    },
    isIdle: () => true,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () =>
      jobs && {
        running: [...jobs.running].map(([id, label]) => ({
          id,
          type: "bash",
          label,
          status: "running",
          startTime: 1,
        })),
        recent: [],
      },
    ...(jobs && jobs.canCancel !== false
      ? { cancelAsyncJob: (id: string) => jobs.running.delete(id) }
      : {}),
    setInterval: () => 0,
    setTimeout: (run: () => unknown) => {
      timers.push({ run, cleared: false });
      scheduled.next.resolve();
      scheduled.next = Promise.withResolvers<void>();
      return timers.length - 1;
    },
    clearTimer: (handle: number) => {
      const timer = timers[handle];
      if (timer) timer.cleared = true;
    },
  };
  class AgentSession {
    readonly sessionManager = ctx.sessionManager;
    readonly isCollabReplica = false;
    readonly agent = {
      peekSteeringQueue: () => [],
      peekFollowUpQueue: () => [],
      peekUndeliveredQueuedMessages: () => [],
      onQueueChange: () => noop,
    };
  }
  const main = { session: new AgentSession() };
  const exported = options.readableQueue
    ? {
        AgentSession,
        MAIN_AGENT_ID: "Main",
        AgentRegistry: { global: () => ({ get: () => main }) },
      }
    : undefined;
  // Test fake: only the slice of omp's extension API the bridge touches.
  const api = { ...pi, pi: exported } as unknown as ExtensionAPI;
  ompRemoteBridge(api, async () => ({
    ...host,
    settings,
  }));
  const fire = async (name: string, event: unknown = {}): Promise<void> => {
    // Test fake: the bridge reads only the fields `ctx` defines above.
    const c = ctx as unknown as ExtensionContext;
    await Promise.all((handlers.get(name) ?? []).map((h) => h(event, c)));
  };
  shutdown = () => fire("session_shutdown");
  return {
    fire,
    sent,
    messages,
    delivered,
    title,
    nameListeners,
    session,
    timers,
    scheduled,
  };
}

const GOAL: SessionModeState = {
  plan: { status: "inactive" },
  vibe: { status: "inactive" },
  precise: { status: "inactive" },
  goal: { status: "active", objective: "ship the release" },
  loop: { status: "inactive" },
};
const unchanged = (state: SessionModeState): SessionModeResult => ({
  ok: true,
  changed: false,
  state,
});

test("on connect the bridge sends the session's modes and commands", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, () =>
    unchanged({ ...GOAL, goal: { status: "inactive" } }),
  );
  await omp.fire("session_start");
  expect(await ipc.next("modes")).toEqual({
    t: "modes",
    sessionId: "s1",
    plan: { status: "inactive" },
    precise: { status: "inactive" },
    goal: { status: "inactive" },
    controllable: true,
  });
  expect((await ipc.next("commands")).commands).toEqual([
    { name: "skill:demo", source: "skill" },
    { name: "fix", source: "prompt", description: "Fix" },
  ]);
});

test("a goal start enters goal mode and sends its objective; a refusal comes back as the phone's controlError", async () => {
  const ipc = await listen();
  let refuse = false;
  const omp = loadBridge(ipc.path, (request) =>
    request.mode === "goal" && request.action === "enter"
      ? { ok: true, changed: true, state: GOAL }
      : refuse
        ? {
            ok: false,
            code: "conflict",
            message: "Exit goal mode first.",
            state: GOAL,
          }
        : unchanged(GOAL),
  );
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("modes");
  conn.send({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "goal", action: "enter", objective: "ship the release" },
  });
  await omp.delivered.next.promise;
  expect(omp.sent).toEqual([
    { content: "ship the release", options: undefined },
  ]);

  refuse = true;
  conn.send({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "plan", action: "enter" },
    clientId: "c1",
  });
  expect(await ipc.next("controlError")).toEqual({
    t: "controlError",
    sessionId: "s1",
    action: "setMode",
    code: "control-failed",
    message: "Exit goal mode first.",
    clientId: "c1",
  });
});

test("a command runs as omp's /name would, as the phone's send mode says, a prompt command's expansion reported to the host-agent; an unknown one is refused with its clientId", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, () => unchanged(GOAL));
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("commands");

  conn.send({
    t: "prompt",
    sessionId: "s1",
    text: "/skill:demo be brief",
    mode: "steer",
    clientId: "c1",
    command: { name: "skill:demo", args: "be brief" },
  });
  await omp.delivered.next.promise;
  expect(omp.messages[0]?.options).toEqual({ triggerTurn: true });
  expect(omp.messages[0]?.message).toMatchObject({
    customType: "skill-prompt",
    display: true,
    attribution: "user",
    details: { name: "demo", args: "be brief", prompt: "/skill:demo be brief" },
  });

  conn.send({
    t: "prompt",
    sessionId: "s1",
    text: "/fix 12",
    mode: "followUp",
    clientId: "c2",
    command: { name: "fix", args: "12" },
  });
  await omp.delivered.next.promise;
  expect(omp.sent).toEqual([
    { content: "Fix issue 12 now.", options: undefined },
  ]);
  // The user message omp makes carries the expansion: the host-agent names
  // it by that text. A skill's message keeps what was typed.
  expect(await ipc.next("promptExpanded")).toEqual({
    t: "promptExpanded",
    sessionId: "s1",
    clientId: "c2",
    text: "Fix issue 12 now.",
  });

  conn.send({
    t: "prompt",
    sessionId: "s1",
    text: "/gone",
    mode: "steer",
    clientId: "c9",
    command: { name: "gone", args: "" },
  });
  expect(await ipc.next("controlError")).toMatchObject({
    action: "prompt",
    code: "control-failed",
    clientId: "c9",
  });
  expect(omp.sent).toHaveLength(1);
  expect(omp.messages).toHaveLength(1);
  expect(ipc.seen.filter((f) => f.t === "promptExpanded")).toHaveLength(1);
});

test("a skill omp fails to send, which it tells nobody, is told as not delivered once omp sat idle for 10 s; one it took in is not", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, () => unchanged(GOAL), undefined, {
    readableQueue: true,
  });
  setSystemTime(1_000_000);
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("commands");
  const run = async (clientId: string, args: string): Promise<void> => {
    const handedOver = omp.scheduled.next.promise;
    conn.send({
      t: "prompt",
      sessionId: "s1",
      text: `/skill:demo ${args}`,
      mode: "steer",
      clientId,
      command: { name: "skill:demo", args },
    });
    await handedOver;
  };
  await run("c1", "one");
  await run("c2", "two");
  await omp.fire("message_end", {
    message: {
      role: "custom",
      customType: "skill-prompt",
      attribution: "user",
      content: "Do it.",
      details: { name: "demo", args: "two", prompt: "/skill:demo two" },
      timestamp: 1_000_000,
    },
  });
  setSystemTime(1_010_000);
  for (const timer of omp.timers) if (!timer.cleared) timer.run();
  expect(await ipc.next("controlError")).toMatchObject({
    action: "prompt",
    message: "Taken back at the desk, or dropped, before the agent got it.",
    clientId: "c1",
  });
  expect(ipc.seen.filter((f) => f.t === "controlError")).toHaveLength(1);
});

test("a file that is neither image nor video is saved and named in the prompt", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, () => unchanged(GOAL));
  await omp.fire("session_start");
  const conn = await ipc.conn;
  const bytes = Buffer.from("hello");
  conn.send({
    t: "resourceInit",
    sessionId: "s1",
    transferId: "t1",
    name: "notes.txt",
    mimeType: "text/plain",
    size: bytes.length,
    totalChunks: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  conn.send({
    t: "resourceChunk",
    sessionId: "s1",
    transferId: "t1",
    index: 0,
    data: bytes.toString("base64"),
  });
  const ready = await ipc.next("resourceReady");
  conn.send({
    t: "prompt",
    sessionId: "s1",
    text: "read this",
    mode: "steer",
    attachments: [ready.resourceId],
  });
  await omp.delivered.next.promise;
  const content = omp.sent[0]?.content;
  if (typeof content !== "string") throw new Error("expected text");
  const match =
    /^read this\n\n\[Attached file: (.+-notes\.txt) \(text\/plain, 5 B\)\]$/.exec(
      content,
    );
  expect(match).not.toBeNull();
  await rm(match?.[1] ?? "", { force: true });
});

test("a rename from the phone or at the desk reaches the IPC feed's title at once, over the pinned generated title", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, () => unchanged(GOAL));
  await omp.fire("session_start");
  const conn = await ipc.conn;
  expect((await ipc.next("hello")).session.title).toBe("Auto title");
  // omp re-titles on its own: the phone keeps the first title.
  omp.title.name = "Generated later";
  await omp.fire("turn_end");
  expect((await ipc.next("state", (s) => s.title === "Auto title")).title).toBe(
    "Auto title",
  );

  conn.send({
    t: "renameSession",
    sessionId: "s1",
    name: "From the phone",
    clientId: "c3",
  });
  await ipc.next("state", (s) => s.title === "From the phone");

  // `/rename` at the desk: omp's session manager reports it, no event does.
  omp.title.name = "From the desk";
  for (const listener of omp.nameListeners) listener();
  await ipc.next("state", (s) => s.title === "From the desk");
});

test("a mode switch held on omp's busy refusal is dropped with its retry when omp switches session", async () => {
  const ipc = await listen();
  const asked: SessionModeRequest[] = [];
  const omp = loadBridge(ipc.path, (request) => {
    if (request.mode !== "plan") return unchanged(GOAL);
    asked.push(request);
    return { ok: false, code: "busy", message: "Busy.", state: GOAL };
  });
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("modes");
  const scheduled = omp.scheduled.next.promise;
  conn.send({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "plan", action: "enter" },
    clientId: "c1",
  });
  await scheduled;
  expect(omp.timers.map((timer) => timer.cleared)).toEqual([false]);

  // `/new` at the desk.
  omp.session.id = "s2";
  await omp.fire("session_switch");
  await ipc.next("hello", (hello) => hello.session.id === "s2");
  expect(omp.timers.map((timer) => timer.cleared)).toEqual([true]);
  // A timer that fired anyway, and omp's next idle signal, find nothing held.
  await omp.timers[0]?.run();
  await omp.fire("agent_end");
  expect(asked).toHaveLength(1);
  expect(ipc.seen.some((frame) => frame.t === "controlError")).toBe(false);
});

test("a mode omp's settings turn off reaches the phone as unavailable right after omp's refusal, until omp switches session", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, (request) =>
    request.mode === "plan" && request.action === "enter"
      ? {
          ok: false,
          code: "disabled",
          message: "Plan mode is disabled in settings (plan.enabled).",
          state: GOAL,
        }
      : unchanged(GOAL),
  );
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("modes");
  conn.send({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "plan", action: "enter" },
    clientId: "c1",
  });
  expect(await ipc.next("controlError")).toMatchObject({
    action: "setMode",
    message: "Plan mode is disabled in settings (plan.enabled).",
    clientId: "c1",
  });
  const off = await ipc.next("modes", (m) => m.plan.available === false);
  expect(off.goal.available).toBeUndefined();
  expect(off.controllable).toBe(true);

  // `/new` at the desk: the new session's modes are not known to be off.
  omp.session.id = "s2";
  await omp.fire("session_switch");
  const fresh = await ipc.next("modes", (m) => m.sessionId === "s2");
  expect(fresh.plan).toEqual({ status: "inactive" });
});

test("a mode omp's settings turn off is unavailable in the first modes frame and in a new session's, without any switch asked", async () => {
  const ipc = await listen();
  const asked: SessionModeRequest[] = [];
  const omp = loadBridge(
    ipc.path,
    (request) => {
      asked.push(request);
      return unchanged(GOAL);
    },
    {
      getGlobalSettings: () => ({ plan: { enabled: false } }),
      getProjectSettings: () => ({}),
    },
  );
  await omp.fire("session_start");
  await ipc.conn;
  const first = await ipc.next("modes");
  expect(first.plan.available).toBe(false);
  expect(first.goal.available).toBeUndefined();
  expect(first.controllable).toBe(true);

  // `/new` at the desk: a new session reads the same settings.
  omp.session.id = "s2";
  await omp.fire("session_switch");
  const fresh = await ipc.next("modes", (m) => m.sessionId === "s2");
  expect(fresh.plan.available).toBe(false);
  // omp was never asked to enter plan mode, and never refused anything.
  expect(asked.some((r) => r.mode === "plan")).toBe(false);
  expect(ipc.seen.some((frame) => frame.t === "controlError")).toBe(false);
});

for (const collab of [false, true]) {
  test(`${collab ? "in Collab mode " : ""}a job cancel stops that job through omp, republishes the job list, and a job that already ended comes back as the phone's controlError`, async () => {
    const ipc = await listen();
    const running = new Map([
      ["j1", "build"],
      ["j2", "tests"],
    ]);
    const omp = loadBridge(ipc.path, () => unchanged(GOAL), undefined, {
      jobs: { running },
      collab,
    });
    await omp.fire("session_start");
    const conn = await ipc.conn;
    expect((await ipc.next("hello")).capabilities).toContain("cancelJob");
    expect((await ipc.next("jobs")).running.map((j) => j.id)).toEqual([
      "j1",
      "j2",
    ]);

    conn.send({ t: "cancelJob", sessionId: "s1", jobId: "j1", clientId: "c1" });
    const after = await ipc.next("jobs", (f) => f.running.length === 1);
    expect(after.running.map((j) => j.id)).toEqual(["j2"]);
    expect([...running.keys()]).toEqual(["j2"]);
    expect(ipc.seen.filter((f) => f.t === "controlError")).toEqual([]);

    // The job ended between the phone's list and its tap.
    conn.send({ t: "cancelJob", sessionId: "s1", jobId: "j1", clientId: "c2" });
    expect(await ipc.next("controlError")).toEqual({
      t: "controlError",
      sessionId: "s1",
      action: "cancelJob",
      code: "control-failed",
      message: "That job already ended.",
      clientId: "c2",
    });
    expect([...running.keys()]).toEqual(["j2"]);
  });
}

test("the hello offers cancelJob only when omp can cancel one job", async () => {
  for (const jobs of [
    { running: new Map([["j1", "build"]]), canCancel: false },
    undefined,
  ]) {
    const ipc = await listen();
    const omp = loadBridge(ipc.path, () => unchanged(GOAL), undefined, {
      jobs,
    });
    await omp.fire("session_start");
    const hello = await ipc.next("hello");
    expect(hello.capabilities).toContain("renameSession");
    expect(hello.capabilities).not.toContain("cancelJob");
    await shutdown?.();
    shutdown = undefined;
    await server?.close();
    server = undefined;
  }
});

test("a model or effort switch omp cannot make tells the phone why", async () => {
  const ipc = await listen();
  const answers = [
    async () => false,
    () => Promise.reject(new Error("PRIVATE")),
  ];
  const omp = loadBridge(
    ipc.path,
    () => ({ ok: true, changed: true, state: GOAL }),
    undefined,
    {
      setModel: () => answers.shift()?.() ?? Promise.resolve(true),
      setThinkingLevel: () => {
        throw new Error("PRIVATE");
      },
    },
  );
  await omp.fire("session_start");
  await ipc.next("hello");
  const conn = await ipc.conn;
  const sessionId = "s1";
  const reason = async (clientId: string): Promise<string> => {
    const error = await ipc.next(
      "controlError",
      (f) => f.clientId === clientId,
    );
    expect(error.code).toBe("control-failed");
    return `${error.action}: ${error.message}`;
  };
  conn.send({ t: "setModel", sessionId, model: "p/none", clientId: "m1" });
  expect(await reason("m1")).toBe(
    'setModel: omp does not know the model "p/none" on this machine.',
  );
  conn.send({ t: "setModel", sessionId, model: "p/known", clientId: "m2" });
  expect(await reason("m2")).toBe(
    "setModel: omp has no sign-in or key for Known.",
  );
  conn.send({ t: "setModel", sessionId, model: "p/known", clientId: "m3" });
  expect(await reason("m3")).toBe("setModel: omp could not switch the model.");
  conn.send({
    t: "setThinkingLevel",
    sessionId,
    level: "ultra",
    clientId: "e1",
  });
  expect(await reason("e1")).toBe(
    'setThinkingLevel: omp has no effort level "ultra".',
  );
  conn.send({ t: "setThinkingLevel", sessionId, level: "low", clientId: "e2" });
  expect(await reason("e2")).toBe(
    "setThinkingLevel: omp could not switch the effort.",
  );
});
