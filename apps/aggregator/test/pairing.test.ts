import { expect, test } from "bun:test";
import type {
  PairClaimRequest,
  PairConfirmRequest,
  PairHostRequest,
  PairResultRequest,
} from "@omp-remote/protocol";
import {
  PairingBroker,
  PairingBrokerError,
  type PairingPoll,
  type ReadyPairing,
} from "../src/pairing";

/** A mutable injectable clock — tests advance time instead of sleeping. */
function clock(start = 1_000): {
  now: () => number;
  advance(ms: number): void;
} {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

/** An older host: it knows nothing of the phone's confirmation. */
const HOST: PairHostRequest = {
  machineId: "mach-1",
  rendezvousId: "rv-1",
  hostPub: "host-pub",
  hostMac: "host-mac",
};
/** A current host: it waits for the phone's confirmation. */
const CONFIRMING_HOST: PairHostRequest = { ...HOST, confirm: true };
/** An older phone's claim. */
const CLAIM: PairClaimRequest = {
  rendezvousId: "rv-1",
  phonePub: "phone-pub",
  phoneMac: "phone-mac",
};
/** A current phone's claim: it answers with a confirmation or a cancel. */
const CONFIRMING_CLAIM: PairClaimRequest = { ...CLAIM, confirm: true };
const CONFIRM: PairConfirmRequest = {
  rendezvousId: "rv-1",
  confirmMac: "confirm-mac",
};
const RESULT: PairResultRequest = { rendezvousId: "rv-1" };
const HOST_SIDE = {
  machineId: "mach-1",
  hostPub: "host-pub",
  hostMac: "host-mac",
};
/** What a claim by an older phone on an older host's pairing returns. */
const CLAIMED = {
  response: HOST_SIDE,
  machineId: "mach-1",
  renews: false,
  hostConfirms: false,
};
const PENDING: PairingPoll = { reply: { status: "pending" } };
const COMPARING: PairingPoll = {
  reply: { status: "comparing", phonePub: "phone-pub", phoneMac: "phone-mac" },
};

test("registerHost returns a TTL-bounded expiry, and echoes a host's confirm", () => {
  const c = clock();
  const broker = new PairingBroker({ now: c.now, ttlMs: 300_000 });
  expect(broker.registerHost(HOST)).toEqual({ expiresAt: 301_000 });
  expect(
    broker.registerHost({ ...CONFIRMING_HOST, rendezvousId: "rv-2" }),
  ).toEqual({ expiresAt: 301_000, confirm: true });
});

test("claim on an unknown rendezvous is undefined", () => {
  const broker = new PairingBroker({ now: clock().now });
  expect(broker.claim(CLAIM)).toBeUndefined();
});

test("a confirming host sees comparing until the phone confirms, then the pairing is ready for its token, with the confirmation, to one poll at a time", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  expect(broker.result(RESULT)).toEqual(PENDING);
  expect(broker.claim(CONFIRMING_CLAIM)).toEqual({
    response: { ...HOST_SIDE, confirm: true },
    machineId: "mach-1",
    renews: false,
    hostConfirms: true,
  });
  // The phone's user is comparing the codes: no token yet, however often the host asks.
  expect(broker.result(RESULT)).toEqual(COMPARING);
  expect(broker.result(RESULT)).toEqual(COMPARING);
  expect(broker.confirm(CONFIRM)).toEqual({
    machineId: "mach-1",
    renews: false,
  });
  expect(broker.result(RESULT)).toEqual({
    ready: {
      machineId: "mach-1",
      renews: false,
      phonePub: "phone-pub",
      phoneMac: "phone-mac",
      confirmMac: "confirm-mac",
    },
  });
  // Its token is being issued: a poll meanwhile must not have a second one made.
  expect(broker.result(RESULT)).toEqual(COMPARING);
  expect(broker.confirm(CONFIRM)).toBeUndefined();
});

/** A confirmed pairing under `rv-1`, taken for its token by the host's poll. */
function takeReady(broker: PairingBroker): ReadyPairing {
  broker.registerHost(CONFIRMING_HOST);
  broker.claim(CONFIRMING_CLAIM);
  broker.confirm(CONFIRM);
  const poll = broker.result(RESULT);
  if (!("ready" in poll)) throw new Error("expected a ready pairing");
  return poll.ready;
}

test("an issued token answers every later poll of its own pairing until the pairing expires, and no other", () => {
  const c = clock();
  const broker = new PairingBroker({ now: c.now, ttlMs: 300_000 });
  const issued = {
    status: "confirmed",
    phonePub: "phone-pub",
    phoneMac: "phone-mac",
    confirmMac: "confirm-mac",
    agentToken: "tok",
  } as const;
  expect(broker.issued("rv-1", takeReady(broker), "tok")).toEqual(issued);
  // The host lost the reply and asks again.
  expect(broker.result(RESULT)).toEqual({ reply: issued });
  expect(broker.result(RESULT)).toEqual({ reply: issued });
  expect(broker.result({ rendezvousId: "rv-2" })).toEqual(PENDING);
  // Finished: nobody can claim, confirm, withdraw or refuse it any more.
  expect(broker.claim(CONFIRMING_CLAIM)).toBeUndefined();
  expect(broker.confirm(CONFIRM)).toBeUndefined();
  expect(broker.cancel(RESULT)).toBe(false);
  c.advance(299_999);
  expect(broker.result(RESULT)).toEqual({ reply: issued });
  c.advance(1);
  expect(broker.result(RESULT)).toEqual(PENDING);
});

test("a token whose issue failed is asked for again by the next poll", () => {
  const broker = new PairingBroker({ now: clock().now });
  const ready = takeReady(broker);
  broker.issueFailed("rv-1", ready);
  expect(broker.result(RESULT)).toEqual({ ready });
});

test("a token issued after its rendezvous was registered anew is not kept for the new pairing", () => {
  const broker = new PairingBroker({ now: clock().now });
  const stale = takeReady(broker);
  const current = takeReady(broker);
  broker.issued("rv-1", stale, "stale-tok");
  broker.issueFailed("rv-1", stale);
  expect(broker.result(RESULT)).toEqual(COMPARING);
  broker.issued("rv-1", current, "tok");
  expect(broker.result(RESULT)).toMatchObject({ reply: { agentToken: "tok" } });
});

test("a finished pairing kept for its host gives way to a new registration", () => {
  const broker = new PairingBroker({
    now: clock().now,
    maxPending: 5,
    maxPendingPerClient: 1,
  });
  const from = { client: "198.51.100.7", renews: false };
  broker.registerHost(CONFIRMING_HOST, from);
  broker.claim(CONFIRMING_CLAIM);
  broker.confirm(CONFIRM);
  const next = { ...CONFIRMING_HOST, rendezvousId: "rv-2" };
  // Confirmed but not collected: it holds the client's one slot.
  expect(() => broker.registerHost(next, from)).toThrow(PairingBrokerError);
  const poll = broker.result(RESULT);
  if (!("ready" in poll)) throw new Error("expected a ready pairing");
  broker.issued("rv-1", poll.ready, "tok");
  expect(() => broker.registerHost(next, from)).not.toThrow();
});

test("a confirmation counts only once, only after the claim of a phone that confirms", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  expect(broker.confirm(CONFIRM)).toBeUndefined();
  broker.registerHost({ ...HOST, rendezvousId: "rv-old" });
  broker.claim({ ...CLAIM, rendezvousId: "rv-old" });
  // An older phone on an older host's pairing: ready at once, nothing to confirm.
  expect(
    broker.confirm({ ...CONFIRM, rendezvousId: "rv-old" }),
  ).toBeUndefined();
  broker.claim(CONFIRMING_CLAIM);
  expect(broker.confirm(CONFIRM)).toBeDefined();
  expect(broker.confirm(CONFIRM)).toBeUndefined();
});

test("a cancel withdraws a pairing the phone has not confirmed: a confirming host learns it on every poll, and nothing is ever ready", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  broker.claim(CONFIRMING_CLAIM);
  expect(broker.cancel(RESULT)).toBe(true);
  expect(broker.cancel(RESULT)).toBe(false);
  expect(broker.confirm(CONFIRM)).toBeUndefined();
  // Again too, for a host that lost the first reply.
  expect(broker.result(RESULT)).toEqual({ reply: { status: "cancelled" } });
  expect(broker.result(RESULT)).toEqual({ reply: { status: "cancelled" } });
});

test("a cancel before the claim, or on an older host's pairing, just drops it", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  expect(broker.cancel(RESULT)).toBe(true);
  expect(broker.claim(CONFIRMING_CLAIM)).toBeUndefined();
  broker.registerHost(HOST);
  broker.claim(CONFIRMING_CLAIM);
  expect(broker.cancel(RESULT)).toBe(true);
  // An older host knows no `cancelled`: it finds nothing and times out.
  expect(broker.result(RESULT)).toEqual(PENDING);
});

test("a confirmed pairing can no longer be cancelled", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  broker.claim(CONFIRMING_CLAIM);
  broker.confirm(CONFIRM);
  expect(broker.cancel(RESULT)).toBe(false);
  expect("ready" in broker.result(RESULT)).toBe(true);
});

test("an older host paired by a current phone hears nothing until the phone confirms, then collects the older claim with no confirmation", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(HOST);
  expect(broker.claim(CONFIRMING_CLAIM)?.response).toEqual({
    ...HOST_SIDE,
    confirm: true,
    hostOutdated: true,
  });
  expect(broker.result(RESULT)).toEqual(PENDING);
  broker.confirm(CONFIRM);
  expect(broker.result(RESULT)).toEqual({
    ready: {
      machineId: "mach-1",
      renews: false,
      phonePub: "phone-pub",
      phoneMac: "phone-mac",
      confirmMac: undefined,
    },
  });
});

test("an older host and an older phone pair on the claim alone, as before", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(HOST);
  expect(broker.result(RESULT)).toEqual(PENDING);
  expect(broker.claim(CLAIM)).toEqual(CLAIMED);
  expect(broker.result(RESULT)).toEqual({
    ready: {
      machineId: "mach-1",
      renews: false,
      phonePub: "phone-pub",
      phoneMac: "phone-mac",
      confirmMac: undefined,
    },
  });
  // Its token is being issued; an older host only knows to wait.
  expect(broker.result(RESULT)).toEqual(PENDING);
});

test("a refused claim is never ready, and the host's result reports the refusal, again if it lost the reply", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(CONFIRMING_HOST);
  // Refusing before any claim changes nothing.
  broker.refuse(RESULT.rendezvousId, "machine-exists");
  expect(broker.result(RESULT)).toEqual(PENDING);
  broker.claim(CONFIRMING_CLAIM);
  broker.refuse(RESULT.rendezvousId, "phone-outdated");
  expect(broker.confirm(CONFIRM)).toBeUndefined();
  expect(broker.cancel(RESULT)).toBe(false);
  const refused: PairingPoll = {
    reply: { status: "refused", reason: "phone-outdated" },
  };
  expect(broker.result(RESULT)).toEqual(refused);
  expect(broker.result(RESULT)).toEqual(refused);
  expect(broker.claim(CONFIRMING_CLAIM)).toBeUndefined();
});

test("a second claim after a successful one is rejected (single-use)", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(HOST);
  expect(broker.claim(CLAIM)).toEqual(CLAIMED);
  expect(broker.claim(CLAIM)).toBeUndefined();
});

test("TTL: once now reaches expiresAt, claim and result treat the pairing as gone", () => {
  const c = clock();
  const broker = new PairingBroker({ now: c.now, ttlMs: 300_000 });
  broker.registerHost(HOST);
  c.advance(300_000); // now === expiresAt → swept (expiresAt <= now)
  expect(broker.claim(CLAIM)).toBeUndefined();
  expect(broker.result(RESULT)).toEqual(PENDING);
});

test("a claim gives the phone's user a full TTL to compare the codes, and no more", () => {
  const c = clock();
  const broker = new PairingBroker({ now: c.now, ttlMs: 300_000 });
  broker.registerHost(CONFIRMING_HOST);
  c.advance(299_000);
  broker.claim(CONFIRMING_CLAIM);
  c.advance(299_000);
  expect(broker.result(RESULT)).toEqual(COMPARING);
  c.advance(1_000);
  // Expired unconfirmed: nothing to confirm, nothing ever issued.
  expect(broker.confirm(CONFIRM)).toBeUndefined();
  expect(broker.result(RESULT)).toEqual(PENDING);
});

test("maxPending: past the cap a new rendezvous displaces the oldest unclaimed one, and throws when only claimed ones are held; overwriting is not growth", () => {
  const broker = new PairingBroker({ now: clock().now, maxPending: 2 });
  const claimable = (rendezvousId: string): boolean =>
    broker.claim({ ...CLAIM, rendezvousId }) !== undefined;
  broker.registerHost({ ...HOST, rendezvousId: "rv-a" });
  broker.registerHost({ ...HOST, rendezvousId: "rv-b" });
  broker.registerHost({ ...HOST, rendezvousId: "rv-c" }); // displaces rv-a
  expect(claimable("rv-a")).toBe(false);
  expect(claimable("rv-b")).toBe(true);
  expect(claimable("rv-c")).toBe(true);
  // Both held pairings are claimed, waiting for their hosts.
  expect(() => broker.registerHost({ ...HOST, rendezvousId: "rv-d" })).toThrow(
    PairingBrokerError,
  );
  // Re-registering a rendezvous already in the map is an overwrite, not growth.
  expect(() =>
    broker.registerHost({ ...HOST, rendezvousId: "rv-b" }),
  ).not.toThrow();
});

test("a withdrawn claim waiting to tell its host gives way to a new registration", () => {
  const broker = new PairingBroker({
    now: clock().now,
    maxPending: 5,
    maxPendingPerClient: 1,
  });
  const from = { client: "198.51.100.7", renews: false };
  broker.registerHost({ ...CONFIRMING_HOST, rendezvousId: "rv-a" }, from);
  broker.claim({ ...CONFIRMING_CLAIM, rendezvousId: "rv-a" });
  // Claimed and comparing: it holds the client's one slot.
  expect(() =>
    broker.registerHost({ ...CONFIRMING_HOST, rendezvousId: "rv-b" }, from),
  ).toThrow(PairingBrokerError);
  broker.cancel({ rendezvousId: "rv-a" });
  expect(() =>
    broker.registerHost({ ...CONFIRMING_HOST, rendezvousId: "rv-b" }, from),
  ).not.toThrow();
});

test("a swept-away expired entry frees a slot for a new registration", () => {
  const c = clock();
  const broker = new PairingBroker({ now: c.now, ttlMs: 1_000, maxPending: 1 });
  broker.registerHost({ ...HOST, rendezvousId: "rv-a" });
  c.advance(1_000); // rv-a is now expired and swept on the next op
  expect(() =>
    broker.registerHost({ ...HOST, rendezvousId: "rv-b" }),
  ).not.toThrow();
});

test("re-claim floods never destroy an already-claimed pairing (F2)", () => {
  const broker = new PairingBroker({ now: clock().now, maxClaimAttempts: 5 });
  broker.registerHost(CONFIRMING_HOST);
  expect(broker.claim(CONFIRMING_CLAIM)).toBeDefined();
  // A burst of re-claims — benign phone retries after a lost 200, or a griefer —
  // must be cheap no-ops: a claimed entry is never purged before the host
  // collects it, so an honest pairing can't be knocked out mid-comparison.
  for (let attempt = 0; attempt < 10; attempt++)
    expect(broker.claim(CONFIRMING_CLAIM)).toBeUndefined();
  expect(broker.result(RESULT)).toEqual(COMPARING);
  expect(broker.confirm(CONFIRM)).toBeDefined();
  expect("ready" in broker.result(RESULT)).toBe(true);
});

test("a claim reports whether its host registered with the machine's token", () => {
  const broker = new PairingBroker({ now: clock().now });
  broker.registerHost(HOST, { client: "198.51.100.7", renews: true });
  expect(broker.claim(CLAIM)).toEqual({ ...CLAIMED, renews: true });
});

test("a client at its cap displaces its own oldest unclaimed pairing, never another client's or a claimed one", () => {
  const broker = new PairingBroker({
    now: clock().now,
    maxPending: 5,
    maxPendingPerClient: 2,
  });
  const host = (rendezvousId: string, client: string | undefined) =>
    broker.registerHost({ ...HOST, rendezvousId }, { client, renews: false });
  const claimable = (rendezvousId: string): boolean =>
    broker.claim({ ...CLAIM, rendezvousId }) !== undefined;
  host("victim", "198.51.100.7");
  host("f1", "203.0.113.9");
  expect(claimable("f1")).toBe(true); // claimed: it waits for its host
  host("f2", "203.0.113.9");
  host("f3", "203.0.113.9"); // at the cap: displaces f2, not the claimed f1
  host("f4", "203.0.113.9"); // displaces f3
  expect(claimable("f2")).toBe(false);
  expect(claimable("f3")).toBe(false);
  expect(claimable("f4")).toBe(true);
  // f1 and f4 are both claimed now: nothing of its own left to give up.
  expect(() => host("f5", "203.0.113.9")).toThrow(PairingBrokerError);
  expect(claimable("victim")).toBe(true);
});

test("with every slot held, a registration displaces the oldest unclaimed pairing of the client holding the most — never another's lone one, a claimed one, or a renewal", () => {
  const broker = new PairingBroker({
    now: clock().now,
    maxPending: 6,
    maxPendingPerClient: 4,
  });
  const host = (
    rendezvousId: string,
    client: string | undefined,
    renews = false,
  ) => broker.registerHost({ ...HOST, rendezvousId }, { client, renews });
  const claimable = (rendezvousId: string): boolean =>
    broker.claim({ ...CLAIM, rendezvousId }) !== undefined;
  host("a1", "198.51.100.7");
  host("r1", undefined, true); // a renewal: the host holds the machine's token
  host("b1", "203.0.113.9");
  host("b2", "203.0.113.9");
  host("b3", "203.0.113.9");
  host("n1", undefined); // every slot is held now
  host("c1", "192.0.2.1"); // displaces b1: 203.0.113.9 holds the most
  host("n2", undefined); // displaces b2
  // The no-address share (n1, n2; the renewal never gives way) is largest now.
  host("n3", undefined); // displaces n1
  for (const gone of ["b1", "b2", "n1"]) expect(claimable(gone)).toBe(false);
  for (const kept of ["a1", "r1", "b3", "c1", "n2", "n3"])
    expect(claimable(kept)).toBe(true);
});
