import type {
  PairCancelRequest,
  PairClaimRequest,
  PairClaimResponse,
  PairConfirmRequest,
  PairHostRequest,
  PairHostResponse,
  PairRefusalReason,
  PairResultRequest,
  PairResultResponse,
} from "@omp-remote/protocol";
import { oldestOfLargestShare } from "./largest-share";

/** Raised by {@link PairingBroker.registerHost} when no pending slot can be made. */
export class PairingBrokerError extends Error {}

/** Tunables for {@link PairingBroker}; every field is optional with a production default. */
export interface PairingBrokerOptions {
  /**
   * How long a registered pairing stays claimable, in ms (default 5 minutes).
   * A claim gives the phone's user as long again to compare the codes.
   */
  ttlMs?: number;
  /** Max concurrent pending pairings before a new rendezvous is rejected (default 256). */
  maxPending?: number;
  /**
   * Max pending pairings one client address may hold (default 4); its next
   * one displaces its own oldest.
   */
  maxPendingPerClient?: number;
  /** Max claim attempts on one rendezvous before it is purged (default 5). */
  maxClaimAttempts?: number;
  /** Injectable clock (epoch ms) — tests advance it instead of sleeping. */
  now?: () => number;
}

/**
 * Who registered a pending pairing: the client address it came from (the
 * server's `clientAddress`; undefined when none is usable), and whether it
 * presented the machine's current `/agent` token — the only way a pairing may
 * replace the token of a machine that already exists.
 */
export interface PairingHost {
  client: string | undefined;
  renews: boolean;
}

/** The machine a pairing would give a token to, and whether its host may replace one. */
export interface PairingTarget {
  machineId: string;
  renews: boolean;
}

/** A claim the broker accepted: the host side for the phone, and how the host registered. */
export interface PairingClaim extends PairingTarget {
  response: PairClaimResponse;
  /** The host waits for the phone's confirmation (`PairHostRequest.confirm`). */
  hostConfirms: boolean;
}

/**
 * A pairing ready for its machine's token: the phone confirmed it, or an
 * older host and phone, neither of which knows the confirmation, paired. The
 * server issues the token and reports back with {@link PairingBroker.issued}
 * or {@link PairingBroker.issueFailed}.
 */
export interface ReadyPairing extends PairingTarget {
  phonePub: string;
  phoneMac: string;
  /** The phone's confirmation, for a host that waits for it; else undefined. */
  confirmMac: string | undefined;
}

/** What the host's poll finds: a reply to send as is, or a pairing ready for its token. */
export type PairingPoll =
  | { readonly reply: PairResultResponse }
  | { readonly ready: ReadyPairing };

/** The phone side of a claimed pairing. */
interface ClaimedPhone {
  readonly phonePub: string;
  readonly phoneMac: string;
  /** The phone answers with a confirmation or a cancel (`PairClaimRequest.confirm`). */
  readonly confirms: boolean;
}

/**
 * A pairing the broker holds from the host's registration until it expires,
 * so a host that lost the reply saying how it ended can ask again. It carries
 * ONLY public keys, MACs, the machine's route label, the code-derived
 * rendezvous id, who registered it, and timing; never a private/session key
 * or any session plaintext (the aggregator stays content-blind).
 * The one secret it comes to hold is the machine's token, from the moment the
 * host collects it, for that same host to collect again.
 */
interface Pending extends PairingHost {
  readonly machineId: string;
  readonly hostPub: string;
  readonly hostMac: string;
  readonly hostConfirms: boolean;
  expiresAt: number;
  claimAttempts: number;
  /** Set by the claim. */
  phone?: ClaimedPhone;
  /** The token may be issued: the phone confirmed, or neither side confirms. */
  ready: boolean;
  /** The phone's confirmation, kept for a host that waits for it. */
  confirmMac?: string;
  /** Handed to the server, which is issuing its token. */
  issuing?: ReadyPairing;
  /** The reply with the issued token: the pairing is finished. */
  collected?: PairResultResponse;
  /** Withdrawn before the phone confirmed; a host that waits hears it. */
  cancelled: boolean;
  refused?: PairRefusalReason;
}

const DEFAULT_TTL_MS = 300_000;
const DEFAULT_MAX_PENDING = 256;
/** A host pairs one machine at a time; 4 leaves room for a retry or two. */
const DEFAULT_MAX_PENDING_PER_CLIENT = 4;
const DEFAULT_MAX_CLAIM_ATTEMPTS = 5;

/**
 * In-memory, content-blind broker for the aggregator-brokered pairing ceremony.
 * It rendezvouses a host and a phone by the opaque, code-derived `rendezvousId`
 * alone and relays each side's public key + MAC to the other. The host commits
 * first (`registerHost`), the phone claims once (`claim`), then confirms
 * (`confirm`) or withdraws (`cancel`) once its user has compared the codes,
 * and the host polls (`result`) until it collects the outcome, which stays
 * for another poll until the pairing expires, in case the reply was lost. TTL
 * is swept lazily on every op and the clock is injectable so tests advance
 * time instead of sleeping.
 */
export class PairingBroker {
  readonly #ttlMs: number;
  readonly #maxPending: number;
  readonly #maxPendingPerClient: number;
  readonly #maxClaimAttempts: number;
  readonly #now: () => number;
  /** In registration order, oldest first. */
  readonly #pending = new Map<string, Pending>();

  constructor(opts: PairingBrokerOptions = {}) {
    this.#ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxPending = opts.maxPending ?? DEFAULT_MAX_PENDING;
    this.#maxPendingPerClient =
      opts.maxPendingPerClient ?? DEFAULT_MAX_PENDING_PER_CLIENT;
    this.#maxClaimAttempts =
      opts.maxClaimAttempts ?? DEFAULT_MAX_CLAIM_ATTEMPTS;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Register (or overwrite) a host's pending pairing under its `rendezvousId`,
   * resetting the TTL and the claim state. A client address at
   * `maxPendingPerClient` gives up its own oldest pairing no phone holds.
   * With every slot held, the client holding the most such pairings gives up
   * its oldest (registrations with no usable address count as one client),
   * so a flood displaces its own pairings long before anyone else's lone one;
   * a pairing a phone holds or a renewal never gives way. With nothing left
   * to give up it is refused with {@link PairingBrokerError}.
   */
  registerHost(
    req: PairHostRequest,
    host: PairingHost = { client: undefined, renews: false },
  ): PairHostResponse {
    this.#sweep();
    // An overwrite re-registers: it gives up its old slot and takes a new one.
    this.#pending.delete(req.rendezvousId);
    if (!this.#makeRoom(host.client))
      throw new PairingBrokerError("pairing broker full");
    const expiresAt = this.#now() + this.#ttlMs;
    const hostConfirms = req.confirm === true;
    this.#pending.set(req.rendezvousId, {
      machineId: req.machineId,
      hostPub: req.hostPub,
      hostMac: req.hostMac,
      client: host.client,
      renews: host.renews,
      hostConfirms,
      expiresAt,
      claimAttempts: 0,
      ready: false,
      cancelled: false,
    });
    return hostConfirms ? { expiresAt, confirm: true } : { expiresAt };
  }

  /**
   * The phone claims a pending pairing by `rendezvousId`. Returns the host side
   * exactly once, and gives the phone's user a fresh TTL to compare the codes.
   * A claim on an unknown, expired or withdrawn rendezvous, a re-claim of an
   * already-claimed pairing, or a claim past the attempt cap all yield
   * `undefined`; exceeding the cap also purges the entry so a claim-flood burns
   * the pairing rather than lingering. A pairing between an older host and an
   * older phone, neither of which knows the confirmation, is ready at once.
   */
  claim(req: PairClaimRequest): PairingClaim | undefined {
    this.#sweep();
    const pending = this.#pending.get(req.rendezvousId);
    if (pending === undefined) return undefined;
    // Already claimed: a cheap no-op, never burn an attempt.
    if (pending.phone !== undefined) return undefined;
    pending.claimAttempts += 1;
    if (pending.claimAttempts > this.#maxClaimAttempts) {
      this.#pending.delete(req.rendezvousId);
      return undefined;
    }
    const confirms = req.confirm === true;
    pending.phone = {
      phonePub: req.phonePub,
      phoneMac: req.phoneMac,
      confirms,
    };
    pending.ready = !confirms && !pending.hostConfirms;
    pending.expiresAt = this.#now() + this.#ttlMs;
    const response: PairClaimResponse = {
      machineId: pending.machineId,
      hostPub: pending.hostPub,
      hostMac: pending.hostMac,
    };
    if (confirms) {
      response.confirm = true;
      if (!pending.hostConfirms) response.hostOutdated = true;
    }
    return {
      response,
      machineId: pending.machineId,
      renews: pending.renews,
      hostConfirms: pending.hostConfirms,
    };
  }

  /**
   * The phone's user saw matching codes: make the claimed pairing under
   * `rendezvousId` ready for its token, keeping `confirmMac` for a host that
   * checks it. Returns the machine it pairs, once; `undefined` for a pairing
   * that is unknown, expired, unclaimed, claimed by a phone that does not
   * confirm, withdrawn, refused, or already confirmed.
   */
  confirm(req: PairConfirmRequest): PairingTarget | undefined {
    this.#sweep();
    const pending = this.#pending.get(req.rendezvousId);
    if (
      pending?.phone?.confirms !== true ||
      pending.ready ||
      pending.cancelled ||
      pending.refused !== undefined
    )
      return undefined;
    pending.ready = true;
    if (pending.hostConfirms) pending.confirmMac = req.confirmMac;
    return { machineId: pending.machineId, renews: pending.renews };
  }

  /**
   * Withdraw the pairing under `rendezvousId` before it is ready: no token is
   * ever issued for it. A host that waits for the phone learns of a withdrawn
   * claim from its next `result`; an unclaimed pairing, or an older
   * host's, is just gone. Returns whether anything was withdrawn.
   */
  cancel(req: PairCancelRequest): boolean {
    this.#sweep();
    const pending = this.#pending.get(req.rendezvousId);
    if (
      pending === undefined ||
      pending.ready ||
      pending.cancelled ||
      pending.refused !== undefined
    )
      return false;
    if (pending.hostConfirms && pending.phone !== undefined)
      pending.cancelled = true;
    else this.#pending.delete(req.rendezvousId);
    return true;
  }

  /**
   * Refuse the claimed pairing under `rendezvousId` for `reason`: it issues no
   * token, and the host's next `result` learns why. A pairing that
   * expired meanwhile, or that no phone claimed, takes nothing.
   */
  refuse(rendezvousId: string, reason: PairRefusalReason): void {
    const pending = this.#pending.get(rendezvousId);
    if (pending?.phone !== undefined) pending.refused = reason;
  }

  /**
   * The host polls. `pending` until the phone claims (or if the rendezvous is
   * unknown or expired). Then a host that waits for the phone gets
   * `comparing` with the phone side until the phone answers; an older host
   * keeps getting `pending`. A refused or withdrawn pairing reports so. A
   * ready pairing is handed back for the server to issue its token, to one
   * poll at a time: another poll meanwhile hears what it heard before. Once
   * the token is issued ({@link issued}), every poll gets that same token.
   * An outcome is repeated until the pairing expires, to a poll with its
   * `rendezvousId`: only the holders of the pairing code can derive that.
   */
  result(req: PairResultRequest): PairingPoll {
    this.#sweep();
    const pending = this.#pending.get(req.rendezvousId);
    if (pending === undefined) return { reply: { status: "pending" } };
    if (pending.collected !== undefined) return { reply: pending.collected };
    if (pending.refused !== undefined)
      return { reply: { status: "refused", reason: pending.refused } };
    if (pending.cancelled) return { reply: { status: "cancelled" } };
    const phone = pending.phone;
    if (phone === undefined) return { reply: { status: "pending" } };
    if (!pending.ready || pending.issuing !== undefined)
      return {
        reply: pending.hostConfirms
          ? {
              status: "comparing",
              phonePub: phone.phonePub,
              phoneMac: phone.phoneMac,
            }
          : { status: "pending" },
      };
    pending.issuing = {
      machineId: pending.machineId,
      renews: pending.renews,
      phonePub: phone.phonePub,
      phoneMac: phone.phoneMac,
      confirmMac: pending.confirmMac,
    };
    return { ready: pending.issuing };
  }

  /**
   * The server issued `agentToken` for `ready`, which `result` handed it for
   * `rendezvousId`: the reply for the host, also for its later polls until
   * the pairing expires. `confirmed` with the phone's confirmation for a host
   * that waits for it, else the older `claimed`.
   */
  issued(
    rendezvousId: string,
    ready: ReadyPairing,
    agentToken: string,
  ): PairResultResponse {
    const { phonePub, phoneMac, confirmMac } = ready;
    const reply: PairResultResponse =
      confirmMac === undefined
        ? { status: "claimed", phonePub, phoneMac, agentToken }
        : { status: "confirmed", phonePub, phoneMac, confirmMac, agentToken };
    // Not when the rendezvous was registered anew while the token was issued.
    const pending = this.#pending.get(rendezvousId);
    if (pending?.issuing === ready) pending.collected = reply;
    return reply;
  }

  /** No token could be issued for `ready`: the host's next poll tries again. */
  issueFailed(rendezvousId: string, ready: ReadyPairing): void {
    const pending = this.#pending.get(rendezvousId);
    if (pending?.issuing === ready) pending.issuing = undefined;
  }

  /** Drop every entry that has reached its TTL. Called at the top of each op. */
  #sweep(): void {
    const now = this.#now();
    for (const [rendezvousId, pending] of this.#pending)
      if (pending.expiresAt <= now) this.#pending.delete(rendezvousId);
  }

  /**
   * Make a slot for a registration from `client`, or report there is none.
   * From a known address at `maxPendingPerClient` it displaces that
   * address's own oldest pairing no phone holds (see {@link givesWay}) and is
   * refused if it has none. With every slot held it displaces the oldest
   * such pairing that is not a renewal, of the client holding the most.
   */
  #makeRoom(client: string | undefined): boolean {
    if (client !== undefined) {
      let oldestOwn: string | undefined;
      let own = 0;
      for (const [rendezvousId, pending] of this.#pending) {
        if (pending.client !== client) continue;
        own += 1;
        if (givesWay(pending)) oldestOwn ??= rendezvousId;
      }
      if (own >= this.#maxPendingPerClient) {
        if (oldestOwn === undefined) return false;
        this.#pending.delete(oldestOwn);
        return true;
      }
    }
    if (this.#pending.size < this.#maxPending) return true;
    const displaced = oldestOfLargestShare(displaceable(this.#pending));
    if (displaced === undefined) return false;
    this.#pending.delete(displaced);
    return true;
  }
}

/**
 * Whether a pairing may give way to a new registration: no phone holds it
 * (unclaimed), or it already ended (withdrawn, refused or collected) and only
 * waits for its host to ask. A claimed one, its phone comparing codes or its token about
 * to be issued, never does.
 */
function givesWay(pending: Pending): boolean {
  return (
    pending.phone === undefined ||
    pending.cancelled ||
    pending.refused !== undefined ||
    pending.collected !== undefined
  );
}

/**
 * Each pending pairing that may give way to a full table (see
 * {@link givesWay}) and is not a renewal by a host holding the machine's
 * token, with the client address it came from, oldest first.
 */
function* displaceable(
  pending: ReadonlyMap<string, Pending>,
): Generator<[string, string | undefined]> {
  for (const [rendezvousId, entry] of pending)
    if (givesWay(entry) && !entry.renews) yield [rendezvousId, entry.client];
}
