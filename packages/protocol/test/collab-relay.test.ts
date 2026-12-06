import { expect, test } from "bun:test";
import {
  type CollabPort,
  CollabRelay,
  HOST_LIVENESS_MS,
} from "../src/collab-relay";
import { fakeTimers } from "./helpers/fake-timers";

function fakePort(id: string) {
  const binary: Uint8Array[] = [];
  const text: string[] = [];
  let closed: { code?: number; reason?: string } | null = null;
  let pings = 0;
  const port: CollabPort = {
    id,
    sendBinary: (d) => void binary.push(d),
    sendText: (t) => void text.push(t),
    ping: () => {
      pings++;
    },
    close: (code, reason) => {
      closed = { code, reason };
    },
  };
  return {
    port,
    binary,
    text,
    get closed() {
      return closed;
    },
    get pings() {
      return pings;
    },
  };
}

const ROOM_CLOSED = JSON.stringify({ t: "room-closed" });

function envelope(peerId: number, payload: number[]): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, peerId, false);
  out.set(payload, 4);
  return out;
}

function peerOf(data: Uint8Array): number {
  return new DataView(data.buffer, data.byteOffset, 4).getUint32(0, false);
}

function requirePeer(value: number | null): number {
  if (value === null) throw new Error("join was rejected");
  return value;
}

test("host then guest join; the host is told a guest joined", () => {
  const relay = new CollabRelay();
  const host = fakePort("h");
  const guest = fakePort("g");
  expect(relay.join(host.port, "room1", "host")).toBe(0);
  expect(relay.join(guest.port, "room1", "guest")).toBe(1);
  expect(host.text).toEqual([JSON.stringify({ t: "peer-joined", peer: 1 })]);
});

test("a second host is refused while the current host answers; the room and its guests stay", () => {
  // Anyone with the room id can dial as host; a live host must not lose its room.
  const timers = fakeTimers();
  const relay = new CollabRelay(timers.scheduler);
  const h1 = fakePort("h1");
  const g1 = fakePort("g1");
  relay.join(h1.port, "r", "host");
  const peer = requirePeer(relay.join(g1.port, "r", "guest"));

  const h2 = fakePort("h2");
  expect(relay.join(h2.port, "r", "host")).toBe(0);
  expect(h1.pings).toBe(1);
  expect(timers.pending).toEqual([HOST_LIVENESS_MS]);
  relay.routeBinary(h2.port, "r", "host", 0, envelope(0, [6])); // waiting: goes nowhere
  expect(g1.binary).toHaveLength(0);

  relay.heard(h1.port, "r"); // its pong
  expect(h2.closed?.code).toBe(4009);
  expect(timers.pending).toEqual([]);
  relay.leave(h2.port, "r", "host", 0); // the refused socket's close
  expect(h1.closed).toBeNull();
  expect(g1.closed).toBeNull();
  expect(g1.text).not.toContain(ROOM_CLOSED);

  relay.routeBinary(h1.port, "r", "host", 0, envelope(0, [7]));
  relay.routeBinary(g1.port, "r", "guest", peer, envelope(0, [8]));
  relay.routeBinary(h2.port, "r", "host", 0, envelope(0, [9])); // refused host is ignored
  expect(g1.binary).toHaveLength(1);
  expect(h1.binary.map(peerOf)).toEqual([peer]);
});

test("a host that stays silent is evicted at the deadline, as a half-open socket is", () => {
  // A reconnecting host whose old socket is still half-open replaces it within
  // seconds, rather than waiting out the relay's idle-timeout reap behind 4009.
  const timers = fakeTimers();
  const relay = new CollabRelay(timers.scheduler);
  const h1 = fakePort("h1");
  const g1 = fakePort("g1");
  relay.join(h1.port, "r", "host");
  relay.join(g1.port, "r", "guest");

  const h2 = fakePort("h2");
  relay.join(h2.port, "r", "host");
  relay.heard(g1.port, "r"); // a guest's frame says nothing about the host
  expect(h1.closed).toBeNull();
  expect(g1.closed).toBeNull();

  timers.fire();
  expect(h1.closed?.code).toBe(1012); // non-fatal: omp would reconnect
  expect(g1.text).toContain(ROOM_CLOSED);
  expect(g1.closed?.code).toBe(4001);
  relay.heard(h1.port, "r"); // a late answer changes nothing
  expect(h2.closed).toBeNull();

  const g2 = fakePort("g2");
  expect(relay.join(g2.port, "r", "guest")).toBe(1);
  expect(h2.text).toEqual([JSON.stringify({ t: "peer-joined", peer: 1 })]);
  relay.routeBinary(h2.port, "r", "host", 0, envelope(0, [7]));
  relay.routeBinary(h1.port, "r", "host", 0, envelope(0, [8])); // evicted host is ignored
  expect(g2.binary).toHaveLength(1);
  expect(g1.binary).toHaveLength(0);
});

test("a host that closes while a newcomer waits hands the room over at once", () => {
  const timers = fakeTimers();
  const relay = new CollabRelay(timers.scheduler);
  const h1 = fakePort("h1");
  const g1 = fakePort("g1");
  relay.join(h1.port, "r", "host");
  relay.join(g1.port, "r", "guest");
  const h2 = fakePort("h2");
  relay.join(h2.port, "r", "host");

  relay.leave(h1.port, "r", "host", 0);
  expect(timers.pending).toEqual([]);
  expect(g1.closed?.code).toBe(4001);
  expect(h2.closed).toBeNull();
  const g2 = fakePort("g2");
  expect(relay.join(g2.port, "r", "guest")).toBe(1);
  expect(h2.text).toEqual([JSON.stringify({ t: "peer-joined", peer: 1 })]);
});

test("one host join waits at a time; a waiting join that closes ends its check", () => {
  const timers = fakeTimers();
  const relay = new CollabRelay(timers.scheduler);
  const h1 = fakePort("h1");
  relay.join(h1.port, "r", "host");
  const h2 = fakePort("h2");
  relay.join(h2.port, "r", "host");

  const h3 = fakePort("h3");
  relay.join(h3.port, "r", "host");
  expect(h3.closed?.code).toBe(4009);
  expect(h1.pings).toBe(1);
  expect(h2.closed).toBeNull();

  relay.leave(h2.port, "r", "host", 0); // the waiting host gives up
  expect(timers.pending).toEqual([]);
  expect(h1.closed).toBeNull();

  const h4 = fakePort("h4");
  relay.join(h4.port, "r", "host");
  expect(h1.pings).toBe(2);
  relay.heard(h1.port, "r");
  expect(h4.closed?.code).toBe(4009);
  expect(h1.closed).toBeNull();
});

test("a host joining a room closes guests that joined while it had no host", () => {
  // A guest that rejoins before its host reconnects says hello into an empty
  // room; omp never sees it, so it would wait forever with no snapshot or events.
  const relay = new CollabRelay();
  const early = fakePort("early");
  const peer = requirePeer(relay.join(early.port, "r", "guest"));
  relay.routeBinary(early.port, "r", "guest", peer, envelope(0, [1])); // the lost hello

  const host = fakePort("h");
  expect(relay.join(host.port, "r", "host")).toBe(0);
  expect(early.text).toContain(JSON.stringify({ t: "room-closed" }));
  expect(early.closed?.code).toBe(4001);

  const rejoined = fakePort("rejoined");
  expect(relay.join(rejoined.port, "r", "guest")).toBe(1);
  expect(host.text).toEqual([JSON.stringify({ t: "peer-joined", peer: 1 })]);
  relay.routeBinary(rejoined.port, "r", "guest", 1, envelope(0, [2]));
  relay.routeBinary(early.port, "r", "guest", peer, envelope(0, [3])); // closed guest is ignored
  expect(host.binary.map(peerOf)).toEqual([1]);
});

test("late leaves from an evicted host or its guests do not touch the new room", () => {
  const timers = fakeTimers();
  const relay = new CollabRelay(timers.scheduler);
  const h1 = fakePort("h1");
  const g1 = fakePort("g1");
  relay.join(h1.port, "r", "host");
  const oldPeer = requirePeer(relay.join(g1.port, "r", "guest"));
  const h2 = fakePort("h2");
  relay.join(h2.port, "r", "host");
  timers.fire(); // h1 never answered
  const g2 = fakePort("g2");
  const newPeer = requirePeer(relay.join(g2.port, "r", "guest"));
  expect(newPeer).toBe(oldPeer); // numbering restarted, so ids collide

  // The evicted sockets finally close.
  relay.leave(h1.port, "r", "host", 0);
  relay.leave(g1.port, "r", "guest", oldPeer);

  expect(g2.closed).toBeNull();
  expect(h2.text).not.toContain(
    JSON.stringify({ t: "peer-left", peer: newPeer }),
  );
  relay.routeBinary(h2.port, "r", "host", 0, envelope(newPeer, [1]));
  relay.routeBinary(g1.port, "r", "guest", oldPeer, envelope(0, [2])); // stale guest
  expect(h2.binary).toHaveLength(0);
  expect(g2.binary).toHaveLength(1);
});

test("a guest frame reaches the host stamped with the guest's id", () => {
  const relay = new CollabRelay();
  const host = fakePort("h");
  const guest = fakePort("g");
  relay.join(host.port, "r", "host");
  const peer = requirePeer(relay.join(guest.port, "r", "guest"));
  relay.routeBinary(guest.port, "r", "guest", peer, envelope(0, [9, 9])); // guest always sends peerId 0
  expect(host.binary).toHaveLength(1);
  const frame = host.binary[0];
  if (!frame) throw new Error("host received no frame");
  expect(peerOf(frame)).toBe(peer);
});

test("host broadcast reaches every guest (peer 0); a targeted frame reaches only one", () => {
  const relay = new CollabRelay();
  const host = fakePort("h");
  relay.join(host.port, "r", "host");
  const g1 = fakePort("g1");
  const g2 = fakePort("g2");
  relay.join(g1.port, "r", "guest");
  const p2 = requirePeer(relay.join(g2.port, "r", "guest"));

  relay.routeBinary(host.port, "r", "host", 0, envelope(0, [1])); // broadcast
  expect(g1.binary).toHaveLength(1);
  expect(g2.binary).toHaveLength(1);
  const bcast = g1.binary[0];
  if (!bcast) throw new Error("no broadcast frame");
  expect(peerOf(bcast)).toBe(0); // guests always see the host as peer 0

  relay.routeBinary(host.port, "r", "host", 0, envelope(p2, [2])); // targeted to g2
  expect(g2.binary).toHaveLength(2);
  expect(g1.binary).toHaveLength(1); // g1 untouched
});

test("a guest leaving notifies the host; a host leaving closes guests with room-closed", () => {
  const relay = new CollabRelay();
  const host = fakePort("h");
  const guest = fakePort("g");
  relay.join(host.port, "r", "host");
  const p = requirePeer(relay.join(guest.port, "r", "guest"));
  relay.leave(guest.port, "r", "guest", p);
  expect(host.text.at(-1)).toBe(JSON.stringify({ t: "peer-left", peer: p }));

  const g2 = fakePort("g2");
  relay.join(g2.port, "r", "guest");
  relay.leave(host.port, "r", "host", 0);
  expect(g2.text).toContain(JSON.stringify({ t: "room-closed" }));
  expect(g2.closed?.code).toBe(4001);
  expect(relay.roomCount).toBe(0);
});

test("host leave closes every guest and resets peer numbering", () => {
  const relay = new CollabRelay();
  const host = fakePort("h");
  const guest = fakePort("g");
  relay.join(host.port, "room", "host");
  expect(relay.join(guest.port, "room", "guest")).toBe(1);

  relay.leave(host.port, "room", "host", 0);
  expect(guest.closed?.code).toBe(4001);

  const nextHost = fakePort("h2");
  const nextGuest = fakePort("g2");
  relay.join(nextHost.port, "room", "host");
  expect(relay.join(nextGuest.port, "room", "guest")).toBe(1);
});
