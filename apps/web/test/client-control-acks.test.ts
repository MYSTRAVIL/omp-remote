import { afterEach, expect, test } from "bun:test";
import {
  clientSessionKeys,
  newIdentity,
  serverSessionKeys,
} from "@omp-remote/crypto";
import {
  type ControlFrame,
  type DownlinkFrame,
  type Scheduler,
  type SealedFrame,
  type SessionMeta,
  isDownlinkFrame,
} from "@omp-remote/protocol";
import { AgentService } from "../../../packages/agent/src/service";
import {
  CONTROL_HOLD_MS,
  type ClientSocket,
  PhoneClient,
  type PhoneClientOptions,
} from "../src/core/client";
import { AGENT_CHAT_DROPPED, AppStore } from "../src/core/store";
import type { MessageEntry } from "../src/core/transcript";
import {
  NO_HELD_PROMPTS,
  promptStatus,
} from "../src/ui/conversation/session-view";
import { DEVICE } from "./fixtures/device";
import { FakeAgent, type PhoneLink } from "./fixtures/fake-agent";

const meta: SessionMeta = {
  id: "s1",
  cwd: "/x/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 3,
  startedAt: 0,
};

const STOP: ControlFrame = { t: "interrupt", sessionId: "s1" };
const DENY: ControlFrame = {
  t: "interactionReply",
  sessionId: "s1",
  id: "q1",
  response: { kind: "approval", decision: "deny" },
};

/** Timers and intervals fire only when the test says so. */
class FakeScheduler implements Scheduler {
  timers: (() => void)[] = [];
  setTimer(fn: () => void): () => void {
    this.timers.push(fn);
    return () => {
      this.timers = this.timers.filter((f) => f !== fn);
    };
  }
  setInterval(): () => void {
    return () => {};
  }
  fireTimers(): void {
    const due = this.timers;
    this.timers = [];
    for (const fn of due) fn();
  }
}

/** A ClientSocket double: the test opens and closes it and reads its sends. */
class FakeSocket implements ClientSocket {
  readonly sent: string[] = [];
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
    this.#onClose?.(1000, "");
  }
  fireOpen(): void {
    this.#onOpen?.();
  }
  fireClose(): void {
    this.#onClose?.(1006, "");
  }
  deliver(raw: string): void {
    this.#onMessage?.(raw);
  }
}

let service: AgentService | undefined;
afterEach(async () => {
  await service?.stop();
  service = undefined;
});

/**
 * A real host-agent behind the agent's end of the channel, as the uplink
 * drives it: a `sync` gets its replay, any other phone frame goes to
 * `deliverDownlink`, and what it emits meanwhile (the acks) goes back. Its
 * one Collab session records every frame it is handed.
 */
function realHost() {
  const host = new AgentService({
    token: "tok",
    ipcPath: "unused",
    scheduler: { setTimer: () => () => {}, setInterval: () => () => {} },
  });
  service = host;
  const handed: DownlinkFrame[] = [];
  host.registerCollabSession(meta, (frame) => handed.push(frame));
  const emitted: SealedFrame[] = [];
  host.subscribe((message) => emitted.push(message));
  const answer = (frame: SealedFrame): SealedFrame[] => {
    emitted.length = 0;
    if (!isDownlinkFrame(frame)) return [];
    if (frame.t === "sync") return host.replay(frame.id);
    host.deliverDownlink(frame);
    return emitted.splice(0);
  };
  return { handed, answer };
}

/** A host-agent from before control acks: it acts on what it gets and never acks. */
function olderHost(frame: SealedFrame): SealedFrame[] {
  if (frame.t !== "sync") return [];
  return [{ t: "replayStart" }, { t: "replayEnd", syncId: frame.id }];
}

/** A phone wired to one machine's agent, with the test's clock and timers. */
interface Phone {
  client: PhoneClient;
  store: AppStore;
  sched: FakeScheduler;
  clock: { now: number };
  /** Every socket the client dialled, in order. */
  sockets: FakeSocket[];
  agent: FakeAgent;
}

async function phone(
  answer: (frame: SealedFrame) => readonly SealedFrame[],
  opts: PhoneClientOptions = {},
): Promise<Phone> {
  const phoneId = await newIdentity();
  const agentId = await newIdentity();
  const keys = await clientSessionKeys(phoneId, agentId.publicKey);
  const agentKeys = await serverSessionKeys(agentId, phoneId.publicKey);
  const clock = { now: 0 };
  const store = new AppStore();
  const sched = new FakeScheduler();
  const sockets: FakeSocket[] = [];
  const client = new PhoneClient(
    () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    [{ machineId: "m1", keys, device: DEVICE }],
    store,
    { scheduler: sched, now: () => clock.now, dialTimeoutMs: 0, ...opts },
  );
  const agent = new FakeAgent(agentKeys, "m1", answer);
  return { client, store, sched, clock, sockets, agent };
}

/** The phone's socket `index`, which the test dialled. */
function socket(p: Phone, index: number): FakeSocket {
  const found = p.sockets[index];
  if (found === undefined) throw new Error(`no socket ${index}`);
  return found;
}

/** Open the first socket and let the handshake and the first replay cross. */
function connected(p: Phone): FakeSocket {
  p.client.start();
  const first = socket(p, 0);
  first.fireOpen();
  p.agent.connect(first);
  p.agent.relay();
  return first;
}

/** A promise's value now, or "pending"; a settled one wins the race. */
function now(
  promise: Promise<boolean> | undefined,
): Promise<boolean | "pending"> {
  if (promise === undefined) throw new Error("the client did not take it");
  return Promise.race([promise, Promise.resolve("pending" as const)]);
}

test("a Stop and an answer sent into a half-open socket reach the host once after the redial, and count as sent only once acked", async () => {
  const host = realHost();
  const p = await phone(host.answer);
  connected(p);

  // The path dies without a close: nothing more crosses from the first
  // socket. Five seconds on, the user taps Stop and denies a tool call.
  p.clock.now += 5_000;
  const stop = p.client.sendControl("m1", STOP);
  const deny = p.client.sendControl("m1", DENY);
  expect(await now(stop)).toBe("pending");
  expect(await now(deny)).toBe("pending");
  // Not held, but not settled either: a reload would lose them.
  expect(p.client.holdsControls).toBe(false);
  expect(p.client.controlsInFlight).toBe(true);

  // No ack within the wait: both are held again while the link is checked.
  p.clock.now += 3_000;
  p.sched.fireTimers();
  expect(p.client.holdsControls).toBe(true);
  // The probe's pong never comes: the socket is dropped and redialled.
  p.clock.now += 3_000;
  p.sched.fireTimers();
  expect(p.sockets).toHaveLength(2);
  const second = socket(p, 1);
  second.fireOpen();
  p.agent.connect(second);
  p.agent.relay();

  // Eleven seconds after the tap, inside the Stop's ten-second cut-off.
  expect(await now(stop)).toBe(true);
  expect(await now(deny)).toBe(true);
  expect(host.handed.map((frame) => frame.t)).toEqual([
    "interrupt",
    "interactionReply",
  ]);
  expect(p.client.holdsControls).toBe(false);
  expect(p.client.controlsInFlight).toBe(false);
});

test("a single control sent on a live link whose ack never comes is held again once the ack is overdue", async () => {
  const host = realHost();
  const p = await phone(host.answer);
  connected(p);

  // The path dies without a close; the user taps Stop alone.
  p.clock.now += 5_000;
  const stop = p.client.sendControl("m1", STOP);
  expect(await now(stop)).toBe("pending");
  expect(p.client.holdsControls).toBe(false);

  // No ack within the wait: the Stop is held again while the link is checked.
  p.clock.now += 3_000;
  p.sched.fireTimers();
  expect(p.client.holdsControls).toBe(true);
});

test("a Stop and an answer whose acks were lost go again after the redial; the host acts on each once and acks the repeat", async () => {
  const host = realHost();
  const p = await phone(host.answer);
  p.client.start();
  const first = socket(p, 0);
  first.fireOpen();
  // The relay on this socket carries the phone's lines, and the agent's only
  // while `back` is set.
  let back = true;
  const link: PhoneLink = {
    sent: first.sent,
    deliver: (raw) => {
      if (back) first.deliver(raw);
    },
  };
  p.agent.connect(link);
  p.agent.relay();

  p.clock.now += 5_000;
  const stop = p.client.sendControl("m1", STOP);
  const deny = p.client.sendControl("m1", DENY);
  // The frames reach the host; its acks are lost on the way back.
  back = false;
  p.agent.relay();
  expect(host.handed.map((frame) => frame.t)).toEqual([
    "interrupt",
    "interactionReply",
  ]);
  expect(await now(stop)).toBe("pending");

  p.clock.now += 3_000;
  p.sched.fireTimers();
  p.clock.now += 3_000;
  p.sched.fireTimers();
  const second = socket(p, 1);
  second.fireOpen();
  p.agent.connect(second);
  p.agent.relay();

  expect(await now(stop)).toBe(true);
  expect(await now(deny)).toBe(true);
  // The phone sent each twice under one id; the host acted on each once.
  expect(
    p.agent.frames.filter((frame) => frame.t === "interrupt"),
  ).toHaveLength(2);
  expect(host.handed.map((frame) => frame.t)).toEqual([
    "interrupt",
    "interactionReply",
  ]);
});

test("a Stop whose cut-off passed while the link was down is dropped and reported not delivered; an answer sent with it still goes", async () => {
  const host = realHost();
  const p = await phone(host.answer);
  connected(p);

  p.clock.now += 5_000;
  const stop = p.client.sendControl("m1", STOP);
  const deny = p.client.sendControl("m1", DENY);
  p.clock.now += 3_000;
  p.sched.fireTimers();
  p.clock.now += 3_000;
  p.sched.fireTimers();
  // The redial is refused, and the next one waits out its backoff past the
  // Stop's cut-off, ten seconds after the tap.
  socket(p, 1).fireClose();
  p.clock.now += 5_000;
  p.sched.fireTimers();
  expect(await now(stop)).toBe(false);
  expect(await now(deny)).toBe("pending");

  const third = socket(p, 2);
  third.fireOpen();
  p.agent.connect(third);
  p.agent.relay();
  expect(await now(deny)).toBe(true);
  expect(p.agent.frames.some((frame) => frame.t === "interrupt")).toBe(false);
  expect(host.handed.map((frame) => frame.t)).toEqual(["interactionReply"]);
});

test("toward a host-agent that does not ack, a control frame goes once, as given, and counts as sent at once", async () => {
  const p = await phone(olderHost);
  connected(p);
  p.clock.now += 5_000;
  expect(await now(p.client.sendControl("m1", STOP))).toBe(true);
  p.agent.relay();
  expect(p.agent.frames.filter((frame) => frame.t === "interrupt")).toEqual([
    STOP,
  ]);
  expect(p.client.controlsInFlight).toBe(false);
});

test("a prompt held for the link waits for the connection until it is sent, and the dot hears each change", async () => {
  const changes: boolean[] = [];
  const p = await phone(olderHost, {
    onHeldChange: () => changes.push(p.client.holdsControls),
  });
  p.client.start();
  // The socket is still dialling: the prompt is held for it.
  const sent = p.client.sendControl("m1", {
    t: "prompt",
    sessionId: "s1",
    text: "hi",
    mode: "followUp",
    clientId: "c1",
  });
  p.store.addPendingPrompt("s1", "hi", "followUp", "c1");
  const entry = p.store.transcriptFor("s1")?.entries.at(-1);
  if (entry?.kind !== "message") throw new Error("no echo");
  expect(p.store.heldPrompts()).toEqual(new Set(["c1"]));
  expect(promptStatus(entry, p.store.heldPrompts())).toBe(
    "waiting for connection…",
  );
  expect(p.client.holdsControls).toBe(true);
  expect(changes).toEqual([true]);

  const first = socket(p, 0);
  first.fireOpen();
  p.agent.connect(first);
  p.agent.relay();
  expect(await now(sent)).toBe(true);
  expect(p.store.heldPrompts().size).toBe(0);
  expect(promptStatus(entry, p.store.heldPrompts())).toBe("queued…");
  expect(p.client.holdsControls).toBe(false);
  expect(changes).toEqual([true, false]);
});

test("a subagent message held for the link waits for the connection, and one dropped unsent shows as not delivered with why", async () => {
  const host = realHost();
  const p = await phone(host.answer);
  p.client.start();
  // The socket is still dialling: the message is held for it.
  const sent = p.client.sendControl("m1", {
    t: "agentChat",
    sessionId: "s1",
    agentId: "a1",
    text: "look again",
    clientId: "c1",
  });
  p.store.addAgentChat("s1", "a1", "look again", "c1");
  const echo = p.store.transcriptFor("s1")?.agentChats?.get("a1")?.echoes[0];
  if (echo === undefined) throw new Error("no echo");
  expect(p.store.heldPrompts()).toEqual(new Set(["c1"]));
  expect(promptStatus(echo, p.store.heldPrompts())).toBe(
    "waiting for connection…",
  );

  // The link does not come back before the message's cut-off.
  p.clock.now += CONTROL_HOLD_MS;
  p.sched.fireTimers();
  expect(await now(sent)).toBe(false);
  expect(p.store.heldPrompts().size).toBe(0);
  expect(p.store.transcriptFor("s1")?.agentChats?.get("a1")).toMatchObject({
    echoes: [{ clientId: "c1", failed: true, pending: undefined }],
    error: AGENT_CHAT_DROPPED,
  });
  expect(host.handed).toEqual([]);
});

test("a prompt's bubble says what it waits for, or that it was not delivered", () => {
  const echo = (fields: Partial<MessageEntry>): MessageEntry => ({
    kind: "message",
    msgId: "pending-1",
    role: "user",
    text: "hi",
    streaming: false,
    clientId: "c1",
    ...fields,
  });
  const held = new Set(["c1"]);
  expect(promptStatus(echo({ pending: "followUp" }), held)).toBe(
    "waiting for connection…",
  );
  expect(promptStatus(echo({ pending: "steer" }), held)).toBe(
    "waiting for connection…",
  );
  expect(promptStatus(echo({ pending: "followUp" }), NO_HELD_PROMPTS)).toBe(
    "queued…",
  );
  expect(promptStatus(echo({ pending: "steer" }), NO_HELD_PROMPTS)).toBe(
    "steering in…",
  );
  expect(promptStatus(echo({ failed: true }), held)).toBe("not delivered");
  expect(promptStatus(echo({}), held)).toBe("");
});
