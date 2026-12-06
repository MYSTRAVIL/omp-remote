import { expect, test } from "bun:test";
import {
  hostCommitment,
  newIdentity,
  pairingSas,
  verifyPairingConfirmation,
} from "@omp-remote/crypto";
import {
  PairCancelRequest,
  PairClaimRequest,
  PairConfirmRequest,
} from "@omp-remote/protocol";
import {
  MachineExistsError,
  type PairDeps,
  cancelPairing,
  claimPairing,
  confirmPairing,
} from "../src/core/pair";
import { loadPairedMachines, savePairing } from "../src/core/pairing-browser";

/** A Map-backed `localStorage` pair for the pairing blob (no DOM, no network). */
function storage(): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
} {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

// Fixed codes keep the ceremony deterministic; `WRONG_CODE` models a relay that
// committed the host key under a code the phone never typed.
const CODE = "9F3K-2M7Q-8T4V-5X1Z";
const WRONG_CODE = "0R2S-4T6V-8W0X-2Y4Z";

/** What the relay saw the phone send, by route, with the bearer it carried. */
interface Sent {
  claims: PairClaimRequest[];
  confirms: { body: PairConfirmRequest; bearer: string | null }[];
  cancels: PairCancelRequest[];
}

/**
 * A relay double: answers `/pair/claim` as the host, echoing `machineId` +
 * `hostPub` + a `hostMac` committed under `commitCode` (passing
 * `commitCode !== CODE` models the swapped-key relay), plus `extra` (what a
 * current server adds); answers `/pair/confirm` with `confirmStatus`; records
 * everything in `sent`.
 */
function relay(
  hostPub: string,
  commitCode: string,
  sent: Sent,
  extra: Record<string, unknown> = { confirm: true },
  confirmStatus = 204,
): PairDeps["fetch"] {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body: unknown = JSON.parse(String(init?.body));
    if (path === "/pair/claim") {
      sent.claims.push(PairClaimRequest.parse(body));
      const { mac: hostMac } = await hostCommitment(commitCode, "m1", hostPub);
      return Response.json({ machineId: "m1", hostPub, hostMac, ...extra });
    }
    if (path === "/pair/confirm") {
      sent.confirms.push({
        body: PairConfirmRequest.parse(body),
        bearer: new Headers(init?.headers).get("authorization"),
      });
      return confirmStatus === 409
        ? Response.json(
            { error: "machine-exists", machineId: "m1" },
            { status: 409 },
          )
        : new Response(null, { status: confirmStatus });
    }
    if (path === "/pair/cancel") {
      sent.cancels.push(PairCancelRequest.parse(body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${path}`);
  }) as PairDeps["fetch"];
}

function sent(): Sent {
  return { claims: [], confirms: [], cancels: [] };
}

test("claimPairing claims as a phone that confirms, verifies the host MAC, and returns the confirmation for later; it trusts the machine only once saved", async () => {
  const host = await newIdentity();
  const store = storage();
  const seen = sent();
  const deps: PairDeps = {
    baseUrl: "https://agg.test",
    fetch: relay(host.publicKey, CODE, seen),
    token: "sess.tok",
    getItem: store.getItem,
    setItem: store.setItem,
  };

  const result = await claimPairing(deps, CODE);

  // The phone committed to its freshly-minted key; the returned SAS MUST be the
  // one derived over (host, phone) under the same code the phone claimed with.
  const claim = seen.claims[0];
  if (claim === undefined) throw new Error("claim was never posted");
  expect(claim.confirm).toBe(true);
  const { phonePub, rendezvousId } = claim;
  expect(result).toEqual({
    machineId: "m1",
    hostPub: host.publicKey,
    sas: await pairingSas(CODE, "m1", host.publicKey, phonePub),
    answer: {
      rendezvousId,
      confirmMac: expect.any(String),
      hostOutdated: false,
    },
  });
  // The claim sends no confirmation: that waits for Codes match.
  expect(seen.confirms).toEqual([]);
  expect(
    await verifyPairingConfirmation(
      CODE,
      "m1",
      host.publicKey,
      phonePub,
      result.answer?.confirmMac ?? "",
    ),
  ).toBe(true);

  // Claimed is not trusted: nothing is paired until the user matches the SAS.
  expect(await loadPairedMachines(store.getItem)).toEqual([]);
  savePairing(store.getItem, store.setItem, result.machineId, result.hostPub);
  const machines = await loadPairedMachines(store.getItem);
  expect(machines.map((m) => m.machineId)).toEqual(["m1"]);
});

test("a server older than the confirmation takes no answer; an older host is flagged", async () => {
  const host = await newIdentity();
  const store = storage();
  const deps = (extra: Record<string, unknown>): PairDeps => ({
    baseUrl: "https://agg.test",
    fetch: relay(host.publicKey, CODE, sent(), extra),
    token: "sess.tok",
    getItem: store.getItem,
    setItem: store.setItem,
  });
  expect((await claimPairing(deps({}), CODE)).answer).toBeUndefined();
  expect(
    (await claimPairing(deps({ confirm: true, hostOutdated: true }), CODE))
      .answer?.hostOutdated,
  ).toBe(true);
});

test("claimPairing rejects a host MAC forged under a different code, and withdraws the claim", async () => {
  const host = await newIdentity();
  const store = storage();
  const seen = sent();
  const deps: PairDeps = {
    baseUrl: "https://agg.test",
    fetch: relay(host.publicKey, WRONG_CODE, seen),
    token: "sess.tok",
    getItem: store.getItem,
    setItem: store.setItem,
  };

  await expect(claimPairing(deps, CODE)).rejects.toThrow(
    /host verification failed/,
  );
  // The swapped key was refused before any trust was granted: nothing is paired,
  // and the host stops waiting.
  expect(await loadPairedMachines(store.getItem)).toEqual([]);
  expect(seen.cancels).toEqual([
    { rendezvousId: seen.claims[0]?.rendezvousId ?? "" },
  ]);
  expect(seen.confirms).toEqual([]);
});

test("confirmPairing sends the confirmation with the session; a machine added meanwhile or a pairing gone says so", async () => {
  const host = await newIdentity();
  const store = storage();
  const claimDeps: PairDeps = {
    baseUrl: "https://agg.test",
    fetch: relay(host.publicKey, CODE, sent()),
    token: "sess.tok",
    getItem: store.getItem,
    setItem: store.setItem,
  };
  const { answer } = await claimPairing(claimDeps, CODE);
  if (answer === undefined) throw new Error("expected an answer");

  const seen = sent();
  await confirmPairing(
    {
      baseUrl: "https://agg.test",
      fetch: relay(host.publicKey, CODE, seen),
      token: "sess.tok",
    },
    answer,
  );
  expect(seen.confirms).toEqual([
    {
      body: {
        rendezvousId: answer.rendezvousId,
        confirmMac: answer.confirmMac,
      },
      bearer: "Bearer sess.tok",
    },
  ]);

  const failing = (status: number) =>
    confirmPairing(
      {
        baseUrl: "https://agg.test",
        fetch: relay(host.publicKey, CODE, sent(), {}, status),
        token: "sess.tok",
      },
      answer,
    );
  await expect(failing(409)).rejects.toBeInstanceOf(MachineExistsError);
  await expect(failing(404)).rejects.toThrow("pairing confirm failed: 404");
});

test("cancelPairing withdraws by rendezvous, and never rejects when the server is unreachable", async () => {
  const seen = sent();
  await cancelPairing(
    { baseUrl: "https://agg.test", fetch: relay("x", CODE, seen) },
    { rendezvousId: "r".repeat(43) },
  );
  expect(seen.cancels).toEqual([{ rendezvousId: "r".repeat(43) }]);
  await cancelPairing(
    {
      baseUrl: "https://agg.test",
      fetch: (async (
        _input: string | URL | Request,
        _init?: RequestInit,
      ): Promise<Response> => {
        throw new TypeError("offline");
      }) as PairDeps["fetch"],
    },
    { rendezvousId: "r".repeat(43) },
  );
});
