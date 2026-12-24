import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientMessage,
  type Frame,
  type MsgFrame,
  type Scheduler,
  type SessionMeta,
  type UplinkFrame,
  transcriptRowKey,
} from "@omp-remote/protocol";
import { type IpcConn, connectIpc } from "@omp-remote/protocol/ipc";
import { AgentService } from "../src/service";

// How the phones get a session's transcript once the host-agent has read it:
// as one window in the host's order, never row by row.

let svc: AgentService | undefined;
const conns: IpcConn[] = [];
afterEach(async () => {
  for (const conn of conns.splice(0)) conn.close();
  await svc?.stop();
  svc = undefined;
});

const meta: SessionMeta = {
  id: "s1",
  cwd: "/x/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 3,
  startedAt: 0,
};
const msg = (msgId: string, more: Partial<MsgFrame> = {}): MsgFrame => ({
  t: "msg",
  sessionId: meta.id,
  phase: "end",
  msgId,
  role: "assistant",
  text: `row ${msgId}`,
  at: 1_000,
  ...more,
});
const state: UplinkFrame = {
  t: "state",
  sessionId: meta.id,
  model: "m",
  streaming: false,
  title: "T",
};

/** A started service, all it sends, and its timers, run by `elapse`. */
async function started() {
  const timers = new Set<() => void>();
  const scheduler: Scheduler = {
    setTimer(fn) {
      timers.add(fn);
      return () => timers.delete(fn);
    },
    setInterval: () => () => {},
  };
  const name = `omp-remote-window-${crypto.randomUUID()}`;
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${name}`
      : join(tmpdir(), `${name}.sock`);
  const service = new AgentService({ token: "tok", ipcPath: path, scheduler });
  svc = service;
  await service.start();
  const sent: ClientMessage[] = [];
  let arrived = Promise.withResolvers<void>();
  service.subscribe((m) => {
    sent.push(m);
    arrived.resolve();
  });
  return {
    service,
    sent,
    /** Resolves once something `match`es among what was sent. */
    async until(match: (m: ClientMessage) => boolean): Promise<void> {
      while (!sent.some(match)) {
        arrived = Promise.withResolvers<void>();
        await arrived.promise;
      }
    },
    /** A bridge of the session, its hello sent. */
    async bridge(role: "feed" | "prompt-control"): Promise<IpcConn> {
      const conn = await connectIpc(path, "tok");
      conns.push(conn);
      conn.send({
        t: "hello",
        session: meta,
        ...(role === "feed" ? {} : { role }),
      });
      return conn;
    },
    elapse(): void {
      const due = [...timers];
      timers.clear();
      for (const fn of due) fn();
    },
  };
}

/** The transcript part of `messages`: row keys, brackets, what is held back. */
const told = (messages: readonly ClientMessage[]): string[] =>
  messages.flatMap((m) => {
    if (m.t === "msg" || m.t === "tool") return [transcriptRowKey(m)];
    if (m.t === "transcriptWindow")
      return [m.phase === "start" ? "[" : m.settles ? "] settles" : "]"];
    if (m.t === "transcriptTrimmed") return [`${m.older} older`];
    if (m.t === "promptsQueued") return [`queued ${m.clientIds.join()}`];
    return [];
  });
const queued = (service: AgentService): string[] | undefined => {
  const end = service.replay().at(-1);
  return end?.t === "replayEnd" ? end.queued : undefined;
};
const jobs = (recent: number): UplinkFrame => ({
  t: "jobs",
  sessionId: meta.id,
  running: [],
  recent,
});
const isJobs = (recent: number) => (m: ClientMessage) =>
  m.t === "jobs" && m.recent === recent;

test("a room's snapshot reaches the phones as one window, and a row only this run showed keeps its place in the next", async () => {
  const { service, sent } = await started();
  const room = service.registerCollabSession(meta, () => {});
  room.snapshot([msg("a"), msg("b"), state]);
  expect(told(sent)).toEqual(["[", "m:a", "m:b", "]"]);
  // The state it told comes after its rows.
  expect(sent.at(-1)).toEqual(state);

  // omp writes a notice nowhere: the next snapshot lacks it.
  room.emit(msg("notice", { role: "system" }));
  room.emit(msg("c"));
  sent.length = 0;
  room.snapshot([msg("a"), msg("b"), msg("c"), msg("d")]);
  const window = ["[", "m:a", "m:b", "m:notice", "m:c", "m:d", "]"];
  expect(told(sent)).toEqual(window);
  expect(told(service.replay())).toEqual(window);
  room.close();
});

test("a row the snapshot has elsewhere takes its order from there", async () => {
  const { service } = await started();
  const room = service.registerCollabSession(meta, () => {});
  for (const id of ["b", "a", "c"]) room.emit(msg(id));
  room.snapshot([msg("a"), msg("b"), msg("c")]);
  expect(told(service.replay())).toEqual(["[", "m:a", "m:b", "m:c", "]"]);
  room.close();
});

test("a snapshot past what the host keeps leaves its newest rows, in order", async () => {
  const { service } = await started();
  const room = service.registerCollabSession(meta, () => {});
  room.snapshot(Array.from({ length: 1_100 }, (_, i) => msg(`${i}`)));
  const window = told(service.replay());
  expect(window.slice(0, 3)).toEqual(["[", "900 older", "m:1000"]);
  expect(window.slice(-2)).toEqual(["m:1099", "]"]);
  room.close();
});

test("a replay before the history is read brackets nothing and gives no prompt up; read and empty, the session gets an empty window", async () => {
  const { service, sent, bridge, until } = await started();
  const room = service.registerCollabSession(meta, () => {});
  const control = await bridge("prompt-control");
  const at = Date.now();
  control.send({
    t: "promptsHeld",
    sessionId: meta.id,
    prompts: [
      { clientId: "p1", text: "one", at, taken: true },
      { clientId: "p2", text: "two", at },
    ],
  });
  await until((m) => m.t === "promptsQueued");
  expect(told(service.replay())).toEqual([]);
  expect(queued(service)?.sort()).toEqual(["p1", "p2"]);

  sent.length = 0;
  room.snapshot([]);
  expect(told(sent)).toEqual(["[", "] settles"]);
  expect(told(service.replay())).toEqual(["[", "] settles"]);
  room.close();
});

test("a snapshot read before the session's bridge is back settles no prompt; the window that does comes behind the prompts omp holds", async () => {
  const { service, sent, bridge, until } = await started();
  const room = service.registerCollabSession(meta, () => {});
  const at = Date.now();
  room.snapshot([msg("u", { role: "user", text: "one", at })]);
  expect(told(sent)).toEqual(["[", "m:u", "]"]);

  sent.length = 0;
  const control = await bridge("prompt-control");
  control.send({
    t: "promptsHeld",
    sessionId: meta.id,
    prompts: [
      { clientId: "p1", text: "one", at, taken: true },
      { clientId: "p2", text: "two", at },
    ],
  });
  await until((m) => m.t === "transcriptWindow" && m.phase === "end");
  expect(told(sent)).toEqual(["m:u", "queued p2", "[", "m:u", "] settles"]);
  expect(sent.findLast((m) => m.t === "msg")).toMatchObject({ clientId: "p1" });
  room.close();
});

test("a bridge that holds no prompt settles the window with the first thing it sends", async () => {
  const { service, sent, bridge, until } = await started();
  const room = service.registerCollabSession(meta, () => {});
  room.snapshot([msg("a")]);
  sent.length = 0;
  const control = await bridge("prompt-control");
  control.send(jobs(0));
  await until(isJobs(0));
  expect(told(sent)).toEqual(["[", "m:a", "] settles"]);
  room.close();
});

test("a session whose room or bridge never comes still gets its window, once the wait is over", async () => {
  const { service, sent, bridge, until, elapse } = await started();
  const control = await bridge("prompt-control");
  await until((m) => m.t === "sessions");
  control.send({
    t: "promptsHeld",
    sessionId: meta.id,
    prompts: [{ clientId: "p1", text: "one", at: Date.now(), taken: true }],
  });
  control.send(jobs(0));
  await until(isJobs(0));
  expect(told(sent)).toEqual([]);
  elapse();
  expect(told(sent)).toEqual(["queued p1", "[", "] settles"]);
  expect(told(service.replay())).toEqual(["[", "] settles"]);
  expect(queued(service)).toEqual(["p1"]);

  // Its room is found after all.
  sent.length = 0;
  const room = service.registerCollabSession(meta, () => {});
  room.snapshot([msg("a")]);
  expect(told(sent)).toEqual(["[", "m:a", "] settles"]);
  room.close();
});

test("a feed bridge's backfill reaches the phones as one window", async () => {
  const { service, sent, bridge, until } = await started();
  const feed = await bridge("feed");
  feed.send({ ...msg("a"), backfill: "more" });
  feed.send({ ...msg("b"), backfill: "more" });
  feed.send({ ...msg("c"), backfill: "last" });
  feed.send(state);
  await until((m) => m.t === "state");
  expect(told(sent)).toEqual(["[", "m:a", "m:b", "m:c", "] settles"]);
  expect(sent.some((m) => m.t === "msg" && m.backfill !== undefined)).toBe(
    false,
  );
  feed.send(msg("d"));
  await until((m) => m.t === "msg" && m.msgId === "d");
  expect(told(service.replay()).at(-2)).toBe("m:d");
});

test("a backfill whose last row was too long for the link ends with the bridge's next frame", async () => {
  const { sent, bridge, until } = await started();
  const feed = await bridge("feed");
  feed.send({ ...msg("a"), backfill: "more" });
  feed.send(msg("b"));
  await until((m) => m.t === "msg" && m.msgId === "b");
  expect(told(sent)).toEqual(["[", "m:a", "] settles", "m:b"]);
});

test("a backfill cut off by a lost link changes nothing, and the next one's rows stay whole", async () => {
  const { service, sent, bridge, until } = await started();
  const first = await bridge("feed");
  first.send({ ...msg("a"), backfill: "more" });
  first.send({ ...msg("b"), backfill: "last" });
  first.send(jobs(1));
  await until(isJobs(1));

  sent.length = 0;
  const cut = await bridge("feed");
  cut.send({ ...msg("x"), backfill: "more" });
  const next = await bridge("feed");
  next.send({ ...msg("b"), backfill: "more" });
  next.send({ ...msg("c"), backfill: "last" });
  next.send(jobs(2));
  await until(isJobs(2));
  cut.close();
  // It reaches back to a row held before: those above it stay.
  const window = ["[", "m:a", "m:b", "m:c", "] settles"];
  expect(told(sent)).toEqual(window);
  expect(told(service.replay())).toEqual(window);
});

test("a backfill that starts past the rows held before drops them: what lies between is not known", async () => {
  const { service, bridge, until } = await started();
  const first = await bridge("feed");
  first.send({ ...msg("a"), backfill: "last" });
  first.send(jobs(1));
  await until(isJobs(1));
  const next = await bridge("feed");
  next.send({ ...msg("m", { at: 5_000 }), backfill: "more" });
  next.send({ ...msg("n", { at: 6_000 }), backfill: "last" });
  next.send(jobs(2));
  await until(isJobs(2));
  expect(told(service.replay())).toEqual(["[", "m:m", "m:n", "] settles"]);
});

test("the rows of a bridge that marks none show as they come, and the window once the wait is over", async () => {
  const { sent, bridge, until, elapse } = await started();
  const feed = await bridge("feed");
  const rows: Frame[] = [msg("a"), msg("b"), state];
  for (const frame of rows) feed.send(frame);
  await until((m) => m.t === "state");
  expect(told(sent)).toEqual(["m:a", "m:b"]);
  sent.length = 0;
  elapse();
  expect(told(sent)).toEqual(["[", "m:a", "m:b", "] settles"]);
});
