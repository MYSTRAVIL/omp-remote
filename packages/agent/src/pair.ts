import { writeFileAtomic } from "@omp-remote/config";
import {
  deviceTag,
  hostCommitment,
  newPairingCode,
  pairingSas,
  verifyPairingConfirmation,
  verifyPeerMac,
} from "@omp-remote/crypto";
import type { PairingStore } from "@omp-remote/crypto/pairing-store";
import { PairHostResponse, PairResultResponse } from "@omp-remote/protocol";
import { readSecret } from "@omp-remote/protocol/ipc";

/**
 * Everything `performPairing` needs, with the impure edges (network, clock,
 * sleep, code generation, output) injected so the ceremony can be exercised
 * without real timers or sockets.
 */
export interface PairingDeps {
  baseUrl: string;
  fetch: typeof fetch;
  machineId: string;
  /**
   * Where to store the `/agent` token the aggregator issues on the device's
   * claim (owner-only, 0600); the next uplink dial presents it.
   */
  agentTokenPath: string;
  /**
   * The devices this machine trusts. A paired device is added to them, and
   * the running agent serves it from its next look at the store.
   */
  store: PairingStore;
  /**
   * Present the token already at `agentTokenPath` on `/pair/host`, so the
   * claim may replace this machine's token. Set it only when pairing with the
   * server that issued that token (`run`, `pair`), never on `join`, which may
   * name another server that must not see it.
   */
  renew?: boolean;
  print: (line: string) => void;
  /** Defaults to `newPairingCode`; injected in tests to fix the code. */
  newCode?: () => Promise<string>;
  /** How often to poll `/pair/result` while waiting for the device. */
  pollIntervalMs?: number;
  /**
   * How long to wait for the device's claim, and again from the claim for its
   * user to confirm the codes, before giving up.
   */
  timeoutMs?: number;
  /** Injected in tests so no wall-clock timer is used. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to `Date.now`; injected in tests for a deterministic clock. */
  now?: () => number;
}

export interface PairingResult {
  machineId: string;
  phonePub: string;
  sas: string;
  /** This machine's new `/agent` token, as stored at `agentTokenPath`. */
  agentToken: string;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 300_000;
/** A poll with no answer by then (a dropped network can stay silent) has failed. */
const POLL_ANSWER_MS = 15_000;

const UNCONFIRMED =
  "The phone did not confirm the verification code in time, so nothing was paired. If you tapped Codes match there, update the omp-remote app on the phone (close and reopen it), then pair again.";
const PHONE_OUTDATED =
  "The omp-remote app on the phone is too old to confirm a pairing, so nothing was paired. Close and reopen the app so it updates, then pair again.";
const SERVER_OUTDATED =
  "The server runs an older omp-remote that cannot wait for the phone to confirm the codes. Update omp-remote on the server, then pair again.";
const AWAITING_CONFIRMATION =
  "If the phone shows the same verification code, tap Codes match there. Nothing is paired until you do.";

/**
 * The pairing ended with nothing paired, in a way a fresh code can fix: the
 * code expired, the phone's user cancelled, or the phone's app is too old.
 * `omp-remote run` shows a fresh code instead of exiting.
 */
export class PairingIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingIncompleteError";
  }
}

/**
 * No phone claimed the pairing code before it expired, or (`claimed`) a phone
 * claimed it but its user did not confirm the codes in time.
 */
export class PairingTimeoutError extends PairingIncompleteError {
  constructor(readonly claimed = false) {
    super(claimed ? UNCONFIRMED : "The pairing code expired.");
    this.name = "PairingTimeoutError";
  }
}

/** The phone's user cancelled the pairing (the codes differed, or they changed their mind). */
export class PairingCancelledError extends PairingIncompleteError {
  constructor() {
    super("Pairing was cancelled on the phone, so nothing was paired.");
    this.name = "PairingCancelledError";
  }
}

/** The phone's side once its user confirmed the codes, every MAC verified. */
interface ConfirmedPhone {
  phonePub: string;
  sas: string;
  agentToken: string;
}

/**
 * Drive the host side of the brokered pairing ceremony end to end: register a
 * pending pairing with the aggregator and show the operator the code, poll
 * for the device's claim, verify the device's role-tagged MAC against the
 * code and show the SAS, then wait for the device's user to confirm the codes
 * match. Only once the device's confirmation verifies under the code (so the
 * relay cannot forge it) does it store the machine's new `/agent` token and
 * add the device to the store, before it reports success. The server issues
 * that token only on the device's confirmation too, so a pairing the device
 * cancels, or that times out, leaves nothing on either side; this withdraws
 * the pairing on any failure, so a device that confirms late finds nothing
 * to confirm.
 *
 * Only the code yields the rendezvous id; with `renew`, the machine presents
 * its current token on `/pair/host`, since the server lets a pairing replace
 * an existing machine's token only then (a machine whose token is gone or
 * unreadable pairs as a new one). A refusal, a cancel, a timeout, or a server
 * too old to wait for the confirmation rejects with what to do, in one line.
 *
 * A poll that fails on the way (a network error, a 5xx) is not an answer: the
 * next one asks again, until the code expires. The server repeats the outcome,
 * token included, to a host whose reply was lost.
 */
export async function performPairing(
  deps: PairingDeps,
): Promise<PairingResult> {
  const {
    baseUrl,
    fetch: doFetch,
    machineId,
    agentTokenPath,
    store,
    renew = false,
    print,
    newCode = newPairingCode,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sleep = Bun.sleep,
    now = Date.now,
  } = deps;

  await store.load();
  const hostPub = store.self().publicKey;
  const code = await newCode();
  const { rendezvousId, mac: hostMac } = await hostCommitment(
    code,
    machineId,
    hostPub,
  );

  const headers = { "content-type": "application/json" } as const;
  const current = renew
    ? await readSecret(agentTokenPath).catch(() => undefined)
    : undefined;

  const hostRes = await doFetch(`${baseUrl}/pair/host`, {
    method: "POST",
    headers:
      current === undefined
        ? headers
        : { ...headers, authorization: `Bearer ${current}` },
    body: JSON.stringify({
      machineId,
      rendezvousId,
      hostPub,
      hostMac,
      confirm: true,
    }),
  });
  if (!hostRes.ok) throw new Error(`pair/host failed: ${hostRes.status}`);
  // An older server would issue the token on the claim, before the codes
  // are compared: pair through it only once it is updated.
  if (PairHostResponse.parse(await hostRes.json()).confirm !== true)
    throw new Error(SERVER_OUTDATED);

  print(`Pairing code: ${code}`);
  print(
    "Enter this code in the omp-remote app to pair, then check that its verification code matches the one that appears here once the phone connects.",
  );

  /** The last poll failed on its way, and the operator was told. */
  let unreachable = false;
  /** One poll's answer, or undefined when it failed in a way the next may not. */
  const pollResult = async (): Promise<PairResultResponse | undefined> => {
    let status: number;
    let body: string;
    try {
      const res = await doFetch(`${baseUrl}/pair/result`, {
        method: "POST",
        headers,
        body: JSON.stringify({ rendezvousId }),
        signal: AbortSignal.timeout(POLL_ANSWER_MS),
      });
      status = res.status;
      if (status >= 500) throw new Error(`status ${status}`);
      body = await res.text();
    } catch (err) {
      if (!unreachable)
        print(
          `Could not reach the server (${err instanceof Error ? err.message : String(err)}); trying again until the code expires.`,
        );
      unreachable = true;
      return undefined;
    }
    unreachable = false;
    if (status !== 200) throw new Error(`pair/result failed: ${status}`);
    return PairResultResponse.parse(JSON.parse(body));
  };

  const waitForConfirmation = async (): Promise<ConfirmedPhone> => {
    let deadline = now() + timeoutMs;
    /** The phone the SAS was shown for, once its MAC verified. */
    let shown: { phonePub: string; sas: string } | undefined;
    for (;;) {
      if (now() >= deadline) throw new PairingTimeoutError(shown !== undefined);
      const result = await pollResult();
      if (result === undefined) {
        await sleep(pollIntervalMs);
        continue;
      }
      if (result.status === "refused")
        throw result.reason === "phone-outdated"
          ? new PairingIncompleteError(PHONE_OUTDATED)
          : new Error(
              `A machine named ${machineId} is already on this server. If that is this machine, revoke it under Settings > Machines on this server, then pair again. Otherwise use a different --name.`,
            );
      if (result.status === "cancelled") throw new PairingCancelledError();
      if (result.status === "claimed")
        throw new Error(
          "the server issued this machine's token before the phone confirmed the codes; not pairing",
        );
      if (result.status === "comparing" || result.status === "confirmed") {
        if (shown === undefined) {
          if (
            !(await verifyPeerMac(
              code,
              "phone",
              result.phonePub,
              result.phoneMac,
            ))
          )
            throw new Error(
              "phone MAC verification failed, possibly a MITM; not pairing",
            );
          shown = {
            phonePub: result.phonePub,
            sas: await pairingSas(code, machineId, hostPub, result.phonePub),
          };
          print(`Verification code: ${shown.sas}`);
          if (result.status === "comparing") {
            print(AWAITING_CONFIRMATION);
            // The phone's user gets as long to compare as the phone had to claim.
            deadline = now() + timeoutMs;
          }
        }
        if (result.status === "confirmed") {
          // Over the phone whose SAS was shown, whatever the relay says now.
          if (
            !(await verifyPairingConfirmation(
              code,
              machineId,
              hostPub,
              shown.phonePub,
              result.confirmMac,
            ))
          )
            throw new Error(
              "the phone's confirmation failed verification, possibly a MITM; not pairing",
            );
          return { ...shown, agentToken: result.agentToken };
        }
      }
      await sleep(pollIntervalMs);
    }
  };

  let confirmed: ConfirmedPhone;
  try {
    confirmed = await waitForConfirmation();
  } catch (err) {
    // Withdraw, so a phone that confirms late finds nothing to confirm and
    // the server issues no token. Best effort: it expires anyway.
    await doFetch(`${baseUrl}/pair/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ rendezvousId }),
    })
      .then((res) => res.text())
      .catch(() => "");
    throw err;
  }

  const { phonePub, sas, agentToken } = confirmed;
  await writeFileAtomic(agentTokenPath, agentToken);
  await store.trust({ id: phonePub, publicKey: phonePub });
  // The tag is the Device ID the app and `omp-remote devices` show.
  print(`Paired ${machineId} with device ${await deviceTag(phonePub)}.`);

  return { machineId, phonePub, sas, agentToken };
}
