import { expect, test } from "bun:test";
import {
  type SessionKeys,
  clientSessionKeys,
  newIdentity,
  serverSessionKeys,
} from "@omp-remote/crypto";
import type {
  ControlFrame,
  Scheduler,
  SealedFrame,
  SessionMeta,
} from "@omp-remote/protocol";
import {
  CONTROL_HOLD_MS,
  type ClientSocket,
  INTERRUPT_HOLD_MS,
  PhoneClient,
  type PhoneClientOptions,
  type RelayState,
  type SignOutReason,
} from "../src/core/client";
import { resendPrompt } from "../src/core/resend";
import type { TokenRenewal } from "../src/core/session-check";
import { AppStore } from "../src/core/store";
import { DEVICE } from "./fixtures/device";
import { FakeAgent } from "./fixtures/fake-agent";

const meta: SessionMeta = {
  id: "s1",
  cwd: "/secret/project",
  project: "project",
  model: "m",
  title: "T",
  pid: 3,
  startedAt: 0,
};

/** A scheduler double whose timers/intervals are fired manually. */
class FakeScheduler implements Scheduler {
  timers: (() => void)[] = [];
  intervals: (() => void)[] = [];
  setTimer(fn: () => void): () => void {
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
  tick(): void {
    for (const fn of [...this.intervals]) fn();
  }
}

/** A ClientSocket double with manual open/close/message and observable sends. */
class FakeSocket implements ClientSocket {
  readonly sent: string[] = [];
  /** Whether the client closed this socket itself. */
  closedByClient = false;
  #onMessage: ((raw: string) => void) | undefined;
  #onOpen: (() => void) | undefined;
  #onClose: ((code: number, reason?: string) => void) | undefined;
  send(raw: string): void {
    this.sent.push(raw);
  }
  onMessage(cb: (raw: string) => void): void {
    this.#onMessage = cb;
  }
  onOpen(cb: () => void): void {
    this.#onOpen = cb;
  }
  onClose(cb: (code: number, reason?: string) => void): void {
    this.#onClose = cb;
  }
  close(): void {
    this.closedByClient = true;
    this.#onClose?.(1000, "");
  }
  fireOpen(): void {
    this.#onOpen?.();
  }
  /**
   * The connection drops; 1006 is the browser's code for an abnormal close, and
   * the reason is whatever the relay gave with a close it chose.
   */
  fireClose(code = 1006, reason = ""): void {
    this.#onClose?.(code, reason);
  }
  deliver(raw: string): void {
    this.#onMessage?.(raw);
  }
  attaches(): string[] {
    const out: string[] = [];
    for (const raw of this.sent) {
      const j: unknown = JSON.parse(
        raw.startsWith("{") && raw.includes('"type"') ? raw : "null",
      );
      if (
        typeof j === "object" &&
        j !== null &&
        "type" in j &&
        j.type === "attach" &&
        "machineId" in j
      )
        out.push(String(j.machineId));
    }
    return out;
  }
  pingCount(): number {
    let n = 0;
    for (const raw of this.sent) {
      if (!raw.includes('"ping"')) continue;
      const j: unknown = JSON.parse(raw);
      if (
        typeof j === "object" &&
        j !== null &&
        "type" in j &&
        j.type === "ping"
      )
        n += 1;
    }
    return n;
  }
}

async function pair(): Promise<{ phone: SessionKeys; agent: SessionKeys }> {
  const phoneId = await newIdentity();
  const agentId = await newIdentity();
  return {
    phone: await clientSessionKeys(phoneId, agentId.publicKey),
    agent: await serverSessionKeys(agentId, phoneId.publicKey),
  };
}

test("after the socket drops the client reconnects, re-attaches and re-syncs", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0 },
  );
  client.start();
  first.fireOpen();
  expect(first.attaches()).toEqual(["m1"]);
  // The agent acks the hello: the channel is bound to it, and syncs.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(first);
  m1.relay();
  expect(m1.frames).toEqual([{ t: "sync", id: expect.any(String) }]);

  // Drop the socket: a reconnect is scheduled but no new socket yet.
  first.fireClose();
  expect(i).toBe(1);

  // Fire the reconnect timer → a fresh socket is dialled and, on open,
  // re-attaches and says hello again; the agent's ack pulls a fresh sync.
  sched.fireTimers();
  expect(i).toBe(2);
  second.fireOpen();
  expect(second.attaches()).toEqual(["m1"]);
  m1.connect(second);
  m1.relay();
  expect(m1.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    { t: "sync", id: expect.any(String) },
  ]);

  // A snapshot over the RECONNECTED socket lands in the tree — proving the
  // persistent channel still decodes on the new transport.
  second.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");
});

test("a control frame sent while disconnected is flushed on reconnect after the attach", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0 },
  );
  client.start();
  first.fireOpen();
  // The agent acks the hello, so the channel seals straight to it from now on.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(first);
  m1.relay();
  first.fireClose(); // now disconnected

  // The user sends a prompt while offline; it seals into the outbound queue.
  const prompt: SealedFrame = {
    t: "prompt",
    sessionId: "s1",
    text: "hi",
    mode: "steer",
  };
  client.channelFor("m1")?.sendFrame(prompt);
  expect(second.sent.length).toBe(0); // nothing sent yet

  sched.fireTimers();
  second.fireOpen(); // attach, then flush the buffered prompt, then hello

  // The aggregator drops envelopes for a route this socket has not attached, so
  // the buffered prompt must follow the route's attach, as every sealed line does.
  const attachAt = second.sent.findIndex((l) => l.includes('"attach"'));
  const firstSealedAt = second.sent.findIndex((l) => l.includes('"route"'));
  expect(attachAt).toBeGreaterThanOrEqual(0);
  expect(firstSealedAt).toBeGreaterThan(attachAt);
  // The agent opens the buffered prompt, then the sync the new hello's ack pulls.
  m1.connect(second);
  m1.relay();
  expect(m1.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    prompt,
    { t: "sync", id: expect.any(String) },
  ]);
});

test("outbound queue overflow drops the OLDEST buffered line", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0, maxQueue: 2 },
  );
  client.start();
  first.fireOpen();
  // The agent acks the hello, so what the channel sends offline is sealed into
  // the client's outbound queue.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(first);
  m1.relay();
  first.fireClose();

  const ch = client.channelFor("m1");
  ch?.sendFrame({ t: "prompt", sessionId: "s1", text: "a", mode: "steer" });
  ch?.sendFrame({ t: "prompt", sessionId: "s1", text: "b", mode: "steer" });
  ch?.sendFrame({ t: "prompt", sessionId: "s1", text: "c", mode: "steer" }); // evicts "a"

  sched.fireTimers();
  second.fireOpen();

  m1.connect(second);
  m1.relay();
  const prompts = m1.frames.flatMap((f) => (f.t === "prompt" ? [f.text] : []));
  expect(prompts).toEqual(["b", "c"]); // "a" dropped
});

test("keepalive pings while connected and stops after close and stop()", async () => {
  const { phone } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const sockets = [new FakeSocket(), new FakeSocket()];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 1000 },
  );
  client.start();
  sockets[0]?.fireOpen();
  sched.tick();
  expect(sockets[0]?.pingCount()).toBe(1);

  // On close the interval is cleared — a tick emits nothing on the dead socket.
  sockets[0]?.fireClose();
  sched.tick();
  expect(sockets[0]?.pingCount()).toBe(1);

  // After a stop no reconnect timer survives to dial again.
  client.stop();
  sched.fireTimers();
  expect(i).toBe(1);
});

test("a stale socket's inbound line after reconnect is ignored", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0 },
  );
  client.start();
  first.fireOpen();
  // The agent acks the hello: the channel opens what this agent seals.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(first);
  m1.relay();
  first.fireClose();
  sched.fireTimers();
  second.fireOpen(); // socket #2 is the live generation

  // A snapshot arriving late on the dead socket #1 must not mutate the store.
  first.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects ?? []).toEqual([]);

  // The live socket still applies a snapshot.
  second.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");
});

test("wake() forces a fresh reconnect and resync without waiting for a close", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const first = new FakeSocket();
  const second = new FakeSocket();
  const sockets = [first, second];
  let i = 0;
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0 },
  );
  client.start();
  first.fireOpen();
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(first);
  m1.relay();
  expect(i).toBe(1);

  // Half-open: the server is gone but no close ever fires. wake() must dial a
  // fresh socket immediately — not wait for a close or a backoff timer.
  client.wake();
  expect(i).toBe(2);
  second.fireOpen();
  expect(second.attaches()).toEqual(["m1"]);
  // The fresh socket says hello again, and the agent's ack pulls a resync.
  m1.connect(second);
  m1.relay();
  expect(m1.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    { t: "sync", id: expect.any(String) },
  ]);

  // A late frame on the orphaned socket #0 is ignored; the fresh socket drives.
  first.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree().length).toBe(0);
  second.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");

  // The orphaned socket's own close must not schedule a competing reconnect.
  first.fireClose();
  sched.fireTimers();
  expect(i).toBe(2);
});

test("relayState tracks the relay link through drops, retries, wake() and stop(), reporting each change once", async () => {
  const { phone } = await pair();
  const sched = new FakeScheduler();
  const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
  let i = 0;
  const reported: RelayState[] = [];
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    new AppStore(),
    {
      scheduler: sched,
      keepaliveMs: 0,
      onRelayState: (state) => reported.push(state),
    },
  );
  expect(client.relayState).toBe("offline");
  client.start();
  expect(client.relayState).toBe("connecting");
  sockets[0]?.fireOpen();
  expect(client.relayState).toBe("connected");

  // Dropped: offline until the retry dials.
  sockets[0]?.fireClose();
  expect(client.relayState).toBe("offline");
  sched.fireTimers();
  expect(client.relayState).toBe("connecting");
  sockets[1]?.fireOpen();

  // wake() redials at once; stop() leaves it down for good.
  client.wake();
  expect(client.relayState).toBe("connecting");
  sockets[2]?.fireOpen();
  client.stop();
  expect(client.relayState).toBe("offline");
  expect(reported).toEqual([
    "connecting",
    "connected",
    "offline",
    "connecting",
    "connected",
    "connecting",
    "connected",
    "offline",
  ]);
});

test("when the relay ends this sign-in (close 4401) the client stops for good and reports it once, as revoked", async () => {
  const { phone } = await pair();
  const sched = new FakeScheduler();
  const sockets = [new FakeSocket(), new FakeSocket()];
  let i = 0;
  const signedOut: SignOutReason[] = [];
  const client = new PhoneClient(
    () => {
      const s = sockets[i];
      if (!s) throw new Error("no socket");
      i += 1;
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    new AppStore(),
    {
      scheduler: sched,
      keepaliveMs: 0,
      onSignedOut: (reason) => signedOut.push(reason),
    },
  );
  client.start();
  sockets[0]?.fireOpen();

  sockets[0]?.fireClose(4401);
  expect(signedOut).toEqual(["revoked"]);
  expect(client.relayState).toBe("offline");
  // The relay refuses this token from now on: neither the backoff timer nor a
  // resume from the background dials it again.
  sched.fireTimers();
  client.wake();
  expect(i).toBe(1);
  expect(signedOut).toEqual(["revoked"]);
});

test("a relay that closes every new socket at once (1013) meets a growing backoff, reset only once a link stays up", async () => {
  const { phone } = await pair();
  const delays: number[] = [];
  const sched = new FakeScheduler();
  const setTimer = sched.setTimer.bind(sched);
  sched.setTimer = (fn: () => void, ms?: number) => {
    delays.push(ms ?? -1);
    return setTimer(fn);
  };
  const sockets: FakeSocket[] = [];
  const client = new PhoneClient(
    () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    new AppStore(),
    {
      scheduler: sched,
      keepaliveMs: 30_000,
      backoff: { baseMs: 100, maxMs: 10_000, factor: 2 },
      random: () => 0,
      dialTimeoutMs: 0,
    },
  );
  client.start();
  // Three sockets in a row open and are closed for backpressure straight away.
  for (let n = 0; n < 3; n++) {
    sockets.at(-1)?.fireOpen();
    sockets.at(-1)?.fireClose(1013);
    sched.fireTimers();
  }
  expect(delays).toEqual([50, 100, 200]);
  // This one stays up for a keepalive interval: the next drop starts over.
  sockets.at(-1)?.fireOpen();
  sched.tick();
  sockets.at(-1)?.fireClose(1013);
  expect(delays.at(-1)).toBe(50);
});

type SessionStatus = "valid" | "invalid" | "unknown";

/** A client under test, with what it has reported so far. */
interface Harness {
  client: PhoneClient;
  sched: FakeScheduler;
  /** Every socket the client dialled, in order. */
  sockets: FakeSocket[];
  signedOut: SignOutReason[];
  reported: RelayState[];
  store: AppStore;
  /** The paired machine's side of the keys, for its `FakeAgent`. */
  agentKeys: SessionKeys;
}

/**
 * A client paired with one machine, dialling a fresh `FakeSocket` each time,
 * on a `FakeScheduler` with a keepalive; `opts` override the defaults.
 */
async function harness(opts: PhoneClientOptions = {}): Promise<Harness> {
  const { phone, agent } = await pair();
  const sched = new FakeScheduler();
  const sockets: FakeSocket[] = [];
  const signedOut: SignOutReason[] = [];
  const reported: RelayState[] = [];
  const store = new AppStore();
  const client = new PhoneClient(
    () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    {
      scheduler: sched,
      keepaliveMs: 1000,
      dialTimeoutMs: 0,
      onSignedOut: (reason) => signedOut.push(reason),
      onRelayState: (state) => reported.push(state),
      ...opts,
    },
  );
  return {
    client,
    sched,
    sockets,
    signedOut,
    reported,
    store,
    agentKeys: agent,
  };
}

/** The relay refuses the next dial's upgrade: the socket closes, never opens. */
function refuse(h: Harness): void {
  h.sockets.at(-1)?.fireClose();
  h.sched.fireTimers();
}

test("a session token past its expiry is never dialled, at start or on a backoff retry: the client signs out as expired", async () => {
  // Expired at start (the expiry instant itself counts): nothing is dialled.
  const early = await harness({ tokenExpiresAt: 5_000, now: () => 5_000 });
  early.client.start();
  expect(early.sockets).toHaveLength(0);
  expect(early.signedOut).toEqual(["expired"]);
  expect(early.reported).toEqual([]);
  early.client.wake();
  expect(early.sockets).toHaveLength(0);

  // Expired while waiting out the backoff after a drop: the retry dials nothing.
  let clock = 1_000;
  const late = await harness({ tokenExpiresAt: 2_000, now: () => clock });
  late.client.start();
  late.sockets[0]?.fireOpen();
  late.sockets[0]?.fireClose();
  clock = 2_000;
  late.sched.fireTimers();
  expect(late.sockets).toHaveLength(1);
  expect(late.signedOut).toEqual(["expired"]);
  expect(late.client.relayState).toBe("offline");
});

test("a token that runs out while connected ends the sign-in at the next keepalive tick", async () => {
  let clock = 1_000;
  const h = await harness({ tokenExpiresAt: 2_000, now: () => clock });
  h.client.start();
  const socket = h.sockets[0];
  socket?.fireOpen();
  h.sched.tick();
  expect(socket?.pingCount()).toBe(1);
  expect(h.signedOut).toEqual([]);

  clock = 2_000;
  h.sched.tick();
  expect(h.signedOut).toEqual(["expired"]);
  expect(socket?.pingCount()).toBe(1);
  expect(socket?.closedByClient).toBe(true);
  expect(h.client.relayState).toBe("offline");
  // Every timer went with it: no keepalive, no pong deadline, no redial.
  expect(h.sched.intervals).toHaveLength(0);
  expect(h.sched.timers).toHaveLength(0);
  h.client.wake();
  expect(h.sockets).toHaveLength(1);
  expect(h.signedOut).toEqual(["expired"]);
});

test("a 4401 close that says the token expired signs out as expired; one that says signed out, or nothing, as revoked", async () => {
  for (const [reason, expected] of [
    ["expired", "expired"],
    ["signed out", "revoked"],
    ["", "revoked"],
  ] as const) {
    const h = await harness();
    h.client.start();
    h.sockets[0]?.fireOpen();
    h.sockets[0]?.fireClose(4401, reason);
    expect({ reason, signedOut: h.signedOut }).toEqual({
      reason,
      signedOut: [expected],
    });
    expect(h.client.relayState).toBe("offline");
  }
});

/** The renewal requests a client has made, each waiting for the test's answer. */
interface Renewals {
  answers: PromiseWithResolvers<TokenRenewal>[];
  renewSession: () => Promise<TokenRenewal>;
}

function renewals(): Renewals {
  const answers: PromiseWithResolvers<TokenRenewal>[] = [];
  return {
    answers,
    renewSession: () => {
      const answer = Promise.withResolvers<TokenRenewal>();
      answers.push(answer);
      return answer.promise;
    },
  };
}

/** The lifetime of the token every renewal test starts from: issued at 0. */
const HOUR = 3_600_000;

test("a keepalive tick with less than half the token's lifetime left asks for a renewal, one at a time; the client then lives by the fresh token's expiry", async () => {
  let clock = 0;
  const { answers, renewSession } = renewals();
  const h = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => clock,
    renewSession,
  });
  h.client.start();
  h.sockets[0]?.fireOpen();

  // Half the hour or more left: nothing is asked.
  clock = HOUR / 2 - 1_000;
  h.sched.tick();
  expect(answers).toHaveLength(0);

  // Less than half left: asked, and not again while the answer is out.
  const renewedAt = HOUR / 2 + 1_000;
  clock = renewedAt;
  h.sched.tick();
  h.sched.tick();
  expect(answers).toHaveLength(1);

  // The fresh token runs a whole hour from the moment it was issued.
  answers[0]?.resolve({
    status: "renewed",
    issuedAt: renewedAt,
    expiresAt: renewedAt + HOUR,
  });
  await answers[0]?.promise;

  // The old token's expiry passes unnoticed: the link stays up on the fresh
  // one, which is only half spent and needs no renewal yet.
  clock = HOUR + 1_000;
  h.sched.tick();
  expect(h.signedOut).toEqual([]);
  expect(h.client.relayState).toBe("connected");
  expect(answers).toHaveLength(1);

  // The fresh token's own expiry ends the sign-in, as the old one's would have.
  clock = renewedAt + HOUR;
  h.sched.tick();
  expect(h.signedOut).toEqual(["expired"]);
});

test("a 4401 'expired' close on a socket dialled with the old token, after a renewal landed, redials with the renewed token instead of signing out; one that still presents the expired token does sign out", async () => {
  let clock = 0;
  const { answers, renewSession } = renewals();
  const h = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => clock,
    renewSession,
  });
  // The dial that starts the renewal presents the old token.
  clock = HOUR * 0.75;
  h.client.start();
  expect(answers).toHaveLength(1);
  h.sockets[0]?.fireOpen();
  answers[0]?.resolve({
    status: "renewed",
    issuedAt: clock,
    expiresAt: clock + HOUR,
  });
  await answers[0]?.promise;

  // The old token lapses; the relay recheck closes the socket it opened.
  clock = HOUR + 1_000;
  h.sockets[0]?.fireClose(4401, "expired");
  expect(h.signedOut).toEqual([]);
  h.sched.fireTimers();
  expect(h.sockets).toHaveLength(2);

  // The redial presented the renewed token: the relay refusing it is final.
  h.sockets[1]?.fireOpen();
  h.sockets[1]?.fireClose(4401, "expired");
  expect(h.signedOut).toEqual(["expired"]);
});

test("a sign-in that is due is renewed on resume and on a redial, not only on a keepalive tick", async () => {
  const triggers: [string, (client: PhoneClient) => void][] = [
    ["resume", (client) => client.probe()],
    ["redial", (client) => client.wake()],
  ];
  for (const [name, trigger] of triggers) {
    let clock = 0;
    const { answers, renewSession } = renewals();
    const h = await harness({
      tokenIssuedAt: 0,
      tokenExpiresAt: HOUR,
      now: () => clock,
      renewSession,
    });
    h.client.start();
    h.sockets[0]?.fireOpen();
    expect(answers).toHaveLength(0); // a fresh token is not due

    clock = HOUR * 0.75; // the page sat in the background past half
    trigger(h.client);
    expect({ name, requests: answers.length }).toEqual({ name, requests: 1 });
  }
});

test("a token already past half its lifetime when the client starts is renewed at the first dial, which does not wait for the answer", async () => {
  const { answers, renewSession } = renewals();
  const h = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => HOUR * 0.75,
    renewSession,
  });
  h.client.start();
  expect(answers).toHaveLength(1);
  expect(h.sockets).toHaveLength(1);
});

test("a renewal that gets no answer is asked again at the next check; one the relay predates is never asked again", async () => {
  let clock = 0;
  const { answers, renewSession } = renewals();
  const h = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => clock,
    renewSession,
  });
  h.client.start();
  h.sockets[0]?.fireOpen();
  clock = HOUR * 0.75;

  // The relay or the network failed: the token still stands, so the next tick
  // asks again, whether the request answered "unknown" or threw.
  h.sched.tick();
  answers[0]?.resolve({ status: "unknown" });
  await answers[0]?.promise;
  h.sched.tick();
  expect(answers).toHaveLength(2);
  answers[1]?.reject(new Error("offline"));
  await answers[1]?.promise.catch(() => {});
  h.sched.tick();
  expect(answers).toHaveLength(3);
  expect(h.signedOut).toEqual([]);

  // A relay without the route (404, 405) is asked no more, by any check.
  answers[2]?.resolve({ status: "unsupported" });
  await answers[2]?.promise;
  h.sched.tick();
  h.client.probe();
  h.client.wake();
  expect(answers).toHaveLength(3);
  expect(h.signedOut).toEqual([]);
});

test("a renewal the relay refuses ends the sign-in as expired; one answered after the client stopped changes nothing", async () => {
  let clock = 0;
  const refused = renewals();
  const h = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => clock,
    renewSession: refused.renewSession,
  });
  h.client.start();
  h.sockets[0]?.fireOpen();
  clock = HOUR * 0.75;
  h.sched.tick();
  refused.answers[0]?.resolve({ status: "invalid" });
  await refused.answers[0]?.promise;
  expect(h.signedOut).toEqual(["expired"]);
  expect(h.sockets[0]?.closedByClient).toBe(true);
  expect(h.client.relayState).toBe("offline");

  // The same answer after the app stopped the client (a rebuild, a sign-out)
  // is not the client's to act on.
  const late = renewals();
  const stopped = await harness({
    tokenIssuedAt: 0,
    tokenExpiresAt: HOUR,
    now: () => clock,
    renewSession: late.renewSession,
  });
  stopped.client.start();
  stopped.sockets[0]?.fireOpen();
  stopped.sched.tick();
  stopped.client.stop();
  late.answers[0]?.resolve({ status: "invalid" });
  await late.answers[0]?.promise;
  expect(stopped.signedOut).toEqual([]);
});

test("two dials in a row that never open ask the relay about the token once; 'invalid' signs out as expired", async () => {
  const answer = Promise.withResolvers<SessionStatus>();
  let checks = 0;
  const h = await harness({
    checkSession: () => {
      checks += 1;
      return answer.promise;
    },
  });
  h.client.start();
  refuse(h);
  expect(checks).toBe(0);
  refuse(h);
  expect(checks).toBe(1);
  // The backoff keeps dialling while the answer is out, and a third refused
  // dial in the same run does not ask again.
  refuse(h);
  expect(h.sockets).toHaveLength(4);
  expect(checks).toBe(1);

  answer.resolve("invalid");
  // The client's handler was registered first, so it has run by now.
  await answer.promise;
  expect(h.signedOut).toEqual(["expired"]);
  expect(h.sockets[3]?.closedByClient).toBe(true);
  expect(h.client.relayState).toBe("offline");
  h.sched.fireTimers();
  expect(h.sockets).toHaveLength(4);
});

test("a check that answers 'unknown', or fails, leaves the client reconnecting; it asks again at each refused dial whose backoff is at its cap, one at a time", async () => {
  const answers: PromiseWithResolvers<SessionStatus>[] = [];
  const h = await harness({
    checkSession: () => {
      const answer = Promise.withResolvers<SessionStatus>();
      answers.push(answer);
      return answer.promise;
    },
  });
  h.client.start();
  refuse(h);
  refuse(h);
  expect(answers).toHaveLength(1);
  answers[0]?.resolve("unknown");
  await answers[0]?.promise;
  // Still dialling; while the wait grows (2 s, then 4 s) nothing more is asked.
  refuse(h);
  refuse(h);
  expect(h.sockets).toHaveLength(5);
  expect(answers).toHaveLength(1);

  // The wait reaches its cap (8 s): the relay is asked again at each refused
  // dial, though never while a check is out.
  refuse(h);
  expect(answers).toHaveLength(2);
  refuse(h);
  expect(answers).toHaveLength(2);
  answers[1]?.reject(new Error("network down"));
  await answers[1]?.promise.catch(() => {});
  refuse(h);
  expect(answers).toHaveLength(3);
  answers[2]?.resolve("unknown");
  await answers[2]?.promise;
  expect(h.signedOut).toEqual([]);
  expect(h.client.relayState).toBe("connecting");

  // A socket that opens ends the run; the next run asks on its second refusal.
  const opened = h.sockets.at(-1);
  opened?.fireOpen();
  opened?.fireClose();
  h.sched.fireTimers();
  refuse(h);
  expect(answers).toHaveLength(3);
  refuse(h);
  expect(answers).toHaveLength(4);
  // A relay that answers at last that it no longer accepts the token ends
  // the sign-in.
  answers[3]?.resolve("invalid");
  await answers[3]?.promise;
  expect(h.signedOut).toEqual(["expired"]);
});

test("a check answering 'invalid' after its run ended is ignored: a socket opened, or the client woke or stopped", async () => {
  const endings: Record<string, (h: Harness) => void> = {
    "a socket opened": (h) => h.sockets.at(-1)?.fireOpen(),
    "the client woke": (h) => h.client.wake(),
    "the client stopped": (h) => h.client.stop(),
  };
  for (const [ending, end] of Object.entries(endings)) {
    const answer = Promise.withResolvers<SessionStatus>();
    const h = await harness({ checkSession: () => answer.promise });
    h.client.start();
    refuse(h);
    refuse(h);
    end(h);
    const live = h.client.relayState;
    answer.resolve("invalid");
    await answer.promise;
    expect({ ending, signedOut: h.signedOut }).toEqual({
      ending,
      signedOut: [],
    });
    // Nothing changed: an open or fresh dial is not torn down.
    expect({ ending, relay: h.client.relayState }).toEqual({
      ending,
      relay: live,
    });
  }
});

test("a ping no line answers within the pong deadline drops the socket and redials at once", async () => {
  const h = await harness({ pongTimeoutMs: 5_000 });
  h.client.start();
  const dead = h.sockets[0];
  dead?.fireOpen();
  h.sched.tick();
  expect(dead?.pingCount()).toBe(1);
  expect(h.sched.timers).toHaveLength(1);

  // No line came back in time: the socket is half-open.
  h.sched.fireTimers();
  expect(dead?.closedByClient).toBe(true);
  expect(h.sockets).toHaveLength(2);
  expect(h.client.relayState).toBe("connecting");
  expect(h.reported).toEqual(["connecting", "connected", "connecting"]);
  // The orphaned socket's late close schedules nothing, and it is not pinged.
  dead?.fireClose();
  expect(h.sched.timers).toHaveLength(0);
  h.sched.tick();
  expect(dead?.pingCount()).toBe(1);

  // A redial that fails backs off as usual; the retry re-attaches.
  h.sockets[1]?.fireClose();
  expect(h.client.relayState).toBe("offline");
  expect(h.sched.timers).toHaveLength(1);
  h.sched.fireTimers();
  h.sockets[2]?.fireOpen();
  expect(h.sockets[2]?.attaches()).toEqual(["m1"]);
  expect(h.client.relayState).toBe("connected");
});

test("any line disarms the pong deadline; a close, wake() or stop() cancels it, and 0 turns the watchdog off", async () => {
  const h = await harness();
  h.client.start();
  const socket = h.sockets[0];
  socket?.fireOpen();
  h.sched.tick();
  expect(h.sched.timers).toHaveLength(1);
  socket?.deliver(JSON.stringify({ type: "pong" }));
  expect(h.sched.timers).toHaveLength(0);
  // Not only a pong: any line proves the socket alive, even one it ignores.
  for (const line of [
    JSON.stringify({ type: "machines", machineIds: ["m1"] }),
    "not json",
  ]) {
    h.sched.tick();
    socket?.deliver(line);
    expect(h.sched.timers).toHaveLength(0);
  }
  expect(h.sockets).toHaveLength(1);
  expect(h.client.relayState).toBe("connected");

  // A drop leaves only the reconnect timer.
  h.sched.tick();
  socket?.fireClose();
  expect(h.sched.timers).toHaveLength(1);
  h.sched.fireTimers();
  expect(h.sockets).toHaveLength(2);
  // wake() redials at once, so nothing is left pending.
  h.sockets[1]?.fireOpen();
  h.sched.tick();
  h.client.wake();
  expect(h.sched.timers).toHaveLength(0);
  // stop() leaves no timer and no interval.
  h.sockets[2]?.fireOpen();
  h.sched.tick();
  h.client.stop();
  expect(h.sched.timers).toHaveLength(0);
  expect(h.sched.intervals).toHaveLength(0);

  const off = await harness({ pongTimeoutMs: 0 });
  off.client.start();
  off.sockets[0]?.fireOpen();
  off.sched.tick();
  expect(off.sockets[0]?.pingCount()).toBe(1);
  expect(off.sched.timers).toHaveLength(0);
});

test("a dial that never opens is dropped at the dial deadline and retried on the backoff; its late close changes nothing", async () => {
  const h = await harness({ dialTimeoutMs: 8_000 });
  h.client.start();
  const hung = h.sockets[0];
  expect(h.client.relayState).toBe("connecting");
  // The dial deadline passes with the socket neither open nor closed.
  h.sched.fireTimers();
  expect(hung?.closedByClient).toBe(true);
  expect(h.client.relayState).toBe("offline");
  expect(h.sched.timers).toHaveLength(1);
  hung?.fireClose();
  expect(h.sched.timers).toHaveLength(1);
  // The retry opens in time: its deadline is dropped with nothing left pending.
  h.sched.fireTimers();
  h.sockets[1]?.fireOpen();
  expect(h.client.relayState).toBe("connected");
  expect(h.sched.timers).toHaveLength(0);
});

test("probe() keeps a link the relay pongs; a link with no pong in time, or none at all, redials at once", async () => {
  const h = await harness({ probeTimeoutMs: 3_000 });
  h.client.start();
  const socket = h.sockets[0];
  socket?.fireOpen();
  h.client.probe();
  expect(socket?.pingCount()).toBe(1);
  // A line the browser queued while the tab was frozen proves nothing.
  socket?.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));
  expect(h.sched.timers).toHaveLength(1);
  socket?.deliver(JSON.stringify({ type: "pong" }));
  expect(h.sched.timers).toHaveLength(0);
  expect(h.sockets).toHaveLength(1);

  // No pong this time: the socket is dropped and a new one dialled.
  h.client.probe();
  h.sched.fireTimers();
  expect(socket?.closedByClient).toBe(true);
  expect(h.sockets).toHaveLength(2);

  // Down and waiting out the backoff: probe() dials without waiting.
  h.sockets[1]?.fireClose();
  expect(h.sched.timers).toHaveLength(1);
  h.client.probe();
  expect(h.sockets).toHaveLength(3);
  expect(h.sched.timers).toHaveLength(0);
});

test("a resume probe holds each listed machine as syncing until its pong; with no pong, until the redial's resync lands", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const sockets: FakeSocket[] = [];
  const client = new PhoneClient(
    () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0, dialTimeoutMs: 0 },
  );
  const syncing = () => store.tree().map((m) => m.syncing === true);
  const m1 = new FakeAgent(agent, "m1");
  client.start();
  const first = sockets[0];
  if (!first) throw new Error("no socket dialled");
  first.fireOpen();
  // Listed by the relay, its list not in yet: syncing, not "0 sessions".
  first.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));
  expect(syncing()).toEqual([true]);
  m1.connect(first);
  m1.relay();
  first.deliver(m1.seal({ t: "sessions", sessions: [] }));
  expect(syncing()).toEqual([false]);

  // Back from the background: the list is in doubt until the relay pongs.
  client.probe();
  expect(syncing()).toEqual([true]);
  first.deliver(JSON.stringify({ type: "pong" }));
  expect(syncing()).toEqual([false]);

  // A dead socket never pongs: the probe redials, and only the new socket's
  // resync brings the list back. A pong there answers no probe.
  client.probe();
  sched.fireTimers();
  const second = sockets[1];
  if (!second) throw new Error("no redial");
  expect(syncing()).toEqual([true]);
  second.fireOpen();
  second.deliver(JSON.stringify({ type: "pong" }));
  expect(syncing()).toEqual([true]);
  m1.connect(second);
  m1.relay();
  second.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(syncing()).toEqual([false]);
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");
});

test("a socket that drops while open leaves every list syncing until its machine's next snapshot", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sched = new FakeScheduler();
  const sockets: FakeSocket[] = [];
  const client = new PhoneClient(
    () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
    { scheduler: sched, keepaliveMs: 0, dialTimeoutMs: 0 },
  );
  const m1 = new FakeAgent(agent, "m1");
  client.start();
  const first = sockets[0];
  if (!first) throw new Error("no socket dialled");
  first.fireOpen();
  m1.connect(first);
  m1.relay();
  first.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.syncing).toBeUndefined();

  first.fireClose();
  expect(store.tree()[0]?.syncing).toBe(true);
  sched.fireTimers();
  sockets[1]?.fireOpen();
  expect(store.tree()[0]?.syncing).toBe(true);
  const second = sockets[1];
  if (!second) throw new Error("no redial");
  m1.connect(second);
  m1.relay();
  second.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.syncing).toBeUndefined();
});

test("probe() redials at once a dial left pending from before the page was hidden, and leaves a fresh one to open", async () => {
  let clock = 0;
  const h = await harness({
    now: () => clock,
    dialTimeoutMs: 8_000,
    probeTimeoutMs: 3_000,
  });
  h.client.start();
  // Hidden mid-dial; back a minute later with that dial still pending.
  clock = 60_000;
  h.client.probe();
  expect(h.sockets[0]?.closedByClient).toBe(true);
  expect(h.sockets).toHaveLength(2);
  // Only the new dial's deadline is pending: no backoff wait first.
  expect(h.sched.timers).toHaveLength(1);

  // A dial just begun (the network came back first) is left to open.
  h.client.probe();
  expect(h.sockets).toHaveLength(2);
  h.sockets[1]?.fireOpen();
  expect(h.client.relayState).toBe("connected");
});

test("wake() starts the backoff over, so a retry after it waits the shortest delay", async () => {
  const h = await harness({
    random: () => 0,
    backoff: { baseMs: 100, maxMs: 10_000, factor: 2 },
  });
  const delays: number[] = [];
  const setTimer = h.sched.setTimer.bind(h.sched);
  h.sched.setTimer = (fn: () => void, ms?: number) => {
    delays.push(ms ?? -1);
    return setTimer(fn);
  };
  h.client.start();
  refuse(h);
  refuse(h);
  h.sockets.at(-1)?.fireClose();
  expect(delays).toEqual([50, 100, 200]);
  h.client.wake();
  h.sockets.at(-1)?.fireClose();
  expect(delays.at(-1)).toBe(50);
});

/** A clock the test moves by hand; the client reads it as `now`. */
interface Clock {
  now: number;
}

/** A harness whose first socket is open and acked by the machine's agent. */
interface Acked extends Harness {
  agent: FakeAgent;
  first: FakeSocket;
}

/** `harness` on `clock`, its first socket open and acked by the agent. */
async function acked(clock: Clock): Promise<Acked> {
  const h = await harness({ now: () => clock.now });
  const agent = new FakeAgent(h.agentKeys, "m1");
  h.client.start();
  const first = h.sockets[0];
  if (!first) throw new Error("no socket dialled");
  first.fireOpen();
  agent.connect(first);
  agent.relay();
  return { ...h, agent, first };
}

/** Each line's kind: a sealed envelope's (`h` hello, `d` frame), else a clear control's type. */
function kinds(lines: readonly string[]): string[] {
  return lines.map((raw) => {
    const j: unknown = JSON.parse(raw);
    if (typeof j !== "object" || j === null) return "?";
    if ("k" in j) return String(j.k);
    return "type" in j ? String(j.type) : "?";
  });
}

/** The sync an ack pulls, whatever its id. */
const SYNC: SealedFrame = { t: "sync", id: expect.any(String) };
const steer: ControlFrame = {
  t: "prompt",
  sessionId: "s1",
  text: "check the tests first",
  mode: "steer",
  clientId: "c1",
};
const followUp: ControlFrame = {
  t: "prompt",
  sessionId: "s1",
  text: "then commit",
  mode: "followUp",
  clientId: "c2",
};
const stop: ControlFrame = { t: "interrupt", sessionId: "s1" };

test("over a live link a control frame goes at once", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  // Well within a keepalive interval plus the pong deadline of the ack.
  clock.now += 5_000;
  const before = h.first.sent.length;
  const delivery = h.client.sendControl("m1", steer);
  // On the wire at once: the sealed steer, and no hello asking for an ack.
  expect(kinds(h.first.sent.slice(before))).toEqual(["d"]);
  expect(await delivery).toBe(true);
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, steer]);
});

test("a steer sent on a socket gone silent is held, then sent once, after the redial's ack, to the agent epoch it verified", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  // The tab froze past a keepalive and its pong deadline, so the relay may
  // have closed the socket unseen; the host-agent restarted meanwhile.
  clock.now += 60_000;
  const restarted = new FakeAgent(h.agentKeys, "m1");
  const before = h.first.sent.length;
  const delivery = h.client.sendControl("m1", steer);
  // Held: only a ping and a hello go into the doubtful socket.
  expect(kinds(h.first.sent.slice(before))).toEqual(["ping", "h"]);
  // No pong comes in time: the socket is dropped and a new one dialled.
  h.sched.fireTimers();
  const second = h.sockets[1];
  if (!second) throw new Error("no redial");
  second.fireOpen();
  restarted.connect(second);
  restarted.relay();
  // The restarted agent's ack sends the steer, sealed to its epoch, ahead of
  // the sync it pulls.
  expect(restarted.frames).toEqual([steer, SYNC]);
  expect(await delivery).toBe(true);
  // Later acks, on a later socket too, do not send it again.
  h.client.wake();
  const third = h.sockets[2];
  if (!third) throw new Error("no redial");
  third.fireOpen();
  restarted.connect(third);
  restarted.relay();
  expect(restarted.frames).toEqual([steer, SYNC, SYNC]);
});

test("frames held on a silent socket the relay still answers go on the agent's ack, in order, with no redial", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  clock.now += 60_000;
  const stopped = h.client.sendControl("m1", stop);
  // The relay pongs the probe, so the socket is alive; a frame sent now still
  // waits behind the one held.
  h.first.deliver(JSON.stringify({ type: "pong" }));
  const queued = h.client.sendControl("m1", followUp);
  // The hello the hold said draws the agent's ack on this socket: the same
  // epoch, so no second sync.
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, stop, followUp]);
  expect(await stopped).toBe(true);
  expect(await queued).toBe(true);
  h.sched.fireTimers();
  expect(h.sockets).toHaveLength(1);
});

test("a prompt held past its time is dropped unsent, and its echo shows as not delivered", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  // The link drops, and the redial never opens.
  h.first.fireClose();
  const delivery = h.client.sendControl("m1", steer);
  h.store.addPendingPrompt("s1", "check the tests first", "steer", "c1");
  // Held, the link redials at once rather than waiting out the backoff.
  expect(h.sockets).toHaveLength(2);
  clock.now += CONTROL_HOLD_MS;
  h.sched.fireTimers();
  expect(await delivery).toBe(false);
  const entries = h.store.transcriptFor("s1")?.entries ?? [];
  const echo = entries.flatMap((e) =>
    e.kind === "message" && e.clientId === "c1"
      ? [{ pending: e.pending, failed: e.failed }]
      : [],
  );
  expect(echo).toEqual([{ pending: undefined, failed: true }]);
  // The link comes back: the dropped prompt is never sent late.
  const second = h.sockets[1];
  if (!second) throw new Error("no redial");
  second.fireOpen();
  h.agent.connect(second);
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, SYNC]);
});

test("a prompt dropped at its hold's end, resent once the link is back, reaches the agent once under its first clientId and settles one bubble", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  h.first.fireClose();
  const delivery = h.client.sendControl("m1", steer);
  h.store.addPendingPrompt("s1", "check the tests first", "steer", "c1");
  clock.now += CONTROL_HOLD_MS;
  h.sched.fireTimers();
  expect(await delivery).toBe(false);
  const second = h.sockets[1];
  if (!second) throw new Error("no redial");
  second.fireOpen();
  h.agent.connect(second);
  h.agent.relay();

  let resent: Promise<boolean> | undefined;
  const outcome = await resendPrompt(
    {
      store: h.store,
      upload: async () => "never",
      send: (frame) => {
        resent = h.client.sendControl("m1", frame);
        return resent !== undefined;
      },
      confirmWithoutPhotos: async () => true,
    },
    "s1",
    "c1",
  );
  expect(outcome).toBe("sent");
  expect(await resent).toBe(true);
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, SYNC, steer]);
  const bubbles = () =>
    (h.store.transcriptFor("s1")?.entries ?? []).flatMap((e) =>
      e.kind === "message" && e.role === "user"
        ? [{ msgId: e.msgId, pending: e.pending, failed: e.failed }]
        : [],
    );
  expect(bubbles()).toEqual([
    { msgId: expect.any(String), pending: "steer", failed: undefined },
  ]);
  // omp takes it in: the host's echo confirms the same bubble.
  second.deliver(
    h.agent.seal({
      t: "msg",
      sessionId: "s1",
      phase: "end",
      msgId: "u1",
      role: "user",
      text: "check the tests first",
      clientId: "c1",
    }),
  );
  expect(bubbles()).toEqual([
    { msgId: "u1", pending: undefined, failed: undefined },
  ]);
});

test("an interrupt held past its time is not sent late when the link returns; a prompt held as long still is", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  clock.now += 60_000;
  const stopped = h.client.sendControl("m1", stop);
  const queued = h.client.sendControl("m1", followUp);
  // The tab froze again before any timer ran, and is back past the
  // interrupt's time: sent now, it could stop a turn begun since.
  clock.now += INTERRUPT_HOLD_MS;
  h.client.wake();
  const second = h.sockets[1];
  if (!second) throw new Error("no redial");
  second.fireOpen();
  h.agent.connect(second);
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, followUp, SYNC]);
  expect(await stopped).toBe(false);
  expect(await queued).toBe(true);
});

test("a frame held while its machine's agent is away goes once the relay lists the machine again", async () => {
  const clock = { now: 0 };
  const h = await acked(clock);
  // The relay restarts. The phone is back first, so the relay drops its hello
  // to the machine, and a steer waits for an ack.
  h.first.fireClose();
  h.sched.fireTimers();
  const second = h.sockets[1];
  if (!second) throw new Error("no redial");
  second.fireOpen();
  const delivery = h.client.sendControl("m1", steer);
  h.agent.connect(second);
  h.agent.dropSent();
  // The agent registers again, and the relay lists the machine.
  second.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));
  h.agent.relay();
  expect(h.agent.frames).toEqual([SYNC, steer, SYNC]);
  expect(await delivery).toBe(true);
});
