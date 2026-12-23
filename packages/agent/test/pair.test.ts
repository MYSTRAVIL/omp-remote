import { afterEach, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deviceTag,
  newIdentity,
  pairingConfirmation,
  pairingSas,
  phoneCommitment,
} from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import { PairClaimResponse, PairResultResponse } from "@omp-remote/protocol";
import type { MachineStore } from "../../../apps/aggregator/src/machine-store";
import { PairingBroker } from "../../../apps/aggregator/src/pairing";
import { AggregatorServer } from "../../../apps/aggregator/src/server";
import { dialAgent } from "../../../apps/aggregator/test/helpers/agent-socket";
import { tempMachineStore } from "../../../apps/aggregator/test/helpers/machines";
import {
  PairingCancelledError,
  PairingIncompleteError,
  PairingTimeoutError,
  performPairing,
} from "../src/pair";

const NAME_TAKEN =
  "A machine named machine-a is already on this server. If that is this machine, revoke it under Settings > Machines on this server, then pair again. Otherwise use a different --name.";

const FIXED_CODE = "9F3K-2M7Q-8B4T-5H6N";
const BASE_URL = "http://agg.example";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A temp file path, removed after the test. */
function tempPath(): string {
  const path = join(tmpdir(), `omp-pair-${crypto.randomUUID()}.json`);
  cleanups.push(() => rm(path, { force: true }));
  return path;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** What a fake server saw: `/pair/host` bodies and bearers, and the withdrawals. */
interface Seen {
  hostBodies: unknown[];
  hostAuth: (string | null)[];
  cancels: number;
}

/**
 * A `fetch` stand-in that serves `/pair/host` (answering as a server that
 * holds pairings until the phone confirms, unless `server: "older"`), returns
 * the given sequence of `/pair/result` bodies, one per poll, repeating the
 * last once exhausted, and counts `/pair/cancel`. `/pair/result` and
 * `/pair/cancel` take no bearer, so one sent there fails the test.
 */
function fakeFetch(
  results: unknown[],
  seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 },
  server: "current" | "older" = "current",
): typeof fetch {
  let resultCalls = 0;
  return (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const auth = new Headers(init?.headers).get("authorization");
    if (url.endsWith("/pair/host")) {
      seen.hostAuth.push(auth);
      seen.hostBodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(
        server === "current"
          ? { expiresAt: 123, confirm: true }
          : { expiresAt: 123 },
      );
    }
    if (auth !== null) throw new Error(`bearer sent to ${url}`);
    if (url.endsWith("/pair/result")) {
      const body = results[Math.min(resultCalls, results.length - 1)];
      resultCalls += 1;
      return jsonResponse(body);
    }
    if (url.endsWith("/pair/cancel")) {
      seen.cancels += 1;
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

/** A phone's side of a pairing with `machine-a` under `FIXED_CODE`. */
interface PhoneSide {
  phonePub: string;
  phoneMac: string;
  /** Its confirmation of the pairing, as it sends it on Codes match. */
  confirmMac: string;
}

/** A phone with a fresh identity, its claim MAC and its confirmation of a pairing with `hostPub`. */
async function phoneOf(hostPub: string): Promise<PhoneSide> {
  const phone = await newIdentity();
  const { mac: phoneMac } = await phoneCommitment(FIXED_CODE, phone.publicKey);
  const confirmMac = await pairingConfirmation(
    FIXED_CODE,
    "machine-a",
    hostPub,
    phone.publicKey,
  );
  return { phonePub: phone.publicKey, phoneMac, confirmMac };
}

/** A pairing store at a temp path, loaded, and its host key. */
async function hostStore(): Promise<{ store: PairingStore; hostPub: string }> {
  const store = new PairingStore(tempPath());
  await store.load();
  return { store, hostPub: store.self().publicKey };
}

test("performPairing shows the SAS on the claim, and trusts the device only once it confirms, before it reports success", async () => {
  const tokenPath = tempPath();
  const { store, hostPub } = await hostStore();
  const { phonePub, phoneMac, confirmMac } = await phoneOf(hostPub);

  const printed: string[] = [];
  const seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 };
  /** What the host had done at each wait while the phone was comparing. */
  const waits: { trusted: boolean; sasShown: boolean }[] = [];
  /** Whether the device was trusted when the pairing reported success. */
  let trustedWhenReported: boolean | undefined;
  const comparing = { status: "comparing", phonePub, phoneMac };
  const result = await performPairing({
    baseUrl: BASE_URL,
    fetch: fakeFetch(
      [
        { status: "pending" },
        comparing,
        comparing,
        {
          status: "confirmed",
          phonePub,
          phoneMac,
          confirmMac,
          agentToken: "agent-tok",
        },
      ],
      seen,
    ),
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: (line) => {
      printed.push(line);
      if (line.startsWith("Paired"))
        trustedWhenReported = store.peer(phonePub) !== undefined;
    },
    newCode: () => Promise.resolve(FIXED_CODE),
    sleep: async () => {
      waits.push({
        trusted: store.peers().length > 0,
        sasShown: printed.some((line) =>
          line.startsWith("Verification code: "),
        ),
      });
    },
    now: () => 0,
  });

  const expectedSas = await pairingSas(
    FIXED_CODE,
    "machine-a",
    hostPub,
    phonePub,
  );
  expect(result).toEqual({
    machineId: "machine-a",
    phonePub,
    sas: expectedSas,
    agentToken: "agent-tok",
  });
  // The host asks the server to hold the pairing until the phone confirms.
  expect(seen.hostBodies).toEqual([
    expect.objectContaining({ machineId: "machine-a", confirm: true }),
  ]);
  // A machine with no token yet registers as a new one: no bearer.
  expect(seen.hostAuth).toEqual([null]);
  expect(seen.cancels).toBe(0);
  // The SAS shows while the phone compares; nothing is trusted until it confirms.
  expect(waits).toEqual([
    { trusted: false, sasShown: false },
    { trusted: false, sasShown: true },
    { trusted: false, sasShown: true },
  ]);
  expect(printed).toEqual([
    `Pairing code: ${FIXED_CODE}`,
    "Enter this code in the omp-remote app to pair, then check that its verification code matches the one that appears here once the phone connects.",
    `Verification code: ${expectedSas}`,
    "If the phone shows the same verification code, tap Codes match there. Nothing is paired until you do.",
    `Paired machine-a with device ${await deviceTag(phonePub)}.`,
  ]);
  expect(await readFile(tokenPath, "utf8")).toBe("agent-tok");
  expect(store.peers().map((p) => p.id)).toContain(phonePub);
  // Trusted before success is reported, so a caller that stops as soon as
  // the pairing resolves cannot leave it untrusted.
  expect(trustedWhenReported).toBe(true);
});

test("performPairing presents the current token only when renewing; a join never sends it", async () => {
  for (const renew of [true, false]) {
    const tokenPath = tempPath();
    const current = "A".repeat(43);
    await writeFile(tokenPath, current);
    const { store, hostPub } = await hostStore();
    const { phonePub, phoneMac, confirmMac } = await phoneOf(hostPub);
    const seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 };
    await performPairing({
      baseUrl: BASE_URL,
      fetch: fakeFetch(
        [
          {
            status: "confirmed",
            phonePub,
            phoneMac,
            confirmMac,
            agentToken: "B".repeat(43),
          },
        ],
        seen,
      ),
      machineId: "machine-a",
      agentTokenPath: tokenPath,
      store,
      renew,
      print: () => {},
      newCode: () => Promise.resolve(FIXED_CODE),
      sleep: () => Promise.resolve(),
      now: () => 0,
    });
    // A join may name another server, which must never see this token.
    expect(seen.hostAuth).toEqual([renew ? `Bearer ${current}` : null]);
    expect(await readFile(tokenPath, "utf8")).toBe("B".repeat(43));
  }
});

/**
 * Run a pairing against `results` that must fail, with `expected` as the
 * rejection, and check it left nothing behind: no phone trusted, no token
 * stored, nothing served, no success line, and the pairing withdrawn.
 */
async function expectNothingPaired(
  results: (hostPub: string, phone: PhoneSide) => unknown[],
  expected: RegExp | string,
  server: "current" | "older" = "current",
): Promise<string[]> {
  const tokenPath = tempPath();
  const { store, hostPub } = await hostStore();
  const phone = await phoneOf(hostPub);
  const printed: string[] = [];
  const seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 };
  await expect(
    performPairing({
      baseUrl: BASE_URL,
      fetch: fakeFetch(results(hostPub, phone), seen, server),
      machineId: "machine-a",
      agentTokenPath: tokenPath,
      store,
      print: (line) => printed.push(line),
      newCode: () => Promise.resolve(FIXED_CODE),
      sleep: () => Promise.resolve(),
      now: () => 0,
    }),
  ).rejects.toThrow(expected);
  expect(store.peers()).toEqual([]);
  expect(await Bun.file(tokenPath).exists()).toBe(false);
  expect(printed.some((line) => line.startsWith("Paired"))).toBe(false);
  expect(seen.cancels).toBe(server === "current" ? 1 : 0);
  return printed;
}

test("performPairing rejects, trusts nobody and withdraws when the phone MAC is forged", async () => {
  const printed = await expectNothingPaired(
    (_hostPub, { phonePub }) => [
      {
        status: "comparing",
        phonePub,
        // A MAC from another identity: a swapped/forged commitment.
        phoneMac: "A".repeat(43),
      },
    ],
    /MAC verification failed/,
  );
  // No SAS is shown for a phone that failed its MAC.
  expect(printed.some((line) => line.startsWith("Verification code: "))).toBe(
    false,
  );
});

test("performPairing rejects a confirmation the phone did not make, even with a token", async () => {
  await expectNothingPaired(
    (_hostPub, { phonePub, phoneMac }) => [
      {
        status: "confirmed",
        phonePub,
        phoneMac,
        // A relay without the code cannot make the confirmation.
        confirmMac: "C".repeat(43),
        agentToken: "agent-tok",
      },
    ],
    /confirmation failed verification/,
  );
});

test("performPairing refuses a token handed over on the claim alone, before the phone confirmed", async () => {
  await expectNothingPaired(
    (_hostPub, { phonePub, phoneMac }) => [
      { status: "claimed", phonePub, phoneMac, agentToken: "agent-tok" },
    ],
    /before the phone confirmed/,
  );
});

test("performPairing stops at once with a rename hint when the server refuses the claim", async () => {
  await expectNothingPaired(
    () => [
      { status: "pending" },
      { status: "refused", reason: "machine-exists" },
    ],
    NAME_TAKEN,
  );
});

test("a cancel on the phone after the SAS ends the pairing with nothing paired", async () => {
  await expectNothingPaired(
    (_hostPub, { phonePub, phoneMac }) => [
      { status: "comparing", phonePub, phoneMac },
      { status: "cancelled" },
    ],
    "Pairing was cancelled on the phone, so nothing was paired.",
  );
});

test("a server too old to wait for the confirmation is refused before any code is shown", async () => {
  const printed = await expectNothingPaired(
    () => [{ status: "pending" }],
    "The server runs an older omp-remote that cannot wait for the phone to confirm the codes. Update omp-remote on the server, then pair again.",
    "older",
  );
  expect(printed).toEqual([]);
});

test("performPairing rejects with a timeout and withdraws when the claim never lands", async () => {
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 };
  let clock = 0;
  const failure = performPairing({
    baseUrl: BASE_URL,
    fetch: fakeFetch([{ status: "pending" }], seen),
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: () => {},
    newCode: () => Promise.resolve(FIXED_CODE),
    pollIntervalMs: 1,
    timeoutMs: 5,
    sleep: () => Promise.resolve(),
    now: () => {
      clock += 100;
      return clock;
    },
  });
  await expect(failure).rejects.toBeInstanceOf(PairingTimeoutError);
  await expect(failure).rejects.toThrow("The pairing code expired.");
  expect(store.peers()).toEqual([]);
  expect(seen.cancels).toBe(1);
});

test("performPairing keeps polling through network errors and 5xx replies, and says so once per outage", async () => {
  const tokenPath = tempPath();
  const { store, hostPub } = await hostStore();
  const { phonePub, phoneMac, confirmMac } = await phoneOf(hostPub);
  const comparing = { status: "comparing", phonePub, phoneMac };
  const answers = fakeFetch([
    comparing,
    {
      status: "confirmed",
      phonePub,
      phoneMac,
      confirmMac,
      agentToken: "agent-tok",
    },
  ]);
  const dropped = (): Promise<Response> =>
    Promise.reject(new Error("ECONNRESET"));
  /** One fault per poll; undefined lets the poll through. */
  const faults: ((() => Promise<Response>) | undefined)[] = [
    dropped,
    async () => new Response("bad gateway", { status: 502 }),
    undefined,
    async () => {
      const cut = new Response("{}");
      cut.text = () => Promise.reject(new Error("socket closed"));
      return cut;
    },
  ];
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    const fault = String(input).endsWith("/pair/result")
      ? faults.shift()
      : undefined;
    return fault === undefined ? answers(input, init) : fault();
  }) as typeof fetch;
  const printed: string[] = [];
  let waits = 0;
  const result = await performPairing({
    baseUrl: BASE_URL,
    fetch: flaky,
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: (line) => printed.push(line),
    newCode: () => Promise.resolve(FIXED_CODE),
    sleep: async () => {
      waits += 1;
    },
    now: () => 0,
  });
  expect(result.agentToken).toBe("agent-tok");
  // Each failed poll waits like any other.
  expect(waits).toBe(4);
  expect(printed.filter((line) => line.includes("trying again"))).toEqual([
    "Could not reach the server (ECONNRESET); trying again until the code expires.",
    "Could not reach the server (socket closed); trying again until the code expires.",
  ]);
});

test("performPairing gives up on a server it cannot reach only when the code expires, and at once on a reply no retry can fix", async () => {
  const run = async (
    reply: () => Promise<Response>,
  ): Promise<{ failure: unknown; polls: number }> => {
    const { store } = await hostStore();
    const seen: Seen = { hostBodies: [], hostAuth: [], cancels: 0 };
    const answers = fakeFetch([], seen);
    let polls = 0;
    let clock = 0;
    const failure: unknown = await performPairing({
      baseUrl: BASE_URL,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).endsWith("/pair/result"))
          return answers(input, init);
        polls += 1;
        return reply();
      }) as typeof fetch,
      machineId: "machine-a",
      agentTokenPath: tempPath(),
      store,
      print: () => {},
      newCode: () => Promise.resolve(FIXED_CODE),
      pollIntervalMs: 10,
      timeoutMs: 30,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(seen.cancels).toBe(1);
    expect(store.peers()).toEqual([]);
    return { failure, polls };
  };
  const unreachable = await run(() => Promise.reject(new Error("offline")));
  expect(unreachable.failure).toBeInstanceOf(PairingTimeoutError);
  expect(unreachable.polls).toBe(3);
  const denied = await run(async () => new Response("no", { status: 403 }));
  expect(String(denied.failure)).toContain("pair/result failed: 403");
  expect(denied.polls).toBe(1);
});

/** A real aggregator with a pairing broker, stopped after the test. */
async function realServer(): Promise<{
  http: string;
  machines: MachineStore;
}> {
  const machines = await tempMachineStore();
  const server = new AggregatorServer({
    machines,
    port: 0,
    pairing: new PairingBroker(),
  });
  server.start();
  cleanups.push(() => server.stop());
  return { http: `http://127.0.0.1:${server.boundPort}`, machines };
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * The owner's phone against a real server, holding `FIXED_CODE`: it claims
 * (as a current phone that confirms, or an older one), then confirms or
 * cancels. Each step resolves to the HTTP status it got.
 */
async function phoneAt(http: string): Promise<{
  phonePub: string;
  claim(opts?: { older?: boolean }): Promise<number>;
  confirm(): Promise<number>;
  cancel(): Promise<number>;
}> {
  const phone = await newIdentity();
  const { rendezvousId, mac } = await phoneCommitment(
    FIXED_CODE,
    phone.publicKey,
  );
  let claimed: PairClaimResponse | undefined;
  return {
    phonePub: phone.publicKey,
    async claim({ older = false } = {}) {
      const res = await postJson(`${http}/pair/claim`, {
        rendezvousId,
        phonePub: phone.publicKey,
        phoneMac: mac,
        ...(older ? {} : { confirm: true }),
      });
      if (res.ok) claimed = PairClaimResponse.parse(await res.json());
      else await res.text();
      return res.status;
    },
    async confirm() {
      if (claimed === undefined) throw new Error("the phone has not claimed");
      const res = await postJson(`${http}/pair/confirm`, {
        rendezvousId,
        confirmMac: await pairingConfirmation(
          FIXED_CODE,
          claimed.machineId,
          claimed.hostPub,
          phone.publicKey,
        ),
      });
      await res.text();
      return res.status;
    },
    async cancel() {
      const res = await postJson(`${http}/pair/cancel`, { rendezvousId });
      await res.text();
      return res.status;
    },
  };
}

/**
 * A `sleep` that runs the phone's next step at each wait of the host, and
 * fails the pairing should the host wait once more than the script has steps,
 * so a host that never stops fails the test instead of hanging it.
 */
function scripted(steps: (() => Promise<unknown>)[]): () => Promise<void> {
  return async () => {
    const step = steps.shift();
    if (step === undefined) throw new Error("the host waited past the script");
    await step();
  };
}

/** Resolves once `socket` opens; rejects if it closes first. */
function opened(socket: WebSocket): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  socket.addEventListener("open", () => resolve(), { once: true });
  socket.addEventListener("close", () => reject(new Error("closed")), {
    once: true,
  });
  return promise;
}

/** Close `socket` and wait for it, so no client socket outlives its server. */
async function closeSocket(socket: WebSocket): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  socket.addEventListener("close", () => resolve(), { once: true });
  socket.close();
  await promise;
}

test("against a real server, a cancel on the phone after the SAS leaves no trusted phone on the host and no machine on the server", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  const printed: string[] = [];
  const statuses: number[] = [];
  /** What the host and server held as the user pressed Cancel. */
  let atCancel: { sasShown: boolean; trusted: number; machines: number } = {
    sasShown: false,
    trusted: -1,
    machines: -1,
  };
  await expect(
    performPairing({
      baseUrl: http,
      fetch,
      machineId: "machine-a",
      agentTokenPath: tokenPath,
      store,
      print: (line) => printed.push(line),
      newCode: () => Promise.resolve(FIXED_CODE),
      sleep: scripted([
        async () => statuses.push(await phone.claim()),
        async () => {
          atCancel = {
            sasShown: printed.some((line) =>
              line.startsWith("Verification code: "),
            ),
            trusted: store.peers().length,
            machines: machines.list().length,
          };
          statuses.push(await phone.cancel());
        },
      ]),
      now: () => 0,
    }),
  ).rejects.toBeInstanceOf(PairingCancelledError);
  expect(statuses).toEqual([200, 204]);
  expect(atCancel).toEqual({ sasShown: true, trusted: 0, machines: 0 });
  expect(printed.some((line) => line.startsWith("Paired"))).toBe(false);
  expect(store.peers()).toEqual([]);
  expect(await Bun.file(tokenPath).exists()).toBe(false);
  expect(machines.list()).toEqual([]);
  // Nothing is left to confirm.
  expect(await phone.confirm()).toBe(404);
  expect(machines.list()).toEqual([]);
});

test("against a real server, Codes match on the phone completes the pairing, and the agent's token opens /agent", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  const statuses: number[] = [];
  let beforeConfirm: { trusted: number; machines: number } = {
    trusted: -1,
    machines: -1,
  };
  const result = await performPairing({
    baseUrl: http,
    fetch,
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: () => {},
    newCode: () => Promise.resolve(FIXED_CODE),
    sleep: scripted([
      async () => statuses.push(await phone.claim()),
      async () => {
        beforeConfirm = {
          trusted: store.peers().length,
          machines: machines.list().length,
        };
        statuses.push(await phone.confirm());
      },
    ]),
    now: () => 0,
  });
  expect(statuses).toEqual([200, 204]);
  expect(beforeConfirm).toEqual({ trusted: 0, machines: 0 });
  expect(result.phonePub).toBe(phone.phonePub);
  expect(store.peer(phone.phonePub)).toBeDefined();
  expect(store.peers().map((p) => p.id)).toEqual([phone.phonePub]);
  const token = await readFile(tokenPath, "utf8");
  expect(token).toBe(result.agentToken);
  expect(machines.authenticate(token)).toBe("machine-a");
  const agent = dialAgent(http.replace(/^http/, "ws"), token);
  await opened(agent);
  await closeSocket(agent);
});

test("against a real server, losing the reply that carries the token does not cost the pairing: the next poll gets the same token", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  /** The token in the reply the host never saw. */
  let lost: string | undefined;
  const lossy = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetch(input, init);
    if (lost !== undefined || !String(input).endsWith("/pair/result"))
      return res;
    const reply = PairResultResponse.parse(await res.clone().json());
    if (reply.status !== "confirmed") return res;
    lost = reply.agentToken;
    throw new Error("ECONNRESET");
  }) as typeof fetch;
  const result = await performPairing({
    baseUrl: http,
    fetch: lossy,
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: () => {},
    newCode: () => Promise.resolve(FIXED_CODE),
    sleep: scripted([
      async () => expect(await phone.claim()).toBe(200),
      async () => expect(await phone.confirm()).toBe(204),
      async () => {},
    ]),
    now: () => 0,
  });
  expect(lost).toBeDefined();
  expect(result.agentToken).toBe(lost ?? "");
  expect(await readFile(tokenPath, "utf8")).toBe(result.agentToken);
  expect(machines.authenticate(result.agentToken)).toBe("machine-a");
  expect(machines.list()).toHaveLength(1);
  expect(store.peer(phone.phonePub)).toBeDefined();
});

test("against a real server, a re-pair the phone cancels keeps the machine's current token and its connection", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const current = await machines.issue("machine-a", Date.now());
  await writeFile(tokenPath, current);
  const old = dialAgent(http.replace(/^http/, "ws"), current);
  await opened(old);
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  await expect(
    performPairing({
      baseUrl: http,
      fetch,
      machineId: "machine-a",
      agentTokenPath: tokenPath,
      store,
      renew: true,
      print: () => {},
      newCode: () => Promise.resolve(FIXED_CODE),
      sleep: scripted([
        async () => expect(await phone.claim()).toBe(200),
        async () => expect(await phone.cancel()).toBe(204),
      ]),
      now: () => 0,
    }),
  ).rejects.toBeInstanceOf(PairingCancelledError);
  expect(await readFile(tokenPath, "utf8")).toBe(current);
  expect(machines.authenticate(current)).toBe("machine-a");
  expect(machines.list().map((m) => m.renewalHash)).toEqual([undefined]);
  expect(old.readyState).toBe(WebSocket.OPEN);
  expect(store.peers()).toEqual([]);
  await closeSocket(old);
});

test("against a real server, an older phone that cannot confirm is refused at its claim, and the host says to update the app", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  const failure = performPairing({
    baseUrl: http,
    fetch,
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: () => {},
    newCode: () => Promise.resolve(FIXED_CODE),
    sleep: scripted([
      async () => expect(await phone.claim({ older: true })).toBe(409),
    ]),
    now: () => 0,
  });
  await expect(failure).rejects.toBeInstanceOf(PairingIncompleteError);
  await expect(failure).rejects.toThrow(
    "The omp-remote app on the phone is too old to confirm a pairing, so nothing was paired. Close and reopen the app so it updates, then pair again.",
  );
  expect(store.peers()).toEqual([]);
  expect(await Bun.file(tokenPath).exists()).toBe(false);
  expect(machines.list()).toEqual([]);
});

test("against a real server, a phone that claims but never confirms times out with the update hint, and a late confirmation pairs nothing", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  let clock = 0;
  const failure = performPairing({
    baseUrl: http,
    fetch,
    machineId: "machine-a",
    agentTokenPath: tokenPath,
    store,
    print: () => {},
    newCode: () => Promise.resolve(FIXED_CODE),
    timeoutMs: 10,
    // The phone claims at once, then its user never answers.
    sleep: scripted([
      async () => expect(await phone.claim()).toBe(200),
      async () => {
        clock += 5;
      },
      async () => {
        clock += 5;
      },
    ]),
    now: () => clock,
  });
  await expect(failure).rejects.toBeInstanceOf(PairingTimeoutError);
  await expect(failure).rejects.toThrow(
    "If you tapped Codes match there, update the omp-remote app on the phone (close and reopen it), then pair again.",
  );
  // The host withdrew the pairing: confirming now issues no token.
  expect(await phone.confirm()).toBe(404);
  expect(machines.list()).toEqual([]);
  expect(store.peers()).toEqual([]);
  expect(await Bun.file(tokenPath).exists()).toBe(false);
});

test("against a real server, pairing under another machine's name fails with the fix as soon as the phone's claim is refused", async () => {
  const { http, machines } = await realServer();
  const tokenPath = tempPath();
  const taken = await machines.issue("machine-a", Date.now());
  const { store } = await hostStore();
  const phone = await phoneAt(http);
  const claims: number[] = [];
  await expect(
    performPairing({
      baseUrl: http,
      fetch,
      machineId: "machine-a",
      agentTokenPath: tokenPath,
      store,
      print: () => {},
      newCode: () => Promise.resolve(FIXED_CODE),
      // The phone claims during the host's first wait; a host never told of
      // the refusal would wait again and fail the script.
      sleep: scripted([async () => claims.push(await phone.claim())]),
      now: () => 0,
    }),
  ).rejects.toThrow(NAME_TAKEN);
  expect(claims).toEqual([409]);
  // The machine holding the name keeps its token; the newcomer stores none.
  expect(machines.authenticate(taken)).toBe("machine-a");
  expect(await Bun.file(tokenPath).exists()).toBe(false);
});
