import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Frame } from "@omp-remote/protocol";
import { IpcServer, resolveIpcToken } from "@omp-remote/protocol/ipc";
import type { IpcConn } from "@omp-remote/protocol/ipc";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Seen {
  conn: number;
  frame: Frame;
}

interface FakeJob {
  id: string;
  type: string;
  label: string;
  status: string;
  startTime: number;
}
interface FakeJobSnapshot {
  running: FakeJob[];
  recent: FakeJob[];
}

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

/** The state dir the bridge reads its IPC token from, and that token. */
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-sw-state-"));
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

function addr(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\omp-remote-sw-${Math.random().toString(36).slice(2)}`
    : join(
        tmpdir(),
        `omp-remote-sw-${Math.random().toString(36).slice(2)}.sock`,
      );
}

/** An IPC server that records every frame with the index of its connection,
 *  and in `events` the order in which connections open and close. */
async function listen() {
  const path = addr();
  server = new IpcServer({ token });
  const seen: Seen[] = [];
  const conns: IpcConn[] = [];
  const events: string[] = [];
  const closings: PromiseWithResolvers<void>[] = [];
  const waiters: Array<{
    match: (s: Seen) => boolean;
    resolve: (s: Seen) => void;
  }> = [];
  server.onConnection((conn) => {
    const index = conns.length;
    conns.push(conn);
    events.push(`open:${index}`);
    const closing = Promise.withResolvers<void>();
    closings.push(closing);
    conn.onClose(() => {
      events.push(`close:${index}`);
      closing.resolve();
    });
    conn.onFrame((frame) => {
      const s = { conn: index, frame };
      seen.push(s);
      events.push(`${frame.t}:${index}`);
      for (const w of [...waiters]) {
        if (!w.match(s)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(s);
      }
    });
  });
  await server.listen(path);
  const next = (match: (s: Seen) => boolean): Promise<Seen> => {
    const already = seen.find(match);
    if (already) return Promise.resolve(already);
    const { promise, resolve } = Promise.withResolvers<Seen>();
    waiters.push({ match, resolve });
    return promise;
  };
  const closed = (index: number): Promise<void> =>
    closings[index]?.promise ?? Promise.reject(new Error(`no conn ${index}`));
  return { path, seen, conns, events, next, closed };
}

/** Load the bridge against a fake omp: records handlers, drives one mutable session. */
function loadBridge(mode: "feed" | "collab", path: string) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";

  const handlers = new Map<string, Handler[]>();
  const { promise: firstSent, resolve: resolveSent } =
    Promise.withResolvers<unknown>();
  const session: {
    id: string;
    cwd: string;
    file: string | undefined;
    parentSession?: string;
    continuationOf?: string;
  } = {
    id: "s1",
    cwd: join(tmpdir(), "project-one"),
    file: sessionFile("s1"),
  };
  const noop = () => {};
  // The async-job snapshot omp reports; tests mutate it between events.
  const jobs: { snapshot: FakeJobSnapshot | undefined } = {
    snapshot: undefined,
  };
  // The session's entries: the active branch, and the path to each other
  // leaf a test names (`getBranch(fromId)`).
  const tree: { branch: unknown[]; paths: Map<string, unknown[]> } = {
    branch: [],
    paths: new Map(),
  };
  // omp's extension bus, for the session core.
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const events = {
    on: (channel: string, handler: (data: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    emit: (channel: string, data: unknown) => {
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  };
  /** Who hears of a move that raises no extension event. */
  const locationWatchers = new Set<() => void>();
  // Contained timers the bridge scheduled, fired by hand (no wall clock).
  const timers = new Map<number, { callback: () => void; ms?: number }>();
  let nextTimer = 0;
  const { promise: shutdownCalled, resolve: resolveShutdown } =
    Promise.withResolvers<void>();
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
    sendUserMessage: (content: unknown) => resolveSent(content),
    events,
  };
  const ctx = {
    get cwd() {
      return session.cwd;
    },
    hasUI: true,
    sessionManager: {
      getSessionId: () => session.id,
      getSessionFile: () => session.file,
      getCwd: () => session.cwd,
      onLocationChanged: (watch: () => void) => {
        locationWatchers.add(watch);
        return () => locationWatchers.delete(watch);
      },
      getHeader: () => ({
        parentSession: session.parentSession,
        continuationOf: session.continuationOf,
      }),
      getBranch: (fromId?: string) =>
        fromId === undefined ? tree.branch : (tree.paths.get(fromId) ?? []),
    },
    models: {
      current: () => ({ id: "m", provider: "p", name: "M" }),
      list: () => [],
      resolve: () => undefined,
    },
    isIdle: () => true,
    abort: noop,
    compact: async () => {},
    shutdown: () => resolveShutdown(),
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => jobs.snapshot,
    setInterval: (callback: () => void, ms?: number) => {
      const id = ++nextTimer;
      timers.set(id, { callback, ms });
      return id;
    },
    setTimeout: () => ++nextTimer,
    clearTimer: (id: number) => {
      timers.delete(id);
    },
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
  /** omp's session manager moved the session, with no extension event. */
  const relocated = (): void => {
    for (const watch of [...locationWatchers]) watch();
  };
  return {
    session,
    firstSent,
    fire,
    jobs,
    tree,
    timers,
    shutdownCalled,
    relocated,
  };
}

const helloFor =
  (id: string) =>
  (s: Seen): boolean =>
    s.frame.t === "hello" && s.frame.session.id === id;

/** Where omp keeps a session: `<sessions dir>/<timestamp>_<id>.jsonl`. */
const sessionFile = (id: string): string =>
  join(tmpdir(), "sessions", `2026-12-04T10-00-00-000Z_${id}.jsonl`);

test("a session switch re-keys the feed: bye on the old id, hello with fresh meta, controls reach omp", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  const first = await ipc.next(helloFor("s1"));

  omp.session.id = "s2";
  omp.session.cwd = join(tmpdir(), "project-two");
  await omp.fire("session_switch", {
    type: "session_switch",
    reason: "new",
  });

  const bye = await ipc.next(
    (s) => s.frame.t === "bye" && s.frame.sessionId === "s1",
  );
  expect(bye.conn).toBe(first.conn);
  const second = await ipc.next(helloFor("s2"));
  expect(second.conn).not.toBe(first.conn);
  if (second.frame.t !== "hello") throw new Error("expected hello");
  expect(second.frame.session.project).toBe("project-two");

  // Feed frames after the switch carry the new id.
  const state = await ipc.next(
    (s) => s.conn === second.conn && s.frame.t === "state",
  );
  if (state.frame.t !== "state") throw new Error("expected state");
  expect(state.frame.sessionId).toBe("s2");

  // A phone prompt on the new id reaches omp.
  ipc.conns[second.conn]?.send({
    t: "prompt",
    sessionId: "s2",
    text: "after switch",
    mode: "steer",
  });
  expect(await omp.firstSent).toBe("after switch");
});

test("a desk rewind in place drops the rows past the cut on the phone, also after a reconnect", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  const message = (id: string, role: string, text: string, ts: number) => ({
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(ts).toISOString(),
    message: { role, content: [{ type: "text", text }], timestamp: ts },
  });
  const ask = message("e1", "user", "fix it", 1_000);
  const reply = message("e2", "assistant", "Fixed.", 2_000);
  const again = message("e3", "user", "and the docs", 3_000);
  const docs = message("e4", "assistant", "Done.", 4_000);
  omp.tree.branch = [ask, reply, again, docs];
  await omp.fire("session_start");
  const first = await ipc.next(helloFor("s1"));

  // Esc Esc on "and the docs": same session, same file, the leaf back at e2.
  omp.tree.paths.set("e4", [ask, reply, again, docs]);
  omp.tree.branch = [ask, reply];
  await omp.fire("session_tree", {
    type: "session_tree",
    newLeafId: "e2",
    oldLeafId: "e4",
  });
  const rewound = await ipc.next(
    (s) => s.conn === first.conn && s.frame.t === "transcriptRewound",
  );
  expect(rewound.frame).toEqual({
    t: "transcriptRewound",
    sessionId: "s1",
    dropped: ["m:user-3000", "m:assistant-4000"],
  });
  // No new session: the feed stays on its connection.
  expect(ipc.seen.filter((s) => s.frame.t === "hello")).toHaveLength(1);

  // A restarted host-agent forgot it: the reconnect names it again, after
  // the backfill of the branch omp shows now.
  ipc.conns[first.conn]?.close();
  const again2 = await ipc.next(
    (s) => s.conn !== first.conn && s.frame.t === "transcriptRewound",
  );
  expect(again2.frame).toEqual(rewound.frame);
  const backfill = ipc.seen.filter(
    (s) => s.conn === again2.conn && s.frame.t === "msg",
  );
  expect(
    backfill.map((s) => (s.frame.t === "msg" ? s.frame.msgId : "")),
  ).toEqual(["user-1000", "assistant-2000"]);
});

test("a switch that keeps the session id does not reconnect", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  // `/reload` re-emits session_switch for the same session file.
  await omp.fire("session_switch", {
    type: "session_switch",
    reason: "resume",
  });
  omp.session.id = "s3";
  await omp.fire("session_switch", {
    type: "session_switch",
    reason: "resume",
  });

  const third = await ipc.next(helloFor("s3"));
  const hellos = ipc.seen.filter((s) => s.frame.t === "hello");
  expect(hellos.map((s) => s.conn)).toEqual([0, third.conn]);
  expect(third.conn).toBe(1);
});

test("agent_start re-keys when the session changed without a switch event", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  // omp emitted session_switch for a target it then rolled back; the bridge
  // announced the target, the process runs another id.
  omp.session.id = "s4";
  await omp.fire("agent_start");

  await ipc.next((s) => s.frame.t === "bye" && s.frame.sessionId === "s1");
  const hello = await ipc.next(helloFor("s4"));
  expect(hello.conn).toBe(1);
  if (hello.frame.t !== "hello") throw new Error("expected hello");
  expect(hello.frame.session.movedFrom).toBeUndefined();
});

// omp 18.4.9+: a resumed session another live omp holds moves to a sibling
// file under a new id at its first write, which is the prompt the turn takes
// in after `agent_start`. The assistant's `message_start` is the first event
// that sees the new id (observed on 18.6.3).
test.each(["feed", "collab"] as const)(
  "a %s bridge follows a session omp moved off a file another omp holds",
  async (mode) => {
    const ipc = await listen();
    const omp = loadBridge(mode, ipc.path);

    await omp.fire("session_start");
    const first = await ipc.next(helloFor("s1"));
    await omp.fire("agent_start");
    await omp.fire("message_start", { message: { role: "user" } });
    omp.session.id = "s1-moved";
    omp.session.parentSession = "s1";
    await omp.fire("message_start", { message: { role: "assistant" } });

    const moved = await ipc.next(helloFor("s1-moved"));
    expect(moved.conn).not.toBe(first.conn);
    if (moved.frame.t !== "hello") throw new Error("expected hello");
    expect(moved.frame.session.movedFrom).toBe("s1");
    // The feed says goodbye on the old id; prompt-control leaves that to Collab.
    if (mode === "feed") {
      const bye = await ipc.next(
        (s) => s.frame.t === "bye" && s.frame.sessionId === "s1",
      );
      expect(bye.conn).toBe(first.conn);
    }
  },
);

test("a move caught only at turn_end still re-keys the feed", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  omp.session.id = "s1-moved";
  omp.session.parentSession = "s1";
  await omp.fire("turn_end");

  const moved = await ipc.next(helloFor("s1-moved"));
  if (moved.frame.t !== "hello") throw new Error("expected hello");
  expect(moved.frame.session.movedFrom).toBe("s1");
  const state = await ipc.next(
    (s) => s.conn === moved.conn && s.frame.t === "state",
  );
  if (state.frame.t !== "state") throw new Error("expected state");
  expect(state.frame.sessionId).toBe("s1-moved");
});

// omp 18.13.2+ names the session a move continues in `continuationOf`, which
// outranks `parentSession`: here the parent is some other session.
test("a move recorded in continuationOf is followed whatever the parent", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  omp.session.id = "s1-moved";
  omp.session.parentSession = "s0";
  omp.session.continuationOf = "s1";
  await omp.fire("turn_end");

  const moved = await ipc.next(helloFor("s1-moved"));
  if (moved.frame.t !== "hello") throw new Error("expected hello");
  expect(moved.frame.session.movedFrom).toBe("s1");
});

// omp 19.2+ (`#branchIntoNewSession`): a desk rewind (Esc Esc, `/branch`,
// `/rewind`, a turn's Edit and Retry), a fork at an entry and a promoted
// `/btw` answer move the session to a new file under a new id whose header
// names the old session's file, and emit `session_branch`.
test.each([
  ["feed", "branch"],
  ["collab", "branch"],
  ["feed", "fork"],
  ["collab", "btw"],
] as const)(
  "a %s bridge follows a session_branch (%s) at once, naming the session it left",
  async (mode, reason) => {
    const ipc = await listen();
    const omp = loadBridge(mode, ipc.path);

    await omp.fire("session_start");
    const first = await ipc.next(helloFor("s1"));
    const previousSessionFile = omp.session.file;
    omp.session.id = "s1-branch";
    omp.session.file = sessionFile("s1-branch");
    omp.session.parentSession = previousSessionFile;
    await omp.fire("session_branch", {
      type: "session_branch",
      reason,
      previousSessionFile,
    });

    const moved = await ipc.next(helloFor("s1-branch"));
    expect(moved.conn).not.toBe(first.conn);
    if (moved.frame.t !== "hello") throw new Error("expected hello");
    expect(moved.frame.session.movedFrom).toBe("s1");
    // The old session's bridge leaves only once the new one has connected:
    // the host-agent lists both for a moment, never neither.
    await ipc.closed(first.conn);
    const opened = ipc.events.indexOf(`open:${moved.conn}`);
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(opened).toBeLessThan(ipc.events.indexOf(`close:${first.conn}`));
    if (mode === "feed") {
      const bye = await ipc.next(
        (s) => s.frame.t === "bye" && s.frame.sessionId === "s1",
      );
      expect(bye.conn).toBe(first.conn);
      expect(opened).toBeLessThan(ipc.events.indexOf(`bye:${first.conn}`));
    }
  },
);

// A branch whose event went unseen still links at the next check: its header
// names the old session by file path, not by id.
test("a late check links a branch whose header names the old session's file", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);

  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  omp.session.parentSession = omp.session.file;
  omp.session.id = "s1-branch";
  omp.session.file = sessionFile("s1-branch");
  await omp.fire("turn_end");

  const moved = await ipc.next(helloFor("s1-branch"));
  if (moved.frame.t !== "hello") throw new Error("expected hello");
  expect(moved.frame.session.movedFrom).toBe("s1");

  // A parent file other than the session the bridge left links nothing.
  omp.session.parentSession = sessionFile("s0");
  omp.session.id = "s2";
  omp.session.file = sessionFile("s2");
  await omp.fire("turn_end");
  const other = await ipc.next(helloFor("s2"));
  if (other.frame.t !== "hello") throw new Error("expected hello");
  expect(other.frame.session.movedFrom).toBeUndefined();
});

test("collab prompt-control follows a session switch", async () => {
  const ipc = await listen();
  const omp = loadBridge("collab", ipc.path);

  await omp.fire("session_start");
  const first = await ipc.next(helloFor("s1"));
  if (first.frame.t !== "hello") throw new Error("expected hello");
  expect(first.frame.role).toBe("prompt-control");

  omp.session.id = "s5";
  await omp.fire("session_switch", { type: "session_switch", reason: "fork" });

  const second = await ipc.next(helloFor("s5"));
  expect(second.conn).not.toBe(first.conn);
  if (second.frame.t !== "hello") throw new Error("expected hello");
  expect(second.frame.role).toBe("prompt-control");
});

test.each(["feed", "collab"] as const)(
  "a %s bridge declares closeSession and ends the omp session on it",
  async (mode) => {
    const ipc = await listen();
    const omp = loadBridge(mode, ipc.path);

    await omp.fire("session_start");
    const hello = await ipc.next(helloFor("s1"));
    if (hello.frame.t !== "hello") throw new Error("expected hello");
    expect(hello.frame.capabilities).toContain("closeSession");

    ipc.conns[hello.conn]?.send({ t: "closeSession", sessionId: "s1" });
    await omp.shutdownCalled;
  },
);

const bgJob: FakeJob = {
  id: "bg_5",
  type: "bash",
  label: "sleep 60",
  status: "running",
  startTime: 1_000,
};

test("collab publishes the async-job snapshot and polls only while jobs run", async () => {
  const ipc = await listen();
  const omp = loadBridge("collab", ipc.path);
  omp.jobs.snapshot = { running: [bgJob], recent: [] };

  await omp.fire("session_start");
  const first = await ipc.next((s) => s.frame.t === "jobs");
  expect(first.frame).toEqual({
    t: "jobs",
    sessionId: "s1",
    running: [
      {
        id: "bg_5",
        type: "bash",
        label: "sleep 60",
        status: "running",
        startMs: 1_000,
      },
    ],
    recent: 0,
    ended: [],
  });
  // The other timer, as long as the session, reads what the desk selected.
  const jobPolls = () =>
    [...omp.timers.values()].filter((t) => t.ms === 2000).length;
  expect(jobPolls()).toBe(1);

  // A turn boundary while the job runs re-publishes without a second poll.
  await omp.fire("agent_start");
  expect(jobPolls()).toBe(1);

  // The job finishes between turns: the next poll publishes the empty
  // snapshot (so the phone clears it) and stops polling.
  omp.jobs.snapshot = {
    running: [],
    recent: [{ ...bgJob, status: "completed" }],
  };
  for (const timer of [...omp.timers.values()]) timer.callback();
  const settled = await ipc.next(
    (s) => s.frame.t === "jobs" && s.frame.running.length === 0,
  );
  expect(settled.frame).toMatchObject({
    running: [],
    recent: 1,
    ended: [{ id: "bg_5", status: "completed" }],
  });
  expect(jobPolls()).toBe(0);

  // Collab owns the transcript: the prompt-control bridge never feeds it.
  expect(
    ipc.seen.filter(
      (s) =>
        s.frame.t === "state" || s.frame.t === "msg" || s.frame.t === "tool",
    ),
  ).toEqual([]);
});

test("collab stops its timers on session shutdown", async () => {
  const ipc = await listen();
  const omp = loadBridge("collab", ipc.path);
  omp.jobs.snapshot = { running: [bgJob], recent: [] };

  await omp.fire("session_start");
  await ipc.next((s) => s.frame.t === "jobs");
  expect(omp.timers.size).toBeGreaterThan(0);

  await omp.fire("session_shutdown");
  expect(omp.timers.size).toBe(0);
});

/** A `message_update` as omp sends it: a snapshot of the streaming assistant
 *  message, which carries no id; every snapshot of one message shares its
 *  `timestamp`. */
const assistantUpdate = (timestamp: number, ...content: unknown[]) => ({
  type: "message_update",
  message: { role: "assistant", content, timestamp },
});
const text = (value: string) => ({ type: "text", text: value });

test("the feed sends an assistant message only when its text changes, one id per message", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  const thinking = { type: "thinking", thinking: "Weighing it" };
  const call = { type: "toolCall", id: "c1", name: "read", arguments: {} };
  // Thinking deltas carry no text, and a tool call streaming after the text
  // leaves it unchanged: neither is worth a frame.
  await omp.fire("message_update", assistantUpdate(1_000, thinking));
  await omp.fire("message_update", assistantUpdate(1_000, thinking));
  await omp.fire(
    "message_update",
    assistantUpdate(1_000, thinking, text("Reading")),
  );
  await omp.fire(
    "message_update",
    assistantUpdate(1_000, thinking, text("Reading"), call),
  );
  await omp.fire(
    "message_update",
    assistantUpdate(1_000, thinking, text("Reading it")),
  );
  // The next message is a new transcript row, never a rewrite of the last.
  await omp.fire("message_update", assistantUpdate(2_000, text("Done")));
  await ipc.next((s) => s.frame.t === "msg" && s.frame.text === "Done");

  const sent = ipc.seen.flatMap((s) => (s.frame.t === "msg" ? [s.frame] : []));
  expect(sent.map((m) => [m.role, m.text])).toEqual([
    ["assistant", "Reading"],
    ["assistant", "Reading it"],
    ["assistant", "Done"],
  ]);
  const ids = sent.map((m) => m.msgId);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[1]);
});

test("the feed echoes a prompt as the user's message once omp takes it in", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  const hello = await ipc.next(helloFor("s1"));

  ipc.conns[hello.conn]?.send({
    t: "prompt",
    sessionId: "s1",
    text: "say mango",
    mode: "steer",
  });
  expect(await omp.firstSent).toBe("say mango");
  // omp streams no update for a user message: it starts and ends it when the
  // prompt enters the conversation (a steer at the next step boundary).
  const prompt = {
    role: "user",
    content: [text("say mango")],
    timestamp: 3_000,
  };
  await omp.fire("message_start", { type: "message_start", message: prompt });
  await omp.fire("message_end", { type: "message_end", message: prompt });
  // A photo sent without words settles its row too.
  const photo = {
    role: "user",
    content: [text(""), { type: "image", data: "aGk=", mimeType: "image/png" }],
    timestamp: 4_000,
  };
  await omp.fire("message_start", { type: "message_start", message: photo });
  await omp.fire("message_end", { type: "message_end", message: photo });
  await omp.fire("message_update", assistantUpdate(5_000, text("mango")));
  await ipc.next((s) => s.frame.t === "msg" && s.frame.text === "mango");

  // The phone confirms its send against these rows.
  const sent = ipc.seen.flatMap((s) => (s.frame.t === "msg" ? [s.frame] : []));
  expect(sent.map((m) => [m.phase, m.role, m.text])).toEqual([
    ["end", "user", "say mango"],
    ["end", "user", ""],
    ["start", "assistant", "mango"],
  ]);
  expect(new Set(sent.map((m) => m.msgId)).size).toBe(3);
});

test("the feed shows a /btw request passed to the session as the user's message, labelled as one", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  // omp 19.8.2+ sends a side answer's request as a custom message.
  await omp.fire("message_end", {
    type: "message_end",
    message: {
      role: "custom",
      customType: "btw-inject",
      content: "Use the v2 endpoint.",
      display: true,
      attribution: "user",
      timestamp: 5_000,
    },
  });
  // Any other custom message stays out of the feed.
  await omp.fire("message_end", {
    type: "message_end",
    message: {
      role: "custom",
      customType: "session-stop-continuation",
      content: "go on",
      display: true,
      timestamp: 6_000,
    },
  });
  await omp.fire("message_update", assistantUpdate(7_000, text("On it")));
  await ipc.next((s) => s.frame.t === "msg" && s.frame.text === "On it");

  const sent = ipc.seen.flatMap((s) => (s.frame.t === "msg" ? [s.frame] : []));
  expect(sent).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "user-5000",
      role: "user",
      text: "Use the v2 endpoint.",
      kind: "btw-inject",
    },
    {
      t: "msg",
      sessionId: "s1",
      phase: "start",
      msgId: "assistant-7000",
      role: "assistant",
      text: "On it",
    },
  ]);
});

test("the feed finishes each reply's row, and a second reply in the same millisecond gets its own row", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  const reply = (textValue: string) => ({
    role: "assistant",
    content: [text(textValue)],
    timestamp: 7_000,
  });
  // A tool-call-only reply streams no text: it has no row to finish.
  await omp.fire("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [], timestamp: 6_000 },
  });
  await omp.fire("message_update", assistantUpdate(7_000, text("First")));
  await omp.fire("message_end", {
    type: "message_end",
    message: reply("First answer"),
  });
  // A distinct reply that happens to share the millisecond must not
  // overwrite the first one's row.
  await omp.fire("message_update", assistantUpdate(7_000, text("Second")));
  await omp.fire("message_end", {
    type: "message_end",
    message: reply("Second answer"),
  });
  await ipc.next(
    (s) => s.frame.t === "msg" && s.frame.text === "Second answer",
  );

  const sent = ipc.seen.flatMap((s) => (s.frame.t === "msg" ? [s.frame] : []));
  expect(sent.map((m) => [m.phase, m.msgId, m.text])).toEqual([
    ["start", "assistant-7000", "First"],
    ["end", "assistant-7000", "First answer"],
    ["start", "assistant-7000-2", "Second"],
    ["end", "assistant-7000-2", "Second answer"],
  ]);
});

// #19 (from #20 by @Errnolink): omp fires one more update after a reply ends,
// repeating its text; it must not open a second row.
test("omp's trailing update after a reply ends opens no second row", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  await omp.fire("message_update", assistantUpdate(7_000, text("Standing by")));
  await omp.fire("message_end", {
    type: "message_end",
    message: {
      role: "assistant",
      content: [text("Standing by for your next task")],
      timestamp: 7_000,
    },
  });
  await omp.fire(
    "message_update",
    assistantUpdate(7_000, text("Standing by for your next task")),
  );
  // The next turn gives the feed a real frame to settle on.
  await omp.fire("message_update", assistantUpdate(9_000, text("Next")));
  await ipc.next((s) => s.frame.t === "msg" && s.frame.text === "Next");

  const sent = ipc.seen.flatMap((s) => (s.frame.t === "msg" ? [s.frame] : []));
  expect(sent.map((m) => [m.phase, m.msgId, m.text])).toEqual([
    ["start", "assistant-7000", "Standing by"],
    ["end", "assistant-7000", "Standing by for your next task"],
    ["start", "assistant-9000", "Next"],
  ]);
});

test("the feed's tool cards carry a title and a body, and each end keeps them with the head of the output", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  await omp.fire("tool_execution_start", {
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "git status --short" },
    intent: "Check the tree",
  });
  await omp.fire("tool_execution_end", {
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: { content: [text(" M a.ts")] },
    isError: false,
  });
  // An `xd://` device call is the device's card from start to end, though
  // its end carries no args; a failed call ends as an error.
  await omp.fire("tool_execution_start", {
    type: "tool_execution_start",
    toolCallId: "c2",
    toolName: "write",
    args: { path: "xd://lsp", content: JSON.stringify({ query: "findRefs" }) },
  });
  await omp.fire("tool_execution_end", {
    type: "tool_execution_end",
    toolCallId: "c2",
    toolName: "write",
    result: { content: [text("no server")] },
    isError: true,
  });
  await ipc.next(
    (s) =>
      s.frame.t === "tool" &&
      s.frame.callId === "c2" &&
      s.frame.phase === "end",
  );

  const card = (fields: Record<string, string>) => ({
    t: "tool" as const,
    sessionId: "s1",
    phase: "start" as "start" | "update" | "end",
    callId: "",
    name: "",
    status: "",
    preview: "",
    ...fields,
  });
  expect(
    ipc.seen.flatMap((s) => (s.frame.t === "tool" ? [s.frame] : [])),
  ).toEqual([
    card({
      phase: "start",
      callId: "c1",
      name: "bash",
      status: "running",
      title: "Check the tree",
      preview: "git status --short",
    }),
    card({
      phase: "end",
      callId: "c1",
      name: "bash",
      status: "done",
      title: "Check the tree",
      preview: "git status --short\n\n M a.ts",
    }),
    card({
      phase: "start",
      callId: "c2",
      name: "lsp",
      status: "running",
      title: "findRefs",
      preview: "findRefs",
    }),
    card({
      phase: "end",
      callId: "c2",
      name: "lsp",
      status: "error",
      title: "findRefs",
      preview: "findRefs\n\nno server",
    }),
  ]);
});

test("photos reach the phone under what they belong to: the prompt's row, after it, and the tool's card", async () => {
  const ipc = await listen();
  const omp = loadBridge("feed", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));

  const photo = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]).toString("base64");
  const prompt = {
    role: "user",
    content: [
      text("what is this?"),
      { type: "image", data: photo, mimeType: "image/jpeg" },
    ],
    timestamp: 4_000,
  };
  await omp.fire("message_start", { type: "message_start", message: prompt });
  await omp.fire("message_end", { type: "message_end", message: prompt });
  const shot = Buffer.from([0x52, 0x49, 0x46, 0x46, 9]).toString("base64");
  await omp.fire("tool_execution_start", {
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "read",
    args: { path: "shots/screen.png:img" },
  });
  await omp.fire("tool_execution_end", {
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "read",
    result: {
      content: [
        text("Read image file [image/webp]"),
        { type: "image", data: shot, mimeType: "image/webp" },
      ],
    },
    isError: false,
  });
  await ipc.next(
    (s) => s.frame.t === "mediaChunk" && s.frame.mediaId === "c1:0",
  );

  const shown = ipc.seen.flatMap((s) =>
    s.frame.t === "msg" ||
    s.frame.t === "mediaInit" ||
    s.frame.t === "mediaChunk"
      ? [s.frame]
      : [],
  );
  expect(shown).toEqual([
    {
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "user-4000",
      role: "user",
      text: "what is this?",
    },
    {
      t: "mediaInit",
      sessionId: "s1",
      mediaId: "user-4000:0",
      anchor: { kind: "message", msgId: "user-4000" },
      mimeType: "image/jpeg",
      size: 6,
      totalChunks: 1,
    },
    {
      t: "mediaChunk",
      sessionId: "s1",
      mediaId: "user-4000:0",
      index: 0,
      data: photo,
    },
    {
      t: "mediaInit",
      sessionId: "s1",
      mediaId: "c1:0",
      anchor: { kind: "tool", callId: "c1" },
      name: "screen.png",
      mimeType: "image/webp",
      size: 5,
      totalChunks: 1,
    },
    { t: "mediaChunk", sessionId: "s1", mediaId: "c1:0", index: 0, data: shot },
  ]);
});

test.each(["feed", "collab"] as const)(
  "a /move between turns announces the session in its new folder at once, also after a reconnect (%s)",
  async (mode) => {
    const ipc = await listen();
    const omp = loadBridge(mode, ipc.path);
    await omp.fire("session_start");
    const first = await ipc.next(helloFor("s1"));

    const cwd = join(tmpdir(), "project-two");
    omp.session.cwd = cwd;
    omp.session.file = join(tmpdir(), "elsewhere", "s1.jsonl");
    omp.relocated();
    const inNewFolder = (s: Seen): boolean =>
      s.frame.t === "hello" && s.frame.session.cwd === cwd;
    const moved = await ipc.next(inNewFolder);
    expect(moved.conn).toBe(first.conn);
    expect(moved.frame).toMatchObject({
      session: { id: "s1", project: "project-two" },
    });

    ipc.conns[first.conn]?.close();
    const again = await ipc.next(
      (s) => s.conn !== first.conn && inNewFolder(s),
    );
    expect(again.frame).toMatchObject({ session: { id: "s1" } });
  },
);

test("a session omp moved off a file another omp holds is followed at once, without waiting for a message", async () => {
  const ipc = await listen();
  const omp = loadBridge("collab", ipc.path);
  await omp.fire("session_start");
  await ipc.next(helloFor("s1"));
  omp.session.id = "s2";
  omp.session.file = sessionFile("s2");
  omp.session.continuationOf = "s1";
  omp.relocated();
  const second = await ipc.next(helloFor("s2"));
  expect(second.frame).toMatchObject({ session: { movedFrom: "s1" } });
});
