import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** Shaped as omp's own (`agent-session.ts`): the bridge tells it by name. */
class PromptDroppedError extends Error {
  constructor(reason?: string) {
    super(reason ?? "Prompt dropped before provider dispatch.");
    this.name = "PromptDroppedError";
  }
}

/** The reason omp gives when the cost cap drops a prompt. */
const COST_CAP =
  "Cost cap reached: this session spent $5.02 of its $5.00 cap (--max-cost / session.maxCost), so the next model request was not sent.";
const DROPPED = "omp dropped the message before the agent got it.";
const NO_MODES = {
  plan: { status: "inactive" },
  goal: { status: "inactive" },
};

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-drop-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let server: IpcServer | undefined;
let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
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
      ? `\\\\.\\pipe\\omp-remote-drop-${Math.random().toString(36).slice(2)}`
      : join(
          tmpdir(),
          `omp-remote-drop-${Math.random().toString(36).slice(2)}.sock`,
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
  /** The `clientId` of each `controlError` so far, in order. */
  const refused = (): (string | undefined)[] =>
    seen.flatMap((f) => (f.t === "controlError" ? [f.clientId] : []));
  return { path, conn: conn.promise, next, refused };
}

/** The bridge against a fake omp session, in IPC-feed or Collab mode: omp's
 *  answer to each `pi.sendUserMessage` is whatever the test queues. */
function loadBridge(mode: "feed" | "collab", path: string) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  /** Every `pi.sendUserMessage` call. */
  const calls: { content: unknown; options: unknown }[] = [];
  /** What the next calls answer, in order. None queued answers nothing, as
   *  an omp before 18.18.2 does. */
  const answers: (() => Promise<void> | undefined)[] = [];
  let called = Promise.withResolvers<void>();
  /** The bridge's log lines (`pi.logger`), each with its level. */
  const logged: Record<string, unknown>[] = [];
  const log =
    (level: string) =>
    (_message: string, context?: Record<string, unknown>) => {
      logged.push({ level, ...context });
    };
  const session = { idle: true };
  const pi = {
    setLabel: noop,
    logger: {
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
      debug: noop,
    },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => undefined,
    getThinkingLevel: () => "medium",
    getServiceTiers: () => ({}),
    setServiceTier: noop,
    setThinkingLevel: noop,
    setModel: async () => true,
    getCommands: () => [],
    sendUserMessage: (content: unknown, options: unknown) => {
      calls.push({ content, options });
      called.resolve();
      called = Promise.withResolvers<void>();
      return answers.shift()?.();
    },
  };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    sessionManager: {
      getSessionId: () => "s1",
      getSessionFile: () => undefined,
      getHeader: () => ({}),
      getBranch: () => [],
    },
    models: {
      current: () => ({ id: "m", provider: "p", name: "M" }),
      list: () => [],
      resolve: () => undefined,
    },
    // omp enters every mode asked for.
    sessionModes: {
      getState: () => NO_MODES,
      set: async ({ action }: { action: string }) => ({
        ok: true,
        changed: action === "enter",
        state: NO_MODES,
      }),
    },
    isIdle: () => session.idle,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => undefined,
    setInterval: () => 0,
    setTimeout: () => 0,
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
  shutdown = () => fire("session_shutdown");
  /** Resolves once omp has taken `count` calls. */
  const sent = async (count: number): Promise<void> => {
    while (calls.length < count) await called.promise;
  };
  return { fire, calls, answers, logged, session, sent };
}

/** A phone's prompt to the fake session. */
function prompt(
  clientId: string,
  mode: "steer" | "followUp" | "aside" = "steer",
): Frame {
  return {
    t: "prompt",
    sessionId: "s1",
    text: `text of ${clientId}`,
    mode,
    clientId,
  };
}

/** Connect the bridge to the standing-in host-agent. */
async function connect(mode: "feed" | "collab") {
  const ipc = await listen();
  const omp = loadBridge(mode, ipc.path);
  await omp.fire("session_start");
  const conn = await ipc.conn;
  await ipc.next("hello");
  return { ipc, omp, conn };
}

test.each(["feed", "collab"] as const)(
  "a prompt omp drops before a turn begins is not delivered, with omp's reason, in %s mode; the next prompt still goes through",
  async (mode) => {
    const { ipc, omp, conn } = await connect(mode);

    omp.answers.push(() => Promise.reject(new PromptDroppedError(COST_CAP)));
    conn.send(prompt("c1"));
    expect(await ipc.next("controlError")).toEqual({
      t: "controlError",
      sessionId: "s1",
      action: "prompt",
      code: "control-failed",
      message: `${DROPPED} ${COST_CAP}`,
      clientId: "c1",
    });
    expect(omp.logged).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "prompt_dispatch_dropped",
        sessionId: "s1",
        mode: "steer",
        route: "idle-start",
      }),
    );
    // omp's reason and the prompt's text go to the phone, never to the log.
    expect(JSON.stringify(omp.logged)).not.toContain("Cost cap");
    expect(JSON.stringify(omp.logged)).not.toContain("text of c1");

    // The drop leaves the bridge as it was: the next prompt reaches omp,
    // which takes it (its answer settles), so nothing is reported for it.
    omp.answers.push(() => Promise.resolve());
    conn.send(prompt("c2"));
    await omp.sent(2);
    expect(omp.calls[1]).toEqual({ content: "text of c2", options: undefined });
    // The third prompt's refusal arrives after any report the second would
    // have made, on the same connection.
    omp.answers.push(() => Promise.reject(new PromptDroppedError()));
    conn.send(prompt("c3"));
    await ipc.next("controlError", (f) => f.clientId === "c3");
    expect(ipc.refused()).toEqual(["c1", "c3"]);
  },
);

test.each(["feed", "collab"] as const)(
  "a goal whose objective omp drops tells the phone no work started, with omp's reason, in %s mode; one omp takes tells nothing",
  async (mode) => {
    const { ipc, omp, conn } = await connect(mode);
    const goal = (clientId: string): Frame => ({
      t: "setMode",
      sessionId: "s1",
      request: { mode: "goal", action: "enter", objective: "ship it" },
      clientId,
    });
    // The turn the first goal starts is still running.
    omp.answers.push(() => Promise.withResolvers<void>().promise);
    conn.send(goal("g1"));
    await omp.sent(1);
    omp.answers.push(() => Promise.reject(new PromptDroppedError(COST_CAP)));
    conn.send(goal("g2"));
    expect(await ipc.next("controlError")).toEqual({
      t: "controlError",
      sessionId: "s1",
      action: "setMode",
      code: "control-failed",
      message: `The goal is set, but no work started on it: ${DROPPED} ${COST_CAP}`,
      clientId: "g2",
    });
    expect(omp.calls.map((call) => call.content)).toEqual([
      "ship it",
      "ship it",
    ]);
    expect(ipc.refused()).toEqual(["g2"]);
    expect(omp.logged).toContainEqual(
      expect.objectContaining({
        event: "bridge_operation_failed",
        code: "goal-start-failed",
      }),
    );
    expect(JSON.stringify(omp.logged)).not.toContain("Cost cap");
  },
);

test("an idle send that stays pending for its turn does not hold back the prompts behind it; its drop, when it comes, names its own prompt", async () => {
  const { ipc, omp, conn } = await connect("collab");

  // omp answers an idle send only when the turn it starts ends.
  const turn = Promise.withResolvers<void>();
  omp.answers.push(() => turn.promise);
  conn.send(prompt("c1"));
  await omp.sent(1);
  // The turn runs; Steer goes to it while that first answer is still pending.
  omp.session.idle = false;
  conn.send(prompt("c2"));
  await omp.sent(2);
  expect(omp.calls[1]).toEqual({
    content: "text of c2",
    options: { deliverAs: "steer" },
  });
  expect(ipc.refused()).toEqual([]);

  // No reason: omp's default text is not shown as one.
  turn.reject(new PromptDroppedError());
  expect(await ipc.next("controlError")).toMatchObject({
    action: "prompt",
    message: DROPPED,
    clientId: "c1",
  });
  expect(ipc.refused()).toEqual(["c1"]);
});

test.each([
  ["steer", "active-steer", "steer"],
  ["followUp", "active-follow-up", "followUp"],
  ["aside", "active-aside", "aside"],
] as const)(
  "a dropped %s on a running session is not delivered, under its own route",
  async (mode, route, deliverAs) => {
    const { ipc, omp, conn } = await connect("feed");

    omp.session.idle = false;
    omp.answers.push(() => Promise.reject(new PromptDroppedError()));
    conn.send(prompt("c1", mode));

    expect(await ipc.next("controlError")).toMatchObject({
      action: "prompt",
      message: DROPPED,
      clientId: "c1",
    });
    expect(omp.calls).toEqual([
      { content: "text of c1", options: { deliverAs } },
    ]);
    expect(omp.logged).toContainEqual(
      expect.objectContaining({
        event: "prompt_dispatch_dropped",
        mode,
        route,
      }),
    );
  },
);

test("any other rejection of a send is told plainly, without omp's own text, and logged as a failure", async () => {
  const { ipc, omp, conn } = await connect("collab");

  omp.answers.push(() =>
    Promise.reject(
      new Error(
        "No API key found for anthropic.\n\nUse /login, set an API key environment variable, or create C:\\Users\\me\\.omp\\agent\\agent.db",
      ),
    ),
  );
  conn.send(prompt("c1"));

  expect(await ipc.next("controlError")).toEqual({
    t: "controlError",
    sessionId: "s1",
    action: "prompt",
    code: "control-failed",
    message: "omp did not take the message.",
    clientId: "c1",
  });
  expect(omp.logged).toContainEqual(
    expect.objectContaining({
      level: "error",
      event: "bridge_operation_failed",
      code: "callback-failed",
    }),
  );
  expect(JSON.stringify(omp.logged)).not.toContain("API key");
});

test("an omp that answers nothing (before 18.18.2) takes the prompt without a report", async () => {
  const { ipc, omp, conn } = await connect("feed");

  conn.send(prompt("c1"));
  await omp.sent(1);
  omp.answers.push(() => Promise.reject(new PromptDroppedError()));
  conn.send(prompt("c2"));
  await ipc.next("controlError");

  expect(ipc.refused()).toEqual(["c2"]);
});
