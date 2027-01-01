import { expect, test } from "bun:test";
import {
  type Identity,
  SealedChannel,
  type SessionKeys,
  clientSessionKeys,
  deviceTag,
  newIdentity,
  notifyKey,
} from "@omp-remote/crypto";
import {
  AttentionMsg,
  type BackoffConfig,
  type ClientMessage,
  type DownlinkCommand,
  type DownlinkFrame,
  type MsgFrame,
  NotifyEnvelope,
  type NotifyNotice,
  type Scheduler,
  type SealedFrame,
  type SealedRefusal,
  SealedWireEnvelope,
  deviceRoute,
  openNotice,
} from "@omp-remote/protocol";
import { z } from "zod";
import { uplinkDevice } from "../src/devices";
import type { AgentDiagnostic } from "../src/diagnostics";
import {
  DEFAULT_UNKNOWN_DEVICE_GRACE_MS,
  MAX_CONNECTED_BACKLOG,
  type SessionFeed,
  Uplink,
  type UplinkDevice,
  type UplinkSocket,
  WS_OPEN,
} from "../src/uplink";

const dec = new TextDecoder();

/** A scheduler double: timers/intervals are captured and fired manually. */
class FakeScheduler implements Scheduler {
  timers: (() => void)[] = [];
  intervals: (() => void)[] = [];
  /** The delay of every timer set, in order, fired or cancelled since or not. */
  readonly delays: number[] = [];
  setTimer(fn: () => void, ms: number): () => void {
    this.delays.push(ms);
    this.timers.push(fn);
    return () => {
      this.timers = this.timers.filter((f) => f !== fn);
    };
  }
  setInterval(fn: () => void): () => void {
    this.intervals.push(fn);
    return () => {
      this.intervals = this.intervals.filter((f) => f !== fn);
    };
  }
  fireTimers(): void {
    const pending = this.timers;
    this.timers = [];
    for (const fn of pending) fn();
  }
  tickIntervals(): void {
    for (const fn of [...this.intervals]) fn();
  }
}

/** A socket double with manual open/close/message and observable sends. */
class FakeSocket implements UplinkSocket {
  readyState = 0; // CONNECTING
  /** Bytes the network has not taken yet. Settable; with `backpressure` on,
   *  every send adds its own bytes, as a slow link would. */
  bufferedAmount = 0;
  backpressure = false;
  readonly sent: (string | Uint8Array)[] = [];
  #open: (() => void) | undefined;
  #close: (() => void) | undefined;
  #msg: ((data: unknown) => void) | undefined;
  readonly #onSend = new Set<() => void>();
  send(data: string | Uint8Array): void {
    this.sent.push(data);
    if (this.backpressure)
      this.bufferedAmount +=
        typeof data === "string" ? data.length : data.byteLength;
    for (const check of [...this.#onSend]) check();
  }
  /** Resolves once `ready()` holds, checked again after every send. */
  until(ready: () => boolean): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = () => {
      if (!ready()) return;
      this.#onSend.delete(check);
      resolve();
    };
    this.#onSend.add(check);
    check();
    return promise;
  }
  close(): void {
    this.readyState = 3;
    this.#close?.();
  }
  onOpen(cb: () => void): void {
    this.#open = cb;
  }
  onClose(cb: () => void): void {
    this.#close = cb;
  }
  onMessage(cb: (data: unknown) => void): void {
    this.#msg = cb;
  }
  onError(): void {}
  fireOpen(): void {
    this.readyState = WS_OPEN;
    this.#open?.();
  }
  fireClose(): void {
    this.readyState = 3;
    this.#close?.();
  }
  fireMessage(data: unknown): void {
    this.#msg?.(data);
  }
  controls(): unknown[] {
    return this.sent
      .filter((s): s is string => typeof s === "string")
      .map((s) => JSON.parse(s));
  }
  sealed(): Uint8Array[] {
    return this.sent.filter((s): s is Uint8Array => s instanceof Uint8Array);
  }
  pingCount(): number {
    let n = 0;
    for (const c of this.controls())
      if (
        typeof c === "object" &&
        c !== null &&
        "type" in c &&
        c.type === "ping"
      )
        n += 1;
    return n;
  }
}

/** A feed double: its subscriber can be driven, its replay set, and its
 *  downlinks recorded. */
function makeFeed() {
  let sub: ((m: ClientMessage) => void) | undefined;
  let replay: ClientMessage[] = [{ t: "sessions", sessions: [] }];
  const downlinks: DownlinkFrame[] = [];
  const feed: SessionFeed = {
    subscribe(s) {
      sub = s;
      return () => {
        sub = undefined;
      };
    },
    replay: () => replay,
    whenListed: (run) => run(),
    deliverDownlink(f) {
      downlinks.push(f);
    },
  };
  return {
    feed,
    emit: (m: ClientMessage) => sub?.(m),
    setReplay: (frames: ClientMessage[]) => {
      replay = frames;
    },
    downlinks,
  };
}

/** A paired device's end: its keys and the tag its channel's route names. */
interface DeviceEnd {
  keys: SessionKeys;
  tag: string;
}

/**
 * A paired device's end of its channel over a fake uplink socket: a real
 * initiator whose lines arrive at the uplink as inbound messages, each also
 * recorded as the relay saw it. Nothing the uplink writes reaches the device
 * until `read` hands it lines, as the relay would.
 */
class FakePhone {
  /** Every frame the phone opened, in order. */
  readonly frames: SealedFrame[] = [];
  /** Every line the phone put on the wire, in order. */
  readonly wire: Uint8Array[] = [];
  /** Every refusal the agent told this phone of, in order. */
  readonly refusals: SealedRefusal[] = [];
  readonly channel: SealedChannel;
  #sock: FakeSocket;
  #feed: ((b: Uint8Array) => void) | undefined;

  constructor(end: DeviceEnd, sock: FakeSocket) {
    this.#sock = sock;
    this.channel = new SealedChannel(
      end.keys,
      {
        send: (b) => {
          this.wire.push(b);
          this.#sock.fireMessage(b);
        },
        onBytes: (cb) => {
          this.#feed = cb;
        },
      },
      deviceRoute(machineId, end.tag),
      { role: "initiator", onRefused: (code) => this.refusals.push(code) },
    );
    this.channel.onFrame((f) => this.frames.push(f));
  }

  /** Send over `sock` from now on: a reconnect's socket, or a dead one. */
  use(sock: FakeSocket): void {
    this.#sock = sock;
  }

  /** Hand the phone lines the uplink wrote, as the relay would. */
  read(lines: readonly Uint8Array[]): void {
    for (const line of lines) this.#feed?.(line);
  }

  /**
   * Say hello over the current socket and read the ack the uplink writes in
   * reply: from then on the phone opens what the uplink seals, and its own
   * frames open at the uplink.
   */
  bind(): void {
    const sock = this.#sock;
    const before = sock.sealed().length;
    this.channel.hello();
    this.read(sock.sealed().slice(before));
  }
}

/** A device paired with `machine` (a fresh host identity by default): the
 *  uplink's view of it, and the device's own end. */
async function keypair(machine?: Identity): Promise<{
  agent: UplinkDevice;
  phone: DeviceEnd;
}> {
  const device = await newIdentity();
  const host = machine ?? (await newIdentity());
  return {
    agent: await uplinkDevice(host, {
      id: device.publicKey,
      publicKey: device.publicKey,
    }),
    phone: {
      keys: await clientSessionKeys(device, host.publicKey),
      tag: await deviceTag(device.publicKey),
    },
  };
}

function msg(sessionId: string, text: string): MsgFrame {
  return {
    t: "msg",
    sessionId,
    phase: "update",
    msgId: "1",
    role: "assistant",
    text,
  };
}

const machineId = "machine-a";

function uplinkWith(
  agent: UplinkDevice,
  feed: SessionFeed,
  sched: FakeScheduler,
  sockets: FakeSocket[],
  opts: {
    keepaliveMs?: number;
    pongTimeoutMs?: number;
    maxQueue?: number;
    maxBufferedBytes?: number;
    backoff?: BackoffConfig;
    diagnostic?: (event: AgentDiagnostic) => void;
    /** Every device served, `agent` among them or not; default `[agent]`. */
    devices?: readonly UplinkDevice[];
    unknownDeviceGraceMs?: number;
  } = {},
): Uplink {
  let i = 0;
  return new Uplink({
    url: "ws://agg/agent",
    machineId,
    token: "tok",
    devices: opts.devices ?? [agent],
    feed,
    backoff: opts.backoff,
    random: () => 0.5,
    diagnostic: opts.diagnostic,
    scheduler: sched,
    keepaliveMs: opts.keepaliveMs ?? 0,
    pongTimeoutMs: opts.pongTimeoutMs,
    maxQueue: opts.maxQueue,
    maxBufferedBytes: opts.maxBufferedBytes,
    unknownDeviceGraceMs: opts.unknownDeviceGraceMs,
    // Presence unknown: a need pushes at once.
    hostIdleMs: () => null,
    socketFactory: () => {
      const s = sockets[i];
      if (!s) throw new Error(`no fake socket for connect #${i}`);
      i += 1;
      return s;
    },
  });
}

test("keepalive sends a ping on each interval tick while open", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], { keepaliveMs: 1000 });
  uplink.start();
  sock.fireOpen();

  sched.tickIntervals();
  sched.tickIntervals();
  expect(sock.pingCount()).toBe(2);
  uplink.stop();
});

test("stop() halts the keepalive interval", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], { keepaliveMs: 1000 });
  uplink.start();
  sock.fireOpen();
  uplink.stop();
  sched.tickIntervals(); // any surviving interval would emit another ping
  expect(sock.pingCount()).toBe(0);
});

test("a ping no line answers within the pong deadline drops the half-open socket and redials", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    keepaliveMs: 30_000,
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock1.fireOpen();

  sched.tickIntervals();
  expect(sock1.pingCount()).toBe(1);
  // The phone's own deadline: 10 s, with nothing queued ahead of the ping.
  expect(sched.delays).toEqual([10_000]);
  expect(sock1.readyState).toBe(WS_OPEN);

  sched.fireTimers(); // the relay stayed silent: the deadline passes
  expect(sock1.readyState).toBe(3);
  expect(diagnostics).toContainEqual({
    event: "uplink_pong_timeout",
    machineId,
  });

  // The redial is already scheduled; it dials the next socket and registers.
  sched.fireTimers();
  sock2.fireOpen();
  expect(sock2.controls()).toEqual([{ type: "register", machineId }]);
  uplink.stop();
});

test("any line from the relay before the pong deadline keeps the socket: the pong, or a phone's line", async () => {
  const { agent, phone } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    keepaliveMs: 30_000,
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock.fireOpen();
  const phoneEnd = new FakePhone(phone, sock);

  sched.tickIntervals();
  sock.fireMessage(JSON.stringify({ type: "pong" }));
  sched.fireTimers();
  expect(sock.readyState).toBe(WS_OPEN);

  // The next ping is answered by a phone's hello, not a pong: still a line.
  sched.tickIntervals();
  phoneEnd.bind();
  sched.fireTimers();
  expect(sock.readyState).toBe(WS_OPEN);
  expect(diagnostics.map((e) => e.event)).not.toContain("uplink_pong_timeout");
  uplink.stop();
});

test("the pong deadline runs from the oldest unanswered ping: a later ping does not push it back", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    keepaliveMs: 30_000,
  });
  uplink.start();
  sock.fireOpen();

  sched.tickIntervals();
  sched.tickIntervals();
  expect(sock.pingCount()).toBe(2);
  expect(sched.delays).toEqual([10_000]);
  expect(sched.timers).toHaveLength(1);
  uplink.stop();
});

test("a ping queued behind unsent bytes waits their drain time too, so a slow link carrying a replay is not dropped", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    keepaliveMs: 30_000,
  });
  uplink.start();
  sock.fireOpen();

  sock.bufferedAmount = 1 << 20; // a full socket buffer still to go out
  sched.tickIntervals();
  expect(sched.delays).toHaveLength(1);
  expect(sched.delays[0]).toBeGreaterThan(10_000);
  uplink.stop();
});

test("stop() cancels the pong deadline: nothing closes or redials after it", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    keepaliveMs: 30_000,
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock.fireOpen();
  sched.tickIntervals();
  uplink.stop();

  expect(sched.timers).toEqual([]); // no deadline, and no redial either
  expect(diagnostics.map((e) => e.event)).not.toContain("uplink_pong_timeout");
});

test("a pong deadline of 0 turns the watchdog off: the ping goes out, nothing waits for it", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    keepaliveMs: 30_000,
    pongTimeoutMs: 0,
  });
  uplink.start();
  sock.fireOpen();

  sched.tickIntervals();
  expect(sock.pingCount()).toBe(1);
  expect(sched.timers).toEqual([]);
  uplink.stop();
});

/** A session's wait: its latest attention, which the replay rebuilds. */
const attention: ClientMessage = {
  t: "attention",
  sessionId: "s1",
  reason: "approval",
};
/** Events no replay can rebuild: the uplink holds them while the link is down. */
const ended: ClientMessage = {
  t: "interactionEnd",
  sessionId: "s1",
  id: "q1",
  reason: "cancelled",
};
const failed: ClientMessage = {
  t: "controlError",
  sessionId: "s1",
  action: "compact",
  code: "control-failed",
  message: "compaction rejected",
};

test("a reconnect sends register, then the channel's hello, then the full replay, then the transient frames held while down", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit, setReplay } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2]);
  uplink.start();
  sock1.fireOpen();
  // A phone binds to the agent before the link drops.
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();
  sock1.fireClose(); // link drops → reconnect scheduled

  // While down the session keeps going. Its message and its wait are state
  // the replay rebuilds; the settled interaction and the failed control are
  // events only the held queue carries.
  emit(msg("s1", "written while down"));
  emit(attention);
  emit(ended);
  emit(failed);
  const replay: ClientMessage[] = [
    { t: "sessions", sessions: [] },
    msg("s1", "written while down"),
    attention,
  ];
  setReplay(replay);

  sched.fireTimers(); // reconnect timer → new socket
  sock2.fireOpen();

  // register leads, in the clear; everything after it is sealed, and the first
  // sealed line is the hello a phone bound to a dead epoch would answer.
  expect(sock2.sent[0]).toBeTypeOf("string");
  expect(sock2.controls()).toEqual([{ type: "register", machineId }]);
  const sealed = sock2.sealed();
  expect(sealed).toHaveLength(sock2.sent.length - 1);
  const [hello] = sealed;
  if (hello === undefined) throw new Error("nothing sealed");
  expect(SealedWireEnvelope.parse(JSON.parse(dec.decode(hello))).k).toBe("h");
  // The phone, still bound to this agent, takes the rest in order.
  phoneEnd.read(sealed);
  expect(phoneEnd.frames).toEqual([...replay, ended, failed]);
  uplink.stop();
});

test("while down only transient frames are held; past maxQueue the oldest drops and is reported", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    maxQueue: 3,
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock1.fireOpen();
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();
  sock1.fireClose();

  // Replayable frames take no slot, however many there are.
  const failures = ["s1", "s2", "s3", "s4"].map((sessionId) => ({
    t: "controlError" as const,
    sessionId,
    action: "compact" as const,
    code: "control-failed" as const,
    message: "compaction rejected",
  }));
  for (const failure of failures) {
    emit(failure);
    emit(attention);
    for (let i = 0; i < 10; i++) emit(msg(failure.sessionId, `${i}`));
  }

  sched.fireTimers();
  sock2.fireOpen();

  phoneEnd.read(sock2.sealed());
  // The replay, then the three newest failures: the oldest was evicted...
  expect(phoneEnd.frames).toEqual([
    { t: "sessions", sessions: [] },
    ...failures.slice(1),
  ]);
  // ...and the loss is reported, not silent.
  expect(diagnostics).toContainEqual({
    event: "uplink_frames_dropped",
    machineId,
    dropped: 1,
  });
  uplink.stop();
});

test("a replay larger than the old 256-frame queue arrives complete and in order through the byte cap", async () => {
  const { agent, phone } = await keypair();
  const { feed, setReplay } = makeFeed();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const sock = new FakeSocket();
  sock.backpressure = true;
  const uplink = uplinkWith(agent, feed, sched, [first, sock], {
    maxBufferedBytes: 16 * 1024,
  });
  uplink.start();
  // A phone bound over an earlier link: the reconnect's replay is for it.
  first.fireOpen();
  const phoneEnd = new FakePhone(phone, first);
  phoneEnd.bind();
  first.fireClose();
  // One session's full backfill: the list first, then 1000 retained frames.
  const replay: ClientMessage[] = [
    { t: "sessions", sessions: [] },
    ...Array.from({ length: 1000 }, (_, i) => msg("s1", `entry ${i}`)),
  ];
  setReplay(replay);
  sched.fireTimers(); // the reconnect dials `sock`
  sock.fireOpen();

  // The socket buffer filled long before the replay ended; the rest waits.
  expect(sock.sealed().length).toBeLessThan(replay.length);
  // The network drains and each retry writes the next slice; no new outbound
  // frame is needed to move it.
  let retries = 0;
  while (sched.timers.length > 0 && retries < replay.length) {
    sock.bufferedAmount = 0;
    sched.fireTimers();
    retries += 1;
  }
  expect(retries).toBeGreaterThan(1);
  expect(sched.timers).toEqual([]);

  phoneEnd.read(sock.sealed());
  expect(phoneEnd.frames).toEqual(replay);
  uplink.stop();
});

test("while connected, frames the byte cap holds back are never dropped and drain on the retry timer alone", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    maxBufferedBytes: 1024,
  });
  uplink.start();
  sock.fireOpen();
  const phoneEnd = new FakePhone(phone, sock);
  phoneEnd.bind();
  const opened = sock.sealed().length; // the hello and replay sent on open, the ack

  sock.bufferedAmount = 4096; // a slow network: the buffer is over the cap
  const live = Array.from({ length: 300 }, (_, i) => msg("s1", `live ${i}`));
  for (const frame of live) emit(frame);
  expect(sock.sealed()).toHaveLength(opened); // all held back
  expect(sched.timers).toHaveLength(1); // one retry armed, not one per frame

  sched.fireTimers(); // still over the cap: nothing written, the retry re-arms
  expect(sock.sealed()).toHaveLength(opened);
  expect(sched.timers).toHaveLength(1);

  sock.bufferedAmount = 0; // the network caught up
  sched.fireTimers();
  phoneEnd.read(sock.sealed().slice(opened));
  expect(phoneEnd.frames).toEqual(live); // every frame, in order
  expect(sched.timers).toEqual([]); // drained: no retry left

  // stop() cancels a pending retry.
  sock.bufferedAmount = 4096;
  emit(msg("s1", "late"));
  expect(sched.timers).toHaveLength(1);
  uplink.stop();
  expect(sched.timers).toEqual([]);
});

test("frames still held back when the socket closes are not lost: transient ones follow the reconnect's replay", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit, setReplay } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    maxBufferedBytes: 1024,
  });
  uplink.start();
  sock1.fireOpen();
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();
  const opened = sock1.sealed().length;
  sock1.bufferedAmount = 4096;
  const unsent = msg("s1", "unsent");
  emit(unsent);
  emit(attention);
  emit(ended);
  sock1.fireClose();
  expect(sock1.sealed()).toHaveLength(opened); // none reached the wire

  // Only the reconnect is pending: the dead socket's flush retry is gone.
  expect(sched.timers).toHaveLength(1);
  const replay: ClientMessage[] = [
    { t: "sessions", sessions: [] },
    unsent,
    attention,
  ];
  setReplay(replay);
  sched.fireTimers();
  sock2.fireOpen();

  phoneEnd.read(sock2.sealed());
  expect(phoneEnd.frames).toEqual([...replay, ended]);
  uplink.stop();
});

test("a backlog past the safety cap closes the socket instead of dropping frames", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit, setReplay } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    maxBufferedBytes: 1024,
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock1.fireOpen();
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();
  const written = sock1.sent.length;

  // A socket that stopped draining: the backlog grows to the cap, whole.
  sock1.bufferedAmount = 4096;
  for (let i = 0; i < MAX_CONNECTED_BACKLOG; i++) emit(msg("s1", `${i}`));
  expect(sock1.readyState).toBe(WS_OPEN);
  expect(diagnostics.map((e) => e.event)).not.toContain(
    "uplink_backlog_overflow",
  );

  // One frame more: rather than trim the backlog, the uplink drops the socket.
  const last = msg("s1", "one too many");
  emit(last);
  expect(sock1.readyState).toBe(3); // CLOSED
  expect(sock1.sent).toHaveLength(written); // nothing trimmed onto the wire
  expect(diagnostics).toContainEqual({
    event: "uplink_backlog_overflow",
    machineId,
    backlog: MAX_CONNECTED_BACKLOG + 1,
  });

  // The reconnect (the only timer left) rebuilds the phone's view in full.
  expect(sched.timers).toHaveLength(1);
  const replay: ClientMessage[] = [{ t: "sessions", sessions: [] }, last];
  setReplay(replay);
  sched.fireTimers();
  sock2.fireOpen();
  expect(sock2.controls()).toEqual([{ type: "register", machineId }]);
  phoneEnd.read(sock2.sealed());
  expect(phoneEnd.frames).toEqual(replay);
  uplink.stop();
});

test("a stale socket's inbound message after reconnect is ignored", async () => {
  const { agent, phone } = await keypair();
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2]);
  uplink.start();
  sock1.fireOpen();
  sock1.fireClose();
  sched.fireTimers();
  sock2.fireOpen(); // sock2 is now the live generation
  const phoneEnd = new FakePhone(phone, sock2);
  phoneEnd.bind();

  // A late prompt arriving on the dead sock1 must not be routed anywhere, though
  // the channel would open it: it is bound to the live epoch, with a new counter.
  phoneEnd.use(sock1);
  phoneEnd.channel.sendFrame({
    t: "prompt",
    sessionId: "s1",
    text: "stale",
    mode: "steer",
  });
  expect(downlinks).toEqual([]); // stale-generation event dropped

  // The live socket still routes a prompt through to the feed.
  phoneEnd.use(sock2);
  phoneEnd.channel.sendFrame({
    t: "prompt",
    sessionId: "s1",
    text: "live",
    mode: "steer",
  });
  expect(downlinks).toEqual([
    { t: "prompt", sessionId: "s1", text: "live", mode: "steer" },
  ]);
  uplink.stop();
});

test("reconnect diagnostics are bounded by backoff stage and reset after recovery", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sockets = [
    new FakeSocket(),
    new FakeSocket(),
    new FakeSocket(),
    new FakeSocket(),
  ];
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, sockets, {
    backoff: { baseMs: 100, maxMs: 200, factor: 2 },
    diagnostic: (event) => diagnostics.push(event),
  });

  uplink.start();
  sockets[0]?.fireClose();
  sched.fireTimers();
  sockets[1]?.fireClose();
  sched.fireTimers();
  sockets[2]?.fireClose();
  sched.fireTimers();
  sockets[3]?.fireOpen();
  sockets[3]?.fireClose();

  expect(
    diagnostics.filter((event) => event.event === "uplink_reconnect_scheduled"),
  ).toEqual([
    {
      event: "uplink_reconnect_scheduled",
      machineId,
      retryDelayMs: 75,
      code: "transport-closed",
    },
    {
      event: "uplink_reconnect_scheduled",
      machineId,
      retryDelayMs: 150,
      code: "transport-closed",
    },
    {
      event: "uplink_reconnect_scheduled",
      machineId,
      retryDelayMs: 75,
      code: "transport-closed",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("ws://agg");
  expect(JSON.stringify(diagnostics)).not.toContain("tok");
  uplink.stop();
});

test("every dial hands the socket factory the bearer token, and register carries only the machineId", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  const dials: { url: string; token: string }[] = [];
  const uplink = new Uplink({
    url: "ws://agg/agent",
    machineId,
    token: "tok",
    devices: [agent],
    feed,
    scheduler: sched,
    keepaliveMs: 0,
    socketFactory: (url, token) => {
      const socket = sockets[dials.length];
      if (!socket) throw new Error(`unexpected dial #${dials.length}`);
      dials.push({ url, token });
      return socket;
    },
  });
  uplink.start();
  first.fireOpen();
  first.fireClose();
  sched.fireTimers(); // reconnect → second dial
  second.fireOpen();

  // The token rides every upgrade, including after a reconnect.
  expect(dials).toEqual([
    { url: "ws://agg/agent", token: "tok" },
    { url: "ws://agg/agent", token: "tok" },
  ]);
  // The token rides the upgrade only; never a frame.
  for (const socket of sockets)
    expect(socket.controls()).toContainEqual({ type: "register", machineId });
  uplink.stop();
});

test("setToken redials with the new token at once from an open link, a dial still opening, and a backoff wait; the same token, or a stopped uplink, dials nothing", async () => {
  const { agent } = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sockets = [
    new FakeSocket(),
    new FakeSocket(),
    new FakeSocket(),
    new FakeSocket(),
  ];
  const dials: string[] = [];
  const uplink = new Uplink({
    url: "ws://agg/agent",
    machineId,
    token: "old",
    devices: [agent],
    feed,
    scheduler: sched,
    keepaliveMs: 0,
    socketFactory: (_url, token) => {
      const socket = sockets[dials.length];
      if (!socket) throw new Error(`unexpected dial #${dials.length}`);
      dials.push(token);
      return socket;
    },
  });
  const [open, opening, refused, renewed] = sockets;
  if (!open || !opening || !refused || !renewed) throw new Error("sockets");
  uplink.start();
  open.fireOpen();
  uplink.setToken("old");
  expect(dials).toEqual(["old"]);

  // `pair` renewed the token: the open socket goes, no backoff in between.
  uplink.setToken("new");
  expect(open.readyState).toBe(3);
  expect(sched.timers).toEqual([]);
  expect(dials).toEqual(["old", "new"]);
  // Renewed again before that dial opened.
  uplink.setToken("newer");
  expect(opening.readyState).toBe(3);
  expect(dials).toEqual(["old", "new", "newer"]);
  // That one is refused, and the reconnect waits out its backoff.
  refused.fireClose();
  expect(sched.timers).toHaveLength(1);
  uplink.setToken("newest");
  expect(sched.timers).toEqual([]);
  expect(dials).toEqual(["old", "new", "newer", "newest"]);
  renewed.fireOpen();
  expect(renewed.controls()).toContainEqual({ type: "register", machineId });

  uplink.stop();
  uplink.setToken("after-stop");
  expect(dials).toHaveLength(4);
});

/** One sealed frame per command type; the mapped type fails to compile when a
 *  new `DownlinkFrame` command is added without a case here. */
const commands: {
  [T in DownlinkCommand["t"]]: Extract<DownlinkCommand, { t: T }>;
} = {
  prompt: { t: "prompt", sessionId: "s1", text: "go", mode: "steer" },
  interrupt: { t: "interrupt", sessionId: "s1" },
  embedFetch: {
    t: "embedFetch",
    sessionId: "s1",
    msgId: "m1",
    src: "clip.mp4",
    part: 0,
    offset: 0,
  },
  embedSetFetch: {
    t: "embedSetFetch",
    sessionId: "s1",
    msgId: "m1",
    src: "looks/*.webp",
  },
  serviceTier: { t: "serviceTier", sessionId: "s1", enabled: true },
  spawn: {
    t: "spawn",
    machineId,
    cwd: "/tmp/project",
    approvalMode: "always-ask",
    spawnId: "sp1",
  },
  interactionReply: {
    t: "interactionReply",
    sessionId: "s1",
    id: "q1",
    response: { kind: "ask", answers: ["yes"] },
  },
  setModel: { t: "setModel", sessionId: "s1", model: "@task" },
  setThinkingLevel: { t: "setThinkingLevel", sessionId: "s1", level: "high" },
  compact: { t: "compact", sessionId: "s1", instructions: "short" },
  closeSession: { t: "closeSession", sessionId: "s1" },
  resourceInit: {
    t: "resourceInit",
    sessionId: "s1",
    transferId: "x1",
    name: "photo.png",
    mimeType: "image/png",
    size: 3,
    totalChunks: 1,
    sha256: "ab",
  },
  resourceChunk: {
    t: "resourceChunk",
    sessionId: "s1",
    transferId: "x1",
    index: 0,
    data: "AAAA",
  },
  resourceAbort: { t: "resourceAbort", sessionId: "s1", transferId: "x1" },
  mediaFetch: { t: "mediaFetch", sessionId: "s1", mediaId: "s1:0" },
  notifyPolicy: { t: "notifyPolicy", awaySec: 300 },
  noticeSeen: { t: "noticeSeen", sessionId: "s1" },
  historyRequest: { t: "historyRequest", cwd: "/tmp/project" },
  toolOutputFetch: { t: "toolOutputFetch", sessionId: "s1", callId: "c1" },
  transcriptFetch: { t: "transcriptFetch", sessionId: "s1", before: "m:a" },
  setMode: {
    t: "setMode",
    sessionId: "s1",
    request: { mode: "goal", action: "enter", objective: "Ship it" },
  },
  renameSession: { t: "renameSession", sessionId: "s1", name: "Release" },
  cancelJob: { t: "cancelJob", sessionId: "s1", jobId: "j1" },
  agentTranscriptFetch: {
    t: "agentTranscriptFetch",
    sessionId: "s1",
    agentId: "0-Explore",
    reqId: "r1",
  },
  agentChat: {
    t: "agentChat",
    sessionId: "s1",
    agentId: "0-Explore",
    text: "Check the tests too",
    clientId: "c1",
  },
  rewindTo: { t: "rewindTo", sessionId: "s1", target: { row: "m:e1" } },
  rewindCancel: { t: "rewindCancel", sessionId: "s1" },
  treeFetch: { t: "treeFetch", sessionId: "s1", clientId: "c2" },
};

/** Open an uplink on a fake socket, with the paired phone bound to it. */
async function openedUplink(
  opts: {
    diagnostic?: (event: AgentDiagnostic) => void;
    maxBufferedBytes?: number;
  } = {},
) {
  const { agent, phone } = await keypair();
  const { feed, emit, setReplay, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock], opts);
  uplink.start();
  sock.fireOpen();
  const phoneEnd = new FakePhone(phone, sock);
  phoneEnd.bind();
  return { uplink, sock, sched, phoneEnd, emit, setReplay, downlinks };
}

test.each(Object.values(commands).map((frame) => [frame.t, frame] as const))(
  "a sealed %s from the phone reaches the service router",
  async (_t, frame) => {
    const { uplink, phoneEnd, downlinks } = await openedUplink();
    phoneEnd.channel.sendFrame(frame);
    expect(downlinks).toEqual([frame]);
    uplink.stop();
  },
);

test("a sealed sync is answered with the full replay, behind any backlog, and never reaches the router", async () => {
  const { uplink, sock, sched, phoneEnd, emit, setReplay, downlinks } =
    await openedUplink({ maxBufferedBytes: 1024 });
  const opened = sock.sealed().length;
  const replay: ClientMessage[] = [
    { t: "sessions", sessions: [] },
    ...Array.from({ length: 300 }, (_, i) => msg("s1", `entry ${i}`)),
  ];
  setReplay(replay);

  sock.bufferedAmount = 4096; // a live frame is waiting behind the byte cap
  const live = msg("s1", "live");
  emit(live);
  phoneEnd.channel.sendFrame({ t: "sync" });
  expect(downlinks).toEqual([]);
  expect(sock.sealed()).toHaveLength(opened);

  sock.bufferedAmount = 0;
  sched.fireTimers();
  phoneEnd.read(sock.sealed().slice(opened));
  expect(phoneEnd.frames).toEqual([live, ...replay]);
  uplink.stop();
});

test("an agent-to-phone frame sealed back by the phone is rejected, not routed", async () => {
  const diagnostics: AgentDiagnostic[] = [];
  const { uplink, phoneEnd, downlinks } = await openedUplink({
    diagnostic: (event) => diagnostics.push(event),
  });
  phoneEnd.channel.sendFrame(msg("s1", "echo"));
  expect(downlinks).toEqual([]);
  expect(diagnostics).toContainEqual({
    event: "client_frame_rejected",
    code: "invalid-frame",
  });
  uplink.stop();
});

test("a phone prompt the relay records and feeds in again reaches the router once: on the same link, after a reconnect, or at a restarted agent", async () => {
  const { agent, phone } = await keypair();
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock1.fireOpen();
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();

  const secret = "approve the deploy to production";
  const prompt: DownlinkCommand = {
    t: "prompt",
    sessionId: "s1",
    text: secret,
    mode: "steer",
  };
  phoneEnd.channel.sendFrame(prompt);
  const recorded = phoneEnd.wire.at(-1);
  if (recorded === undefined) throw new Error("the phone sent nothing");
  expect(downlinks).toEqual([prompt]);

  // The relay feeds the recorded line in again on the same socket, then once
  // more after the uplink has reconnected: the same agent run refuses both.
  // The aggregator's clear control on the same socket (a pong) is no rejected
  // frame, so only the two replays are reported.
  sock1.fireMessage(recorded);
  sock1.fireMessage(JSON.stringify({ type: "pong" }));
  sock1.fireClose();
  sched.fireTimers();
  sock2.fireOpen();
  sock2.fireMessage(recorded);
  expect(downlinks).toEqual([prompt]);
  expect(
    diagnostics.filter((event) => event.event === "client_frame_rejected"),
  ).toEqual([
    { event: "client_frame_rejected", code: "replayed" },
    { event: "client_frame_rejected", code: "replayed" },
  ]);
  uplink.stop();

  // A restarted agent (the same pairing keys, a fresh epoch) refuses it too.
  const restartedFeed = makeFeed();
  const sock3 = new FakeSocket();
  const restarted = uplinkWith(agent, restartedFeed.feed, sched, [sock3], {
    diagnostic: (event) => diagnostics.push(event),
  });
  restarted.start();
  sock3.fireOpen();
  sock3.fireMessage(recorded);
  expect(restartedFeed.downlinks).toEqual([]);
  expect(diagnostics.at(-1)).toEqual({
    event: "client_frame_rejected",
    code: "stale-epoch",
  });

  // The reports carry a reason code only: never the prompt, never an epoch.
  const header = SealedWireEnvelope.parse(JSON.parse(dec.decode(recorded)));
  if (header.a === undefined)
    throw new Error("the prompt names no agent epoch");
  const logged = JSON.stringify(diagnostics);
  expect(logged).not.toContain(secret);
  expect(logged).not.toContain(header.e);
  expect(logged).not.toContain(header.a);
  restarted.stop();
});

test("a relay feeding in garbage gets one report per kind of rejection on a connection, and a count of the rest when it closes", async () => {
  const { agent, phone } = await keypair();
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock1, sock2], {
    diagnostic: (event) => diagnostics.push(event),
  });
  const rejections = () =>
    diagnostics.filter(
      (event) =>
        event.event === "client_frame_rejected" ||
        event.event === "client_frame_rejections_suppressed",
    );
  uplink.start();
  sock1.fireOpen();
  const phoneEnd = new FakePhone(phone, sock1);
  phoneEnd.bind();
  const command: DownlinkCommand = { t: "interrupt", sessionId: "s1" };
  phoneEnd.channel.sendFrame(command);
  const recorded = phoneEnd.wire.at(-1);
  if (recorded === undefined) throw new Error("the phone sent nothing");

  // Ten thousand lines that are no envelope in one message, then the recorded
  // command three more times: each kind of rejection is reported once.
  sock1.fireMessage("garbage\n".repeat(10_000));
  for (let i = 0; i < 3; i++) sock1.fireMessage(recorded);
  expect(downlinks).toEqual([command]);
  expect(rejections()).toEqual([
    { event: "client_frame_rejected", code: "malformed" },
    { event: "client_frame_rejected", code: "replayed" },
  ]);

  // The connection closes: the rest are reported as one count per kind.
  sock1.fireClose();
  expect(rejections().slice(2)).toEqual([
    {
      event: "client_frame_rejections_suppressed",
      suppressedCount: { malformed: 9_999, replayed: 2 },
    },
  ]);

  // The next connection reports its own first rejection. With nothing past it
  // suppressed, stopping adds no count.
  sched.fireTimers();
  sock2.fireOpen();
  sock2.fireMessage("garbage");
  uplink.stop();
  expect(rejections().slice(3)).toEqual([
    { event: "client_frame_rejected", code: "malformed" },
  ]);
});

test("a device whose keys belong to another pairing hears so in the clear on every hello; the first refusal is logged at once", async () => {
  // The device paired with this machine under an earlier host identity: its
  // tag is trusted, but its keys open nothing here.
  const device = await newIdentity();
  const served = await uplinkDevice(await newIdentity(), {
    id: device.publicKey,
    publicKey: device.publicKey,
  });
  const tag = await deviceTag(device.publicKey);
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(served, feed, sched, [sock], {
    diagnostic: (event) => diagnostics.push(event),
  });
  const rejections = () =>
    diagnostics.filter(
      (event) =>
        event.event === "client_frame_rejected" ||
        event.event === "client_frame_rejections_suppressed",
    );
  uplink.start();
  sock.fireOpen();
  const phoneEnd = new FakePhone(
    {
      keys: await clientSessionKeys(device, (await newIdentity()).publicKey),
      tag,
    },
    sock,
  );

  const before = sock.sealed().length;
  phoneEnd.bind();
  // One clear line answers the hello: the device instance and why, no more.
  const hello = SealedWireEnvelope.parse(
    JSON.parse(dec.decode(phoneEnd.wire[0])),
  );
  expect(
    sock
      .sealed()
      .slice(before)
      .map((line) => JSON.parse(dec.decode(line))),
  ).toEqual([
    {
      route: deviceRoute(machineId, tag),
      k: "r",
      a: hello.e,
      code: "auth-failed",
    },
  ]);
  expect(phoneEnd.refusals).toEqual(["auth-failed"]);
  expect(rejections()).toEqual([
    { event: "client_frame_rejected", code: "auth-failed" },
  ]);

  // The phone's next socket says hello again and is told again; the log
  // counts it, to report when this connection closes.
  phoneEnd.bind();
  expect(phoneEnd.refusals).toEqual(["auth-failed", "auth-failed"]);
  expect(downlinks).toEqual([]);
  sock.fireClose();
  expect(rejections()).toEqual([
    { event: "client_frame_rejected", code: "auth-failed" },
    {
      event: "client_frame_rejections_suppressed",
      suppressedCount: { "auth-failed": 1 },
    },
  ]);
  uplink.stop();
});

/** The pushes the aggregator was asked for on `sock` for the device `phone`,
 *  opened as the device opens them with its notify key. */
async function pushesOn(
  sock: FakeSocket,
  phone: DeviceEnd,
): Promise<NotifyNotice[]> {
  const key = await notifyKey(phone.keys.rx);
  const notices: NotifyNotice[] = [];
  for (const control of sock.controls()) {
    const push = AttentionMsg.safeParse(control);
    if (
      push.success &&
      push.data.notice !== undefined &&
      push.data.device === phone.tag
    )
      notices.push(
        await openNotice(
          key,
          NotifyEnvelope.parse(JSON.parse(push.data.notice)),
        ),
      );
  }
  return notices;
}

test("a question pushes a sealed notice, and the phone's reply to it pushes the clear", async () => {
  const { agent, phone } = await keypair();
  const { feed, emit, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock]);
  uplink.start();
  sock.fireOpen();
  const phoneEnd = new FakePhone(phone, sock);
  phoneEnd.bind();
  const pushCount = () =>
    sock.controls().filter((c) => AttentionMsg.safeParse(c).success).length;

  emit({
    t: "interaction",
    sessionId: "s1",
    id: "q1",
    payload: { kind: "ask", questions: [{ question: "Ship it?" }] },
  });
  await sock.until(() => pushCount() === 1);

  const reply: DownlinkCommand = {
    t: "interactionReply",
    sessionId: "s1",
    id: "q1",
    response: { kind: "ask", answers: ["yes"] },
  };
  phoneEnd.channel.sendFrame(reply);
  expect(downlinks).toEqual([reply]);
  await sock.until(() => pushCount() === 2);
  expect(await pushesOn(sock, phone)).toEqual([
    {
      kind: "attention",
      sessionId: "s1",
      reason: "question",
      title: "",
      project: "",
      detail: "Ship it?",
    },
    { kind: "clear", sessionId: "s1" },
  ]);
  uplink.stop();
});

/** The clear route of a line the uplink wrote: an envelope or a notice. */
function routeOf(line: Uint8Array): string {
  return z.object({ route: z.string() }).parse(JSON.parse(dec.decode(line)))
    .route;
}

/** The lines written on `sock` from index `from` on the route of the device
 *  tagged `tag`: all the relay hands that device. */
function linesFor(sock: FakeSocket, tag: string, from = 0): Uint8Array[] {
  const route = deviceRoute(machineId, tag);
  return sock
    .sealed()
    .slice(from)
    .filter((line) => routeOf(line) === route);
}

/** An open uplink on a fake socket serving two devices of one host, neither
 *  bound yet. */
async function twoDevices() {
  const host = await newIdentity();
  const a = await keypair(host);
  const b = await keypair(host);
  const { feed, emit, setReplay, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(a.agent, feed, sched, [sock], {
    devices: [a.agent, b.agent],
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock.fireOpen();
  return {
    uplink,
    sock,
    sched,
    emit,
    setReplay,
    downlinks,
    diagnostics,
    a,
    b,
    phoneA: new FakePhone(a.phone, sock),
    phoneB: new FakePhone(b.phone, sock),
  };
}

test("every open says hello on each device's route, and seals nothing for a device no hello has bound", async () => {
  const t = await twoDevices();
  // Right after a start no device is bound: the replay waits for their syncs.
  expect(t.sock.sealed().map(routeOf)).toEqual([
    deviceRoute(machineId, t.a.phone.tag),
    deviceRoute(machineId, t.b.phone.tag),
  ]);
  expect(
    t.sock
      .sealed()
      .map((line) => SealedWireEnvelope.parse(JSON.parse(dec.decode(line))).k),
  ).toEqual(["h", "h"]);

  t.phoneA.bind();
  let from = t.sock.sealed().length;
  t.emit(msg("s1", "for a"));
  expect(linesFor(t.sock, t.a.phone.tag, from)).toHaveLength(1);
  expect(linesFor(t.sock, t.b.phone.tag, from)).toEqual([]);

  t.phoneB.bind();
  from = t.sock.sealed().length;
  t.emit(msg("s1", "for both"));
  expect(linesFor(t.sock, t.a.phone.tag, from)).toHaveLength(1);
  expect(linesFor(t.sock, t.b.phone.tag, from)).toHaveLength(1);
  t.uplink.stop();
});

test("two devices each get only their own sealed copy of every frame, and both send commands", async () => {
  const t = await twoDevices();
  t.phoneA.bind();
  t.phoneB.bind();
  const from = t.sock.sealed().length;
  const frame = msg("s1", "for both");
  t.emit(frame);
  const forA = linesFor(t.sock, t.a.phone.tag, from);
  const forB = linesFor(t.sock, t.b.phone.tag, from);
  expect(t.sock.sealed().length - from).toBe(2);
  // A copy sealed for one device opens on no other.
  t.phoneA.read(forB);
  expect(t.phoneA.frames).toEqual([]);
  t.phoneA.read(forA);
  t.phoneB.read(forB);
  expect(t.phoneA.frames).toEqual([frame]);
  expect(t.phoneB.frames).toEqual([frame]);

  const prompt: DownlinkCommand = {
    t: "prompt",
    sessionId: "s1",
    text: "from a",
    mode: "steer",
  };
  const interrupt: DownlinkCommand = { t: "interrupt", sessionId: "s1" };
  t.phoneA.channel.sendFrame(prompt);
  t.phoneB.channel.sendFrame(interrupt);
  expect(t.downlinks).toEqual([prompt, interrupt]);
  t.uplink.stop();
});

test("a sync replay goes only to the device that asked", async () => {
  const t = await twoDevices();
  t.phoneA.bind();
  t.phoneB.bind();
  const replay: ClientMessage[] = [
    { t: "sessions", sessions: [] },
    msg("s1", "retained"),
  ];
  t.setReplay(replay);
  const from = t.sock.sealed().length;
  t.phoneB.channel.sendFrame({ t: "sync" });
  expect(linesFor(t.sock, t.a.phone.tag, from)).toEqual([]);
  t.phoneB.read(linesFor(t.sock, t.b.phone.tag, from));
  expect(t.phoneB.frames).toEqual(replay);
  expect(t.downlinks).toEqual([]);
  t.uplink.stop();
});

test("a device added while connected is said hello to and binds; a removed one is told at once to pair again", async () => {
  const host = await newIdentity();
  const a = await keypair(host);
  const b = await keypair(host);
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(a.agent, feed, sched, [sock], {
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock.fireOpen();
  const phoneA = new FakePhone(a.phone, sock);
  phoneA.bind();
  const phoneB = new FakePhone(b.phone, sock);

  // B pairs: the agent says hello on its route at once; B answers with its
  // own hello, and the ack binds it.
  const helloAt = sock.sealed().length;
  uplink.setDevices([a.agent, b.agent]);
  const ackAt = sock.sealed().length;
  expect(ackAt - helloAt).toBe(1);
  phoneB.read(sock.sealed().slice(helloAt, ackAt));
  phoneB.read(sock.sealed().slice(ackAt));
  expect(phoneB.channel.hasPeers).toBe(true);
  const interrupt: DownlinkCommand = { t: "interrupt", sessionId: "s1" };
  phoneB.channel.sendFrame(interrupt);
  expect(downlinks).toEqual([interrupt]);

  // A is removed: its other lines are told at once, once, and none reaches
  // the router. Its hello may be a re-pair ahead of the store, so it waits
  // out the grace before it is told.
  uplink.setDevices([b.agent]);
  const s2: DownlinkCommand = { t: "interrupt", sessionId: "s2" };
  let from = sock.sealed().length;
  phoneA.channel.sendFrame(s2);
  phoneA.read(sock.sealed().slice(from));
  expect(phoneA.refusals).toEqual(["auth-failed"]);
  from = sock.sealed().length;
  phoneA.channel.sendFrame(s2);
  expect(sock.sealed().length).toBe(from);
  phoneA.bind();
  expect(phoneA.refusals).toEqual(["auth-failed"]);
  expect(sched.timers).toHaveLength(1);
  from = sock.sealed().length;
  sched.fireTimers();
  phoneA.read(sock.sealed().slice(from));
  expect(phoneA.refusals).toEqual(["auth-failed", "auth-failed"]);
  expect(downlinks).toEqual([interrupt]);
  expect(diagnostics).toContainEqual({
    event: "client_frame_rejected",
    code: "unknown-device",
  });
  // B kept its channel: it still binds nothing anew and its frames still open.
  from = sock.sealed().length;
  uplink.setDevices([b.agent]);
  expect(sock.sealed().length).toBe(from);
  uplink.stop();
});

test("a device the store never trusted is told to pair again only once the grace passes", async () => {
  const { agent } = await keypair();
  const stranger = await keypair();
  const { feed } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(agent, feed, sched, [sock]);
  uplink.start();
  sock.fireOpen();
  const phone = new FakePhone(stranger.phone, sock);

  // It may have just paired, ahead of the store: nothing is said yet.
  phone.bind();
  phone.bind();
  expect(phone.refusals).toEqual([]);
  expect(sched.delays).toEqual([DEFAULT_UNKNOWN_DEVICE_GRACE_MS]);
  expect(sched.timers).toHaveLength(1);

  const from = sock.sealed().length;
  sched.fireTimers();
  phone.read(sock.sealed().slice(from));
  expect(phone.refusals).toEqual(["auth-failed"]);
  // Its next hello may still be a device pairing again: it waits out the
  // grace like the first did, while its other lines are refused at once.
  phone.bind();
  expect(phone.refusals).toEqual(["auth-failed"]);
  expect(sched.timers).toHaveLength(1);
  const again = sock.sealed().length;
  sched.fireTimers();
  phone.read(sock.sealed().slice(again));
  expect(phone.refusals).toEqual(["auth-failed", "auth-failed"]);
  expect(sched.timers).toEqual([]);
  uplink.stop();
});

test("a device the store names within the grace is said hello to, binds, and is never refused", async () => {
  const host = await newIdentity();
  const a = await keypair(host);
  const late = await keypair(host);
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(a.agent, feed, sched, [sock]);
  uplink.start();
  sock.fireOpen();
  const phone = new FakePhone(late.phone, sock);
  phone.bind();
  expect(phone.channel.hasPeers).toBe(false);

  const helloAt = sock.sealed().length;
  uplink.setDevices([a.agent, late.agent]);
  const ackAt = sock.sealed().length;
  phone.read(sock.sealed().slice(helloAt, ackAt));
  phone.read(sock.sealed().slice(ackAt));
  expect(phone.channel.hasPeers).toBe(true);
  // The grace timer is gone with it.
  expect(sched.timers).toEqual([]);
  const interrupt: DownlinkCommand = { t: "interrupt", sessionId: "s1" };
  phone.channel.sendFrame(interrupt);
  expect(downlinks).toEqual([interrupt]);
  expect(phone.refusals).toEqual([]);
  uplink.stop();
});

test("a device removed during this run that is paired again within the grace is said hello to, binds, and is never refused", async () => {
  const host = await newIdentity();
  const a = await keypair(host);
  const b = await keypair(host);
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const uplink = uplinkWith(a.agent, feed, sched, [sock], {
    devices: [a.agent, b.agent],
  });
  uplink.start();
  sock.fireOpen();
  uplink.setDevices([b.agent]);

  // The user pairs A again: it says hello before `pair` writes the store.
  const phone = new FakePhone(a.phone, sock);
  phone.bind();
  expect(phone.refusals).toEqual([]);
  expect(sched.timers).toHaveLength(1);

  const helloAt = sock.sealed().length;
  uplink.setDevices([a.agent, b.agent]);
  const ackAt = sock.sealed().length;
  phone.read(sock.sealed().slice(helloAt, ackAt));
  phone.read(sock.sealed().slice(ackAt));
  expect(phone.channel.hasPeers).toBe(true);
  expect(sched.timers).toEqual([]);
  const interrupt: DownlinkCommand = { t: "interrupt", sessionId: "s1" };
  phone.channel.sendFrame(interrupt);
  expect(downlinks).toEqual([interrupt]);
  expect(phone.refusals).toEqual([]);
  uplink.stop();
});

test("lines on a bare machineId route or another machine's route reach no channel, and nobody is told", async () => {
  const { agent, phone } = await keypair();
  const { feed, downlinks } = makeFeed();
  const sched = new FakeScheduler();
  const sock = new FakeSocket();
  const diagnostics: AgentDiagnostic[] = [];
  const uplink = uplinkWith(agent, feed, sched, [sock], {
    diagnostic: (event) => diagnostics.push(event),
  });
  uplink.start();
  sock.fireOpen();
  const before = sock.sealed().length;
  // A web that predates devices says hello on the bare route; the same device
  // keys on another machine's route open nothing here either.
  for (const route of [machineId, deviceRoute("machine-b", phone.tag)]) {
    const stray = new SealedChannel(
      phone.keys,
      { send: (b) => sock.fireMessage(b), onBytes: () => {} },
      route,
      { role: "initiator" },
    );
    stray.hello();
  }
  expect(sock.sealed().slice(before)).toEqual([]);
  expect(sched.timers).toEqual([]);
  expect(downlinks).toEqual([]);
  expect(
    diagnostics.filter((event) => event.event === "client_frame_rejected"),
  ).toEqual([{ event: "client_frame_rejected", code: "unknown-route" }]);
  uplink.stop();
});

test("a question pushes every device its own sealed notice, and a device that saw it makes the others get the clear", async () => {
  const t = await twoDevices();
  t.phoneA.bind();
  t.phoneB.bind();
  const pushes = () =>
    t.sock.controls().filter((c) => AttentionMsg.safeParse(c).success);
  t.emit({
    t: "interaction",
    sessionId: "s1",
    id: "q1",
    payload: { kind: "ask", questions: [{ question: "Ship it?" }] },
  });
  await t.sock.until(() => pushes().length === 2);
  const question: NotifyNotice = {
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "",
    project: "",
    detail: "Ship it?",
  };
  expect(await pushesOn(t.sock, t.a.phone)).toEqual([question]);
  expect(await pushesOn(t.sock, t.b.phone)).toEqual([question]);

  // A had the session on screen: only B is sent the clear.
  t.phoneA.channel.sendFrame({ t: "noticeSeen", sessionId: "s1" });
  await t.sock.until(() => pushes().length === 3);
  expect(await pushesOn(t.sock, t.a.phone)).toEqual([question]);
  expect(await pushesOn(t.sock, t.b.phone)).toEqual([
    question,
    { kind: "clear", sessionId: "s1" },
  ]);
  t.uplink.stop();
});
