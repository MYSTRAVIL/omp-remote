/**
 * omp Collab wire primitives for the headless guest: AES-256-GCM sealing.
 * Mirrors pi-coding-agent@18.1.20 collab/crypto.ts exactly; verified against a
 * live relay in scripts/parity/collab-guest-spike.ts. Links are parsed by
 * omp's own `parseCollabLink` and the peerId envelope helpers come from
 * `@oh-my-pi/pi-wire`.
 *
 * The relay is content-blind: it sees only `[4B BE peerId][sealed]`. The room
 * key never leaves this process. Frames are JSON sealed with a random 12-byte
 * IV as `[12B IV][ciphertext+tag]`, no AAD.
 */
import { COLLAB_PROTO, type GuestFrame } from "@oh-my-pi/pi-wire";

export { COLLAB_PROTO };

const IV_LENGTH = 12;

/** Guarantee a zero-offset ArrayBuffer view (WebCrypto rejects SharedArrayBuffer-backed views). */
function asStrict(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function importRoomKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", asStrict(raw), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Seal a guest frame: `[12B IV][ciphertext+tag]`. */
export async function seal(
  key: CryptoKey,
  frame: GuestFrame,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const pt = asStrict(new TextEncoder().encode(JSON.stringify(frame)));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, pt),
  );
  const out = new Uint8Array(IV_LENGTH + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, IV_LENGTH);
  return out;
}

/** Open a sealed payload; returns the decoded JSON as `unknown` for the caller to validate. */
export async function open(key: CryptoKey, data: Uint8Array): Promise<unknown> {
  if (data.byteLength <= IV_LENGTH) throw new Error("sealed frame too short");
  const iv = asStrict(data.subarray(0, IV_LENGTH));
  const ct = asStrict(data.subarray(IV_LENGTH));
  const pt = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct),
  );
  return JSON.parse(new TextDecoder().decode(pt));
}
