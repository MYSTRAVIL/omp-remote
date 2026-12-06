import {
  pairingConfirmation,
  pairingSas,
  phoneCommitment,
  verifyPeerMac,
} from "@omp-remote/crypto";
import { PairClaimResponse } from "@omp-remote/protocol";
import { z } from "zod";
import { loadOrCreateIdentity } from "./pairing-browser";

/**
 * Dependencies of the phone-side pairing claim, injected so the flow is testable
 * without a DOM or network: the aggregator base URL, a `fetch`, the WebAuthn
 * session `token` (the `/pair/claim` and `/pair/confirm` routes are
 * session-gated, like `/push/subscription`), and the storage accessors
 * backing the pairing blob.
 */
export interface PairDeps {
  baseUrl: string;
  fetch: typeof fetch;
  token: string;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

/**
 * How this phone answers the host, through the server, once its user has
 * compared the codes: {@link confirmPairing} or {@link cancelPairing}.
 */
export interface PairAnswer {
  readonly rendezvousId: string;
  /** The confirmation MAC under the code; sent only when the codes match. */
  readonly confirmMac: string;
  /**
   * The host runs an older omp-remote: it shows its code only after the
   * phone confirms, so there is nothing to compare before.
   */
  readonly hostOutdated: boolean;
}

/**
 * A pairing the host proved under the code but this browser does not trust
 * yet: its host key is saved (`savePairing`) only once the user confirms that
 * `sas` matches the one the host shows, and `answer` has told the host so.
 */
export interface ClaimedPairing {
  readonly machineId: string;
  readonly hostPub: string;
  readonly sas: string;
  /**
   * How to answer the host; undefined when the server is older and takes no
   * answer (its host was given the machine's token on the claim).
   */
  readonly answer?: PairAnswer;
}

/** `/pair/claim`'s or `/pair/confirm`'s 409 when the pairing would replace a machine already on the server. */
const MachineExists = z.object({
  error: z.literal("machine-exists"),
  machineId: z.string(),
});

/** The server already has a machine named `machineId`; the pairing replaced nothing. */
export class MachineExistsError extends Error {
  constructor(readonly machineId: string) {
    super(`a machine named ${machineId} is already on this server`);
    this.name = "MachineExistsError";
  }
}

/** A 409 naming a machine the server already has, as a {@link MachineExistsError}. */
async function machineExists(
  res: Response,
): Promise<MachineExistsError | undefined> {
  if (res.status !== 409) return undefined;
  const conflict = MachineExists.safeParse(
    await res.json().catch(() => undefined),
  );
  return conflict.success
    ? new MachineExistsError(conflict.data.machineId)
    : undefined;
}

/**
 * Claim a pending pairing the operator started on a host, binding this phone to
 * that host end-to-end through the content-blind aggregator (spec §7, §12).
 *
 * The phone commits to its own public key under the out-of-band `code`, POSTs
 * the claim, then verifies the host's role-tagged MAC over the key the relay
 * handed back. A relay that swapped the host key cannot forge that MAC without
 * the code, so a mismatch aborts here, and withdraws the claim so the host
 * stops waiting. Only the phone's own identity is stored (minted on first
 * use); the host key is NOT: the caller saves it once the user has matched
 * the returned SAS against the host's and the answer confirmed it, since
 * whoever made the code (a link's sender, say) can also produce a valid MAC.
 * A 409 naming a machine the server already has throws
 * {@link MachineExistsError}.
 */
export async function claimPairing(
  deps: PairDeps,
  code: string,
): Promise<ClaimedPairing> {
  const identity = await loadOrCreateIdentity(deps.getItem, deps.setItem);
  const phonePub = identity.publicKey;
  const { rendezvousId, mac: phoneMac } = await phoneCommitment(code, phonePub);
  const res = await deps.fetch(`${deps.baseUrl}/pair/claim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deps.token}`,
    },
    body: JSON.stringify({ rendezvousId, phonePub, phoneMac, confirm: true }),
  });
  const conflict = await machineExists(res);
  if (conflict !== undefined) throw conflict;
  if (!res.ok) throw new Error(`pairing claim failed: ${res.status}`);
  const claim = PairClaimResponse.parse(await res.json());
  if (
    !(await verifyPeerMac(
      code,
      "host",
      claim.hostPub,
      claim.hostMac,
      claim.machineId,
    ))
  ) {
    if (claim.confirm === true) await cancelPairing(deps, { rendezvousId });
    throw new Error("host verification failed — possible MITM, not pairing");
  }
  const answer: PairAnswer | undefined =
    claim.confirm === true
      ? {
          rendezvousId,
          confirmMac: await pairingConfirmation(
            code,
            claim.machineId,
            claim.hostPub,
            phonePub,
          ),
          hostOutdated: claim.hostOutdated === true,
        }
      : undefined;
  const sas = await pairingSas(code, claim.machineId, claim.hostPub, phonePub);
  return { machineId: claim.machineId, hostPub: claim.hostPub, sas, answer };
}

/**
 * Tell the host, through the server, that the user saw matching codes. Only
 * now does the server issue the machine's token, and the host trusts this
 * phone only on the confirmation MAC. A 409 naming a machine the server
 * already has (one added since the claim) throws {@link MachineExistsError};
 * any other failure throws `pairing confirm failed: <status>`, and nothing is
 * paired.
 */
export async function confirmPairing(
  deps: Pick<PairDeps, "baseUrl" | "fetch" | "token">,
  answer: PairAnswer,
): Promise<void> {
  const res = await deps.fetch(`${deps.baseUrl}/pair/confirm`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deps.token}`,
    },
    body: JSON.stringify({
      rendezvousId: answer.rendezvousId,
      confirmMac: answer.confirmMac,
    }),
  });
  const conflict = await machineExists(res);
  if (conflict !== undefined) throw conflict;
  if (!res.ok) throw new Error(`pairing confirm failed: ${res.status}`);
}

/**
 * Withdraw the pairing: the host stops waiting and the server issues no
 * token. Best effort, so it never rejects: an unanswered pairing expires on
 * the server anyway.
 */
export async function cancelPairing(
  deps: Pick<PairDeps, "baseUrl" | "fetch">,
  answer: Pick<PairAnswer, "rendezvousId">,
): Promise<void> {
  try {
    const res = await deps.fetch(`${deps.baseUrl}/pair/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rendezvousId: answer.rendezvousId }),
    });
    await res.body?.cancel();
  } catch {
    // The server drops the pairing when it expires.
  }
}

/** A pairing link's fragment: `#pair=<code>`, as `omp-remote run` and `pair` print it. */
const PAIR_LINK = /^#pair=(.+)$/;

/**
 * Take the code a `#pair=<code>` link carries off the address, with
 * `history.replaceState`, so it never stays in the address bar, the history
 * or a bookmark. Main calls this before anything touches the network. The
 * code, or `undefined` when the address carries none (or a malformed one).
 */
export function takePairLinkCode(
  address: { readonly href: string },
  history: Pick<History, "state" | "replaceState">,
): string | undefined {
  const url = new URL(address.href);
  const encoded = PAIR_LINK.exec(url.hash)?.[1];
  if (encoded === undefined) return undefined;
  url.hash = "";
  history.replaceState(history.state, "", url);
  try {
    const code = decodeURIComponent(encoded).trim();
    return code.length > 0 ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keep taking pairing links while the app is open: a `#pair=<code>` opened in
 * this tab changes only the fragment, so no page load runs main again. Each
 * `hashchange` takes the code off the address first, as at load, then hands
 * it to `onCode`, which must ask before claiming it.
 */
export function watchPairLinks(
  target: Pick<Window, "addEventListener">,
  address: { readonly href: string },
  history: Pick<History, "state" | "replaceState">,
  onCode: (code: string) => void,
): void {
  target.addEventListener("hashchange", () => {
    const code = takePairLinkCode(address, history);
    if (code !== undefined) onCode(code);
  });
}
