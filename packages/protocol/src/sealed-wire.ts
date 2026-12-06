import { z } from "zod";

/**
 * The E2E `SealedChannel` wire format (v2): one JSON line per envelope, which the
 * content-blind aggregator forwards verbatim, reading only `route`. The clear
 * header binds every envelope against replay: the sender's random per-instance
 * epoch `e`, its monotonic counter `c`, and the receiver epoch `a` it is bound
 * to. Every header field is AEAD associated data, so editing one makes the
 * envelope fail to open. Only the frame payload (`n` + `ct`) is secret. The
 * one clear line besides is a responder's {@link SealedNotice}.
 */

/** A sender's message counter: a safe non-negative integer. */
const SealedCounter = z.number().int().nonnegative();

export const SealedWireEnvelope = z.object({
  /**
   * The clear switching key, the one field the aggregator reads: `machineId/device`
   * (see {@link deviceRoute}), or a bare machineId from a peer that predates devices.
   */
  route: z.string(),
  /**
   * `d` data (payload: a JSON `SealedFrame`), `h` hello (empty payload), `a` ack
   * (payload: {@link SealedAckPayload}).
   */
  k: z.enum(["d", "h", "a"]),
  /** The sender's epoch: random bytes, base64url, drawn per channel instance. */
  e: z.string(),
  /** The sender's counter: every envelope it sends takes the next value. */
  c: SealedCounter,
  /** The receiver epoch this envelope is bound to (phone data, acks). */
  a: z.string().optional(),
  /** The AEAD nonce, base64url. */
  n: z.string(),
  /** The sealed payload, base64url. */
  ct: z.string(),
});

/**
 * The sealed payload of an ack (`k: "a"`): the counter `c` of the initiator hello
 * it answers. An initiator accepts only an ack that answers a newer hello than
 * the last ack it accepted, so a recorded ack can never re-bind it to an older
 * responder epoch.
 */
export const SealedAckPayload = SealedCounter;

/**
 * Why a responder refused an initiator's line, as a {@link SealedNotice} tells
 * it. `auth-failed`: the line did not open under the responder's keys, which
 * belong to another pairing, so the phone has to pair again. `unknown-peer`:
 * it opened, but no hello from that instance was accepted, so the phone says
 * hello again.
 */
export const SealedRefusal = z.enum(["auth-failed", "unknown-peer"]);

/**
 * Responder → initiator, in the clear: a line from the initiator instance `a`
 * was refused for `code`, and the responder cannot say so sealed. The
 * aggregator forwards it along the route like any envelope, reading only
 * `route`. It names no key, session or frame; it is not authenticated either,
 * so a relay can forge or drop it, which it could as well do to the lines it
 * answers. An initiator that predates it drops it as malformed.
 */
export const SealedNotice = z.object({
  route: z.string(),
  k: z.literal("r"),
  /** The initiator epoch whose line was refused. */
  a: z.string(),
  code: SealedRefusal,
});

/**
 * A device's routing tag: base64url of a 16-byte BLAKE2b hash of the device's
 * public key (`deviceTag` in `@omp-remote/crypto`). It names a device to the
 * aggregator, which routes each machine's envelopes to the one device they are
 * sealed for, without showing it the key.
 */
export const DeviceTag = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Joins a machineId and a device tag in a route; a `MachineId` never holds it. */
export const ROUTE_DEVICE_SEP = "/";

/**
 * The route of the sealed channel between machine `machineId` and the device
 * tagged `device`. It is AEAD associated data too, so an envelope sealed for one
 * device never opens on another's channel.
 */
export function deviceRoute(machineId: string, device: string): string {
  return `${machineId}${ROUTE_DEVICE_SEP}${device}`;
}

/** A route split into its machine and device; see {@link deviceRoute}. */
export interface ParsedRoute {
  machineId: string;
  /** Undefined for a bare machineId route, sent by a peer that predates devices. */
  device: string | undefined;
}

export function parseRoute(route: string): ParsedRoute {
  const at = route.indexOf(ROUTE_DEVICE_SEP);
  return at < 0
    ? { machineId: route, device: undefined }
    : { machineId: route.slice(0, at), device: route.slice(at + 1) };
}

export type SealedWireEnvelope = z.infer<typeof SealedWireEnvelope>;
export type SealedRefusal = z.infer<typeof SealedRefusal>;
export type SealedNotice = z.infer<typeof SealedNotice>;
