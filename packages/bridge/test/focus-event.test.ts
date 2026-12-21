import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Frame } from "@omp-remote/protocol";
import { IpcServer, resolveIpcToken } from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type InputListener = (data: string) => unknown;
type DataListener = (chunk: Buffer | string) => void;

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-fe-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

// The session core asks the terminal for focus reports only on a TTY; the
// test pretends to be one and keeps the escape codes out of the runner's output.
const realWrite = process.stdout.write;
const hadTTY = process.stdout.isTTY;
// The core (0.1.5) reads the reports from omp's terminal driver, else from
// `process.stdin`'s `data` events, as omp reads a terminal it already reads.
// The test stands in for that terminal: a flowing TTY whose chunks reach the
// `data` listeners it records.
const STDIN_KEYS = ["isTTY", "readableFlowing", "on", "off"] as const;
const savedStdin = STDIN_KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(process.stdin, key)] as const,
);
const stdinListeners = new Set<DataListener>();
function captureStdin(): void {
  const define = (key: (typeof STDIN_KEYS)[number], value: unknown) =>
    Object.defineProperty(process.stdin, key, {
      value,
      configurable: true,
      writable: true,
    });
  define("isTTY", true);
  define("readableFlowing", true);
  define("on", (event: string, listener: DataListener) => {
    if (event === "data") stdinListeners.add(listener);
    return process.stdin;
  });
  define("off", (event: string, listener: DataListener) => {
    if (event === "data") stdinListeners.delete(listener);
    return process.stdin;
  });
}
function restoreStdin(): void {
  stdinListeners.clear();
  for (const [key, descriptor] of savedStdin) {
    if (descriptor) Object.defineProperty(process.stdin, key, descriptor);
    else Reflect.deleteProperty(process.stdin, key);
  }
}
beforeEach(() => {
  process.stdout.isTTY = true;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  captureStdin();
});

let server: IpcServer | undefined;
let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
  await server?.close();
  server = undefined;
  process.stdout.write = realWrite;
  process.stdout.isTTY = hadTTY;
  restoreStdin();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** An IPC server. `next` resolves the first frame, in arrival order, that
 *  `match` takes and no earlier `next` took. */
async function listen() {
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-fe-${Math.random().toString(36).slice(2)}`
      : join(
          tmpdir(),
          `omp-remote-fe-${Math.random().toString(36).slice(2)}.sock`,
        );
  server = new IpcServer({ token });
  const unread: Frame[] = [];
  const waiters: Array<{
    match: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
  }> = [];
  server.onConnection((conn) => {
    conn.onFrame((frame) => {
      const waiter = waiters.find((w) => w.match(frame));
      if (!waiter) {
        unread.push(frame);
        return;
      }
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(frame);
    });
  });
  await server.listen(path);
  const next = (match: (f: Frame) => boolean): Promise<Frame> => {
    const index = unread.findIndex(match);
    if (index >= 0) return Promise.resolve(unread.splice(index, 1)[0] as Frame);
    const { promise, resolve } = Promise.withResolvers<Frame>();
    waiters.push({ match, resolve });
    return promise;
  };
  return {
    path,
    hello: (id: string) => next((f) => f.t === "hello" && f.session.id === id),
    focus: () => next((f) => f.t === "focus"),
  };
}

/** omp's extension bus (`pi.events`), the part the session core uses. */
interface Bus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

/** A bus like omp's: `emit` calls each listener at once, in the order they
 *  subscribed. It records every `terminal-focus` payload. */
function fakeBus(): { bus: Bus; focusEvents: unknown[] } {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const focusEvents: unknown[] = [];
  return {
    focusEvents,
    bus: {
      on: (channel, handler) => {
        const set = listeners.get(channel) ?? new Set();
        listeners.set(channel, set);
        set.add(handler);
        return () => {
          set.delete(handler);
        };
      },
      emit: (channel, data) => {
        if (channel === "terminal-focus") focusEvents.push(data);
        for (const handler of listeners.get(channel) ?? []) handler(data);
      },
    },
  };
}

/** Load the bridge against a fake omp whose extension bus is `events`. */
function loadBridge(path: string, events: Bus | undefined) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = "";
  const handlers = new Map<string, Handler[]>();
  const session = { id: "s1" };
  const noop = () => {};
  let listener: InputListener | undefined;
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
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
    sendUserMessage: noop,
    events,
  };
  const ctx = {
    cwd: join(tmpdir(), "project-one"),
    hasUI: true,
    ui: {
      onTerminalInput: (fn: InputListener) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
    },
    sessionManager: {
      getSessionId: () => session.id,
      getSessionFile: () => undefined,
      getHeader: () => ({}),
    },
    models: {
      current: () => ({ id: "m", provider: "p", name: "M" }),
      list: () => [],
      resolve: () => undefined,
    },
    isIdle: () => true,
    abort: noop,
    compact: async () => {},
    shutdown: noop,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => undefined,
    setInterval: () => 0,
    clearTimer: noop,
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  // Like omp, every handler gets the same event object, in the order the
  // handlers were registered.
  const fire = async (name: string, event: unknown = {}): Promise<void> => {
    // Test fake: the bridge reads only the fields `ctx` defines above.
    const c = ctx as unknown as ExtensionContext;
    await Promise.all((handlers.get(name) ?? []).map((h) => h(event, c)));
  };
  shutdown = () => fire("session_shutdown");
  /** One raw chunk from the terminal: omp's listener takes the focus
   *  reports out of what it hands on, and the core reads them on stdin. */
  const terminalInput = (data: string): void => {
    if (!listener) throw new Error("nothing listens to the terminal input");
    listener(data);
    for (const read of [...stdinListeners]) read(Buffer.from(data, "latin1"));
  };
  return { session, fire, terminalInput };
}

test("the core's focus reaches the host-agent for the attached session, once on the bus", async () => {
  const ipc = await listen();
  const { bus, focusEvents } = fakeBus();
  const omp = loadBridge(ipc.path, bus);
  await omp.fire("session_start");
  await ipc.hello("s1");

  omp.terminalInput("\x1b[I");
  expect(await ipc.focus()).toEqual({
    t: "focus",
    sessionId: "s1",
    focused: true,
  });
  // The core publishes the report; the bridge only passes it on.
  expect(focusEvents).toMatchObject([{ sessionId: "s1", focused: true }]);

  // A switch re-attaches: the new connection names the known focus, and only
  // under the new id.
  omp.session.id = "s2";
  await omp.fire("session_switch", { type: "session_switch", reason: "new" });
  await ipc.hello("s2");
  expect(await ipc.focus()).toEqual({
    t: "focus",
    sessionId: "s2",
    focused: true,
  });

  omp.terminalInput("\x1b[O");
  expect(await ipc.focus()).toEqual({
    t: "focus",
    sessionId: "s2",
    focused: false,
  });
  expect(focusEvents).toMatchObject([
    { sessionId: "s1", focused: true },
    { sessionId: "s2", focused: true },
    { sessionId: "s2", focused: false },
  ]);
});

test("an omp without pi.events still runs the bridge", async () => {
  const ipc = await listen();
  const omp = loadBridge(ipc.path, undefined);
  await omp.fire("session_start");
  await ipc.hello("s1");
});
