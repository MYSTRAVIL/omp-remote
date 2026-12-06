import { expect, test } from "bun:test";
import {
  type SessionKeys,
  clientSessionKeys,
  newIdentity,
  serverSessionKeys,
} from "@omp-remote/crypto";
import type { SealedFrame, SessionMeta } from "@omp-remote/protocol";
import { type ClientSocket, PhoneClient } from "../src/core/client";
import { DismissedNotices } from "../src/core/dismissed-notices";
import { DEFAULT_AWAY_SEC, NotifyAway } from "../src/core/notify-away";
import { AppStore } from "../src/core/store";
import { DEVICE, route } from "./fixtures/device";
import { FakeAgent } from "./fixtures/fake-agent";
import { fakeCaches } from "./fixtures/fake-push";

const meta: SessionMeta = {
  id: "s1",
  cwd: "/secret/project",
  project: "project",
  model: "m",
  title: "T",
  pid: 3,
  startedAt: 0,
};

/** A ClientSocket test double: records outbound lines, injects inbound ones. */
class FakeSocket implements ClientSocket {
  readonly sent: string[] = [];
  #onMessage: ((raw: string) => void) | undefined;
  #onOpen: (() => void) | undefined;
  #onClose: ((code: number) => void) | undefined;
  send(raw: string): void {
    this.sent.push(raw);
  }
  onMessage(cb: (raw: string) => void): void {
    this.#onMessage = cb;
  }
  onOpen(cb: () => void): void {
    this.#onOpen = cb;
  }
  onClose(cb: (code: number) => void): void {
    this.#onClose = cb;
  }
  close(): void {
    this.#onClose?.(1000);
  }
  fireOpen(): void {
    this.#onOpen?.();
  }
  deliver(raw: string): void {
    this.#onMessage?.(raw);
  }
}

/** The sealed lines among what the client sent. */
function sealedLines(sock: FakeSocket): string[] {
  return sock.sent.filter((l) => l.includes('"route"'));
}

async function pair(): Promise<{ phone: SessionKeys; agent: SessionKeys }> {
  const phoneId = await newIdentity();
  const agentId = await newIdentity();
  return {
    phone: await clientSessionKeys(phoneId, agentId.publicKey),
    agent: await serverSessionKeys(agentId, phoneId.publicKey),
  };
}

test("on open the client attaches and says a sealed hello per machine; the agent's ack pulls one sealed sync", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();

  // An attach control for the machine, then one sealed line (the hello): no
  // sync goes out before the agent answers.
  expect(sock.sent).toContainEqual(
    JSON.stringify({ type: "attach", machineId: "m1", device: DEVICE }),
  );
  expect(sealedLines(sock)).toHaveLength(1);

  // The paired agent acks the hello, and the ack pulls exactly one sealed
  // sync request, which the agent opens.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();
  expect(m1.frames).toEqual([{ t: "sync", id: expect.any(String) }]);

  // Both lines are opaque: the clear route, never a plaintext frame type.
  const sealed = sealedLines(sock);
  expect(sealed).toHaveLength(2);
  for (const line of sealed) {
    const wire = JSON.parse(line);
    expect(wire.route).toBe(route("m1"));
    expect(wire.t).toBeUndefined();
    expect(typeof wire.ct).toBe("string");
  }
});

test("two acks from the same agent epoch on one socket pull one sync, not two full replays", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();

  // A live broadcast reaches the page before the agent's ack: the channel
  // does not know the agent's epoch yet, so it says a second hello.
  const m1 = new FakeAgent(agent, "m1");
  sock.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(sealedLines(sock)).toHaveLength(2);

  // The agent acks both hellos; the channel accepts both, yet one sync goes out.
  m1.connect(sock);
  m1.relay();
  expect(m1.frames).toEqual([{ t: "sync", id: expect.any(String) }]);
});

test("a sealed snapshot for a machine populates its tree; foreign lines drop", async () => {
  const { phone, agent } = await pair();
  const other = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  const client = new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  );
  client.start();
  sock.fireOpen();
  // The paired agent acks the hello, so the channel opens what it seals.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();

  // The aggregator tells the phone which machines are live.
  sock.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));
  expect(store.tree().map((m) => m.machineId)).toEqual(["m1"]);

  // A foreign machine's line (wrong key / wrong route) must not corrupt m1.
  const foreign = new FakeAgent(other.agent, "m1");
  sock.deliver(foreign.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects).toEqual([]);

  // The real agent's sealed snapshot lands in the tree.
  sock.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");

  // Garbage and unknown-route lines are ignored, never thrown.
  sock.deliver("not json");
  const elsewhere = new FakeAgent(agent, "unknown");
  sock.deliver(elsewhere.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");
});

test("the relay's live-machine list only brings in machines paired on this phone", async () => {
  const { phone } = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();
  // m2 is live on the relay but has no pairing here (e.g. it was just
  // forgotten on this device), so it must not come back into the tree.
  sock.deliver(JSON.stringify({ type: "machines", machineIds: ["m1", "m2"] }));
  expect(store.tree().map((m) => m.machineId)).toEqual(["m1"]);
});

test("with no paired machine, opening the socket ends the connecting state", () => {
  // Nothing is attached, so the relay never answers with a machine list; the
  // tree must still leave "Connecting…" for the pair empty state.
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(() => sock, [], store).start();
  expect(store.connecting()).toBe(true);
  sock.fireOpen();
  expect(store.connecting()).toBe(false);
  expect(store.tree()).toEqual([]);
});

test("a channel that becomes ready sends the sync and no away time: the machine owns it", async () => {
  const one = await pair();
  const two = await pair();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [
      { machineId: "m1", keys: one.phone, device: DEVICE },
      { machineId: "m2", keys: two.phone, device: DEVICE },
    ],
    new AppStore(),
  ).start();
  sock.fireOpen();
  const m1 = new FakeAgent(one.agent, "m1");
  const m2 = new FakeAgent(two.agent, "m2");
  m1.connect(sock);
  m2.connect(sock);
  m1.relay();
  m2.relay();
  expect(m1.frames).toEqual([{ t: "sync", id: expect.any(String) }]);
  expect(m2.frames).toEqual([{ t: "sync", id: expect.any(String) }]);
});

test("a machine's awayPolicy is cached for Settings and nothing is sent back", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const stored = new Map<string, string>();
  const away = new NotifyAway({
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => void stored.set(key, value),
  });
  store.setNotifyAway(away);
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();
  sock.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));
  expect(away.awaySec("m1")).toBe(DEFAULT_AWAY_SEC);
  const sentBefore = sock.sent.length;

  sock.deliver(m1.seal({ t: "awayPolicy", awaySec: 600 }));
  expect(away.awaySec("m1")).toBe(600);
  expect(away.awaySec("m2")).toBe(DEFAULT_AWAY_SEC);
  m1.relay();
  expect(sock.sent).toHaveLength(sentBefore);
  expect(m1.frames).toEqual([{ t: "sync", id: expect.any(String) }]);
});

test("a chosen away time goes to its machine at once when its channel is ready, else with the next ready", async () => {
  const { phone, agent } = await pair();
  const sock = new FakeSocket();
  const client = new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    new AppStore(),
  );
  client.start();
  sock.fireOpen();

  // Chosen before the agent answered: the ready tells it, once.
  client.sendNotifyPolicy("m1", 60);
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();
  expect(m1.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    { t: "notifyPolicy", awaySec: 60 },
  ]);

  // Chosen while connected: it goes at once.
  client.sendNotifyPolicy("m1", 0);
  m1.relay();
  expect(m1.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    { t: "notifyPolicy", awaySec: 60 },
    { t: "notifyPolicy", awaySec: 0 },
  ]);
});

test("the notifications the user dismissed are told to each machine once its channel is ready, once each", async () => {
  const one = await pair();
  const two = await pair();
  const storage = fakeCaches();
  // The worker records each dismissal; the page reports them.
  const worker = new DismissedNotices(storage.caches);
  await worker.record({ machineId: "m1", sessionId: "s1" });
  await worker.record({ machineId: "m1", sessionId: "s2" });
  await worker.record({ machineId: "m2", sessionId: "s3" });
  const page = new DismissedNotices(storage.caches);
  const sock = new FakeSocket();
  let reported = Promise.resolve();
  const client: PhoneClient = new PhoneClient(
    () => sock,
    [
      { machineId: "m1", keys: one.phone, device: DEVICE },
      { machineId: "m2", keys: two.phone, device: DEVICE },
    ],
    new AppStore(),
    {
      onChannelReady: () => {
        reported = page.report(client);
      },
    },
  );
  client.start();
  sock.fireOpen();
  // On startup no agent has answered yet: nothing is told, nothing forgotten.
  await page.report(client);

  const m1 = new FakeAgent(one.agent, "m1");
  m1.connect(sock);
  m1.relay();
  await reported;
  m1.relay();
  const toldM1: SealedFrame[] = [
    { t: "sync", id: expect.any(String) },
    { t: "noticeSeen", sessionId: "s1" },
    { t: "noticeSeen", sessionId: "s2" },
  ];
  expect(m1.frames).toEqual(toldM1);

  // Reported again (the page back on screen, the worker's message): each
  // dismissal was told once and forgotten; m2's still waits for its channel.
  await page.report(client);
  m1.relay();
  expect(m1.frames).toEqual(toldM1);

  const m2 = new FakeAgent(two.agent, "m2");
  m2.connect(sock);
  m2.relay();
  await reported;
  m2.relay();
  expect(m2.frames).toEqual([
    { t: "sync", id: expect.any(String) },
    { t: "noticeSeen", sessionId: "s3" },
  ]);
  expect(m1.frames).toEqual(toldM1);
});

test("a historyRequest goes sealed to its machine, and the sealed history answer reaches store subscribers", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  const client = new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  );
  client.start();
  sock.fireOpen();
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();

  client.channelFor("m1")?.sendFrame({ t: "historyRequest", cwd: "C:\\p" });
  m1.relay();
  expect(m1.frames).toContainEqual({ t: "historyRequest", cwd: "C:\\p" });

  const seen: (readonly unknown[] | undefined)[] = [];
  store.subscribe(() => seen.push(store.historyFor("m1", "C:\\p")));
  const entry = {
    sessionId: "0f1e2d3c-4b5a",
    title: "Refactor",
    startedAt: 10,
    lastActiveAt: 20,
  };
  sock.deliver(m1.seal({ t: "history", cwd: "C:\\p", entries: [entry] }));
  expect(seen).toEqual([[entry]]);
});

test("a machine whose agent cannot open this phone's lines asks to pair again, until an ack opens here", async () => {
  const { phone, agent } = await pair();
  const other = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();
  sock.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));

  // The agent holds another pairing's keys: it says, in the clear, that the
  // hello did not open there.
  const stranger = new FakeAgent(other.agent, "m1");
  stranger.connect(sock);
  stranger.relay();
  expect(store.tree()).toEqual([
    expect.objectContaining({ machineId: "m1", unpaired: true }),
  ]);
  // No list is coming from it, so it is not shown as syncing.
  expect(store.tree()[0]?.syncing).toBeUndefined();

  // An agent holding this phone's keys acks that hello: paired after all.
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();
  expect(store.tree()[0]?.unpaired).toBeUndefined();
});

test("a line sealed for another device's route is dropped, even under this phone's keys", async () => {
  const { phone, agent } = await pair();
  const store = new AppStore();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [{ machineId: "m1", keys: phone, device: DEVICE }],
    store,
  ).start();
  sock.fireOpen();
  const m1 = new FakeAgent(agent, "m1");
  m1.connect(sock);
  m1.relay();
  sock.deliver(JSON.stringify({ type: "machines", machineIds: ["m1"] }));

  // The same machine and keys, but the route names another device: it never
  // reaches this phone's channel.
  const sibling = new FakeAgent(agent, "m1", undefined, "other-device");
  sock.deliver(sibling.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects).toEqual([]);

  // A bare machineId route, as an agent that predates devices sends, is dropped too.
  const bare = JSON.parse(m1.seal({ t: "sessions", sessions: [meta] }));
  sock.deliver(JSON.stringify({ ...bare, route: "m1" }));
  expect(store.tree()[0]?.projects).toEqual([]);

  sock.deliver(m1.seal({ t: "sessions", sessions: [meta] }));
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.id).toBe("s1");
});

test("every machine attaches under this device's tag, and its channel runs on that device's route", async () => {
  const one = await pair();
  const two = await pair();
  const sock = new FakeSocket();
  new PhoneClient(
    () => sock,
    [
      { machineId: "m1", keys: one.phone, device: DEVICE },
      { machineId: "m2", keys: two.phone, device: DEVICE },
    ],
    new AppStore(),
  ).start();
  sock.fireOpen();
  const attaches = sock.sent
    .filter((line) => line.includes('"attach"'))
    .map((line) => JSON.parse(line));
  expect(attaches).toEqual([
    { type: "attach", machineId: "m1", device: DEVICE },
    { type: "attach", machineId: "m2", device: DEVICE },
  ]);
  expect(sealedLines(sock).map((line) => JSON.parse(line).route)).toEqual([
    route("m1"),
    route("m2"),
  ]);
});

test("a web build other than the page's own is handed on once; the page's own never is", () => {
  const sock = new FakeSocket();
  const handed: string[] = [];
  const client = new PhoneClient(() => sock, [], new AppStore(), {
    keepaliveMs: 0,
    buildId: "own1111",
    onWebBuild: (build) => handed.push(build),
  });
  client.start();
  sock.fireOpen();
  const announce = (build: string) =>
    sock.deliver(JSON.stringify({ type: "webBuild", build }));

  // The relay serves this page's own build: nothing to fetch.
  announce("own1111");
  expect(handed).toEqual([]);

  // A deploy lands; the relay names it again on every reconnect after.
  announce("new2222");
  announce("new2222");
  expect(handed).toEqual(["new2222"]);
  client.stop();
});
