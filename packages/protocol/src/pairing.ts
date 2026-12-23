import { z } from "zod";

/**
 * Clear-text HTTP bodies for the aggregator-brokered pairing ceremony. These
 * cross the aggregator, so — like everything the aggregator touches
 * — they carry ONLY public keys, MACs, and a code-derived `rendezvousId`, never
 * a private/session key or any session content. Every value binds to the
 * out-of-band pairing code via `@omp-remote/crypto`; the aggregator matches
 * host↔phone on the opaque `rendezvousId` and forwards the rest verbatim.
 */

/**
 * A 32-byte value as unpadded base64url — 43 characters: a rendezvous id, a
 * device public key, or a MAC (see `@omp-remote/crypto`'s pairing ceremony).
 * Pinned so the open `/pair/*` routes never hold more than that per field.
 */
const Bytes32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** `POST /pair/host` (open): the host registers a pending pairing. */
export const PairHostRequest = z.object({
  /** This machine's route label, echoed to the phone on claim. */
  machineId: z.string().min(1),
  /** Code-derived match key; the aggregator switches host↔phone on this alone. */
  rendezvousId: Bytes32,
  /** The host device's long-term public key. */
  hostPub: Bytes32,
  /** MAC over `hostPub` under the code — the phone verifies it end-to-end. */
  hostMac: Bytes32,
  /**
   * The host waits for the phone's confirmation: its results go `comparing`,
   * then `confirmed` or `cancelled`, and the server issues the machine's
   * token only once the phone's user confirms the codes match. An older host
   * omits it and gets `claimed` with the token instead.
   */
  confirm: z.literal(true).optional(),
});
/** Response to `POST /pair/host`: when the pending pairing expires (epoch ms). */
export const PairHostResponse = z.object({
  expiresAt: z.number().int(),
  /**
   * Echoes the host's `confirm`: this server holds the pairing until the
   * phone confirms. An older server omits it.
   */
  confirm: z.literal(true).optional(),
});

/** `POST /pair/claim` (session-token gated): the phone claims a pending pairing. */
export const PairClaimRequest = z.object({
  rendezvousId: Bytes32,
  /** The phone device's long-term public key. */
  phonePub: Bytes32,
  /** MAC over `phonePub` under the code — the host verifies it end-to-end. */
  phoneMac: Bytes32,
  /**
   * The phone answers with `/pair/confirm` or `/pair/cancel` once its user
   * has compared the codes. An older phone omits it.
   */
  confirm: z.literal(true).optional(),
});
/** Response to a successful claim: the host side the phone binds to. */
export const PairClaimResponse = z.object({
  machineId: z.string().min(1),
  hostPub: z.string().min(1),
  hostMac: z.string().min(1),
  /**
   * The pairing completes only once the phone posts `/pair/confirm`. An older
   * server omits it; the phone then sends no answer.
   */
  confirm: z.literal(true).optional(),
  /**
   * The host predates the confirmation: it shows its code only after the
   * phone confirms, and cannot check the confirmation itself.
   */
  hostOutdated: z.literal(true).optional(),
});

/**
 * `POST /pair/confirm` (session-token gated): the phone's user saw matching
 * codes. Only then does the server issue the machine's token.
 */
export const PairConfirmRequest = z.object({
  rendezvousId: Bytes32,
  /**
   * MAC over the machineId and both public keys under the code. The host
   * trusts the phone only on it, so a relay without the code cannot confirm
   * a pairing the user cancelled.
   */
  confirmMac: Bytes32,
});

/**
 * `POST /pair/cancel` (open, like `/pair/result`: only the code yields the
 * rendezvousId): either side withdraws a pairing the phone has not confirmed.
 */
export const PairCancelRequest = z.object({
  rendezvousId: Bytes32,
});

/** `POST /pair/result` (open: only the code yields the rendezvousId): the host polls for the phone side. */
export const PairResultRequest = z.object({
  rendezvousId: Bytes32,
});
/**
 * Why the server refused a pairing's claim: `machine-exists`, the claim
 * would replace the token of a machine already on the server and the host
 * did not present that machine's current token; `phone-outdated`, the host
 * waits for a confirmation the phone's app is too old to send (only a host
 * that sent `confirm` is told this).
 */
export const PairRefusalReason = z.enum(["machine-exists", "phone-outdated"]);
/**
 * Response to `POST /pair/result`. `pending` until the phone claims. A host
 * that sent `confirm` then gets `comparing` with the phone side while the
 * phone's user compares the codes, and once they answer either `confirmed`
 * with the phone's confirmation and the machine's new `/agent` token, or
 * `cancelled`. An older host gets `claimed` with the phone side and the
 * token instead. When the server refused the claim it gets `refused` with
 * why. `confirmed`, `claimed`, `cancelled` and `refused` are repeated to
 * every poll until the pairing expires, in case a reply was lost.
 */
export const PairResultResponse = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({
    status: z.literal("claimed"),
    phonePub: z.string().min(1),
    phoneMac: z.string().min(1),
    /** The bearer this machine presents on its `/agent` upgrade from now on. */
    agentToken: z.string().min(1),
  }),
  z.object({ status: z.literal("refused"), reason: PairRefusalReason }),
  z.object({
    status: z.literal("comparing"),
    phonePub: z.string().min(1),
    phoneMac: z.string().min(1),
  }),
  z.object({
    status: z.literal("confirmed"),
    phonePub: z.string().min(1),
    phoneMac: z.string().min(1),
    /** The phone's `PairConfirmRequest.confirmMac`, relayed verbatim. */
    confirmMac: z.string().min(1),
    /** The bearer this machine presents on its `/agent` upgrade from now on. */
    agentToken: z.string().min(1),
  }),
  z.object({ status: z.literal("cancelled") }),
]);

export type PairHostRequest = z.infer<typeof PairHostRequest>;
export type PairHostResponse = z.infer<typeof PairHostResponse>;
export type PairClaimRequest = z.infer<typeof PairClaimRequest>;
export type PairClaimResponse = z.infer<typeof PairClaimResponse>;
export type PairConfirmRequest = z.infer<typeof PairConfirmRequest>;
export type PairCancelRequest = z.infer<typeof PairCancelRequest>;
export type PairResultRequest = z.infer<typeof PairResultRequest>;
export type PairResultResponse = z.infer<typeof PairResultResponse>;
export type PairRefusalReason = z.infer<typeof PairRefusalReason>;
