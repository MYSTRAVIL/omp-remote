import { sha256 } from "@noble/hashes/sha2.js";
import {
  type DownlinkFrame,
  MAX_RESOURCE_CHUNK_BYTES,
  type ResourceInitFrame,
  type Scheduler,
  type UplinkFrame,
  defaultScheduler,
  maxResourceBytes,
} from "@omp-remote/protocol";
import { toBase64 } from "./base64";
import { randomId } from "./ids";

/** Sends a sealed downlink frame to a machine; returns false when no channel exists. */
export type UploadFrameSink = (
  machineId: string,
  frame: DownlinkFrame,
) => boolean;

/**
 * Most chunks sent and not yet counted by the host's `resourceProgress`
 * (about 3 MiB). The relay closes a socket whose unsent backlog passes 16 MiB,
 * so a large video must never go out all at once.
 */
export const UPLOAD_WINDOW_CHUNKS = 64;

/** Bytes read from the file per hashing step, so a video is never in memory whole. */
const HASH_SLICE_BYTES = 4 * 1024 * 1024;

/** How long an upload may hear nothing from the host before it fails, ms. */
const DEFAULT_TIMEOUT_MS = 45_000;

/**
 * Quiet rounds in a row (each a third of the timeout) before an upload fails.
 * After each earlier one it sends again from the chunk the host last counted:
 * a chunk or the host's answer may have been lost on the way.
 */
const QUIET_ROUNDS = 3;

export interface AttachmentUploaderOptions {
  /** Timer source; defaults to the ambient globals. */
  scheduler?: Scheduler;
  /** How long an upload may hear nothing from the host before it fails, ms. */
  timeoutMs?: number;
}

interface PendingUpload {
  resolve: (resourceId: string) => void;
  reject: (error: Error) => void;
  onProgress: (fraction: number) => void;
  machineId: string;
  sessionId: string;
  file: Blob;
  /** The announcement, sent again while the host has counted no chunk. */
  init: ResourceInitFrame;
  total: number;
  /** Next chunk index to send. */
  next: number;
  /** Leading chunks the host holds, from its latest `resourceProgress`. */
  acked: number;
  /** A send loop is running; another progress frame only lets it go on. */
  pumping: boolean;
  /** Quiet rounds since the host last answered. */
  quiet: number;
  cancelTimer: () => void;
  /** Detaches the caller's abort listener. */
  detach: () => void;
}

/** The type a file goes up as: the browser's, or a bare byte stream for a
 *  file it could not name (an unknown extension). */
export function uploadMimeType(file: Blob): string {
  return file.type || "application/octet-stream";
}

/** SHA-256 of a file as lowercase hex, read a slice at a time. Pure JS, so it
 *  works on plain-HTTP origins without `crypto.subtle`. */
export async function sha256File(file: Blob): Promise<string> {
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += HASH_SLICE_BYTES) {
    const slice = file.slice(start, start + HASH_SLICE_BYTES);
    hash.update(new Uint8Array(await slice.arrayBuffer()));
  }
  return Array.from(hash.digest())
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Drives a phone-side chunked upload of a photo, video or other file: hashes it,
 * announces it with `resourceInit`, streams `resourceChunk`s, and resolves with
 * the host resource id once `resourceReady` lands (or rejects on
 * `resourceError`). At most {@link UPLOAD_WINDOW_CHUNKS} chunks are ever
 * unacknowledged: the next ones go out as the host's `resourceProgress` counts
 * the earlier ones, and each chunk is read from the file only then. Upload
 * frames ride the sealed channel directly — they are inert data, not
 * state-changing, so they bypass the passkey gate; the prompt that references
 * the resulting id is the gated action. Correlated by a per-transfer id, so
 * many uploads coexist.
 *
 * A dropped link loses chunks and answers. After a new socket ({@link resume})
 * and after each quiet third of the timeout, an upload sends again from the
 * chunk the host last counted; the host takes a repeat as a no-op. One that
 * hears nothing for the whole timeout rejects with `timeout`. Every failure on
 * this side sends `resourceAbort`, so the host deletes what it holds.
 */
export class AttachmentUploader {
  readonly #send: UploadFrameSink;
  readonly #pending = new Map<string, PendingUpload>();
  readonly #scheduler: Scheduler;
  readonly #roundMs: number;

  constructor(send: UploadFrameSink, options: AttachmentUploaderOptions = {}) {
    this.#send = send;
    this.#scheduler = options.scheduler ?? defaultScheduler;
    this.#roundMs = (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / QUIET_ROUNDS;
  }

  /** An upload is under way: announced and not yet ready, failed or cancelled. */
  hasActiveTransfers(): boolean {
    return this.#pending.size > 0;
  }

  /**
   * Upload `file` to `sessionId` on `machineId`. Aborting `signal` stops it:
   * the host is told to drop what it has (`resourceAbort`) and the promise
   * rejects with `cancelled`. One over its type's limit (`maxResourceBytes`)
   * rejects with `too-large` before any frame is sent. Which types a session
   * takes is the caller's to decide: a bridge without the `files` control
   * answers anything but a photo or video with `unsupported`.
   */
  async upload(
    machineId: string,
    sessionId: string,
    file: File,
    onProgress: (fraction: number) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    const mimeType = uploadMimeType(file);
    if (file.size > maxResourceBytes(mimeType)) throw new Error("too-large");
    const sha256 = await sha256File(file);
    if (signal?.aborted) throw new Error("cancelled");
    const total = Math.max(1, Math.ceil(file.size / MAX_RESOURCE_CHUNK_BYTES));
    const transferId = randomId();
    const init: ResourceInitFrame = {
      t: "resourceInit",
      sessionId,
      transferId,
      name: file.name,
      mimeType,
      size: file.size,
      totalChunks: total,
      sha256,
    };
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const onAbort = () => this.#fail(transferId, "cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const pending: PendingUpload = {
      resolve,
      reject,
      onProgress,
      machineId,
      sessionId,
      file,
      init,
      total,
      next: 0,
      acked: 0,
      pumping: false,
      quiet: 0,
      cancelTimer: () => {},
      detach: () => signal?.removeEventListener("abort", onAbort),
    };
    this.#pending.set(transferId, pending);
    this.#rearm(transferId, pending);
    if (!this.#send(machineId, init)) {
      this.#fail(transferId, "send-failed");
      return promise;
    }
    void this.#pump(transferId);
    return promise;
  }

  /**
   * `machineId`'s channel is ready on a new link (a new socket, or its agent
   * restarted): what was in flight on the old one may be lost. Each upload to
   * it sends again from the chunk the host last counted, with a full timeout.
   */
  resume(machineId: string): void {
    for (const [transferId, pending] of this.#pending) {
      if (pending.machineId !== machineId) continue;
      pending.quiet = 0;
      this.#resend(transferId, pending);
    }
  }

  /** Route an inbound resource frame to its waiting upload; unknown ids are ignored. */
  handleFrame(frame: UplinkFrame): void {
    if (
      frame.t !== "resourceProgress" &&
      frame.t !== "resourceReady" &&
      frame.t !== "resourceError"
    )
      return;
    const pending = this.#pending.get(frame.transferId);
    if (!pending) return;
    if (frame.t === "resourceProgress") {
      pending.quiet = 0;
      this.#rearm(frame.transferId, pending);
      pending.acked = Math.max(pending.acked, frame.received);
      pending.onProgress(Math.min(1, pending.acked / pending.total));
      void this.#pump(frame.transferId);
      return;
    }
    if (frame.t === "resourceReady")
      this.#settle(frame.transferId, undefined, frame.resourceId);
    else this.#settle(frame.transferId, new Error(frame.code));
  }

  /** Wait one quiet round for the host to answer. */
  #rearm(transferId: string, pending: PendingUpload): void {
    pending.cancelTimer();
    pending.cancelTimer = this.#scheduler.setTimer(
      () => this.#quietRound(transferId),
      this.#roundMs,
    );
  }

  /** A round passed with no word from the host: send again, or fail once
   *  the whole timeout has passed. */
  #quietRound(transferId: string): void {
    const pending = this.#pending.get(transferId);
    if (!pending) return;
    pending.quiet += 1;
    if (pending.quiet >= QUIET_ROUNDS) this.#fail(transferId, "timeout");
    else this.#resend(transferId, pending);
  }

  /** Send again from the first chunk the host does not hold (the last one if
   *  it holds them all, so it answers), and the announcement while it holds
   *  none: that may be what was lost. */
  #resend(transferId: string, pending: PendingUpload): void {
    this.#rearm(transferId, pending);
    pending.next = Math.min(pending.acked, pending.total - 1);
    if (pending.acked === 0 && !this.#send(pending.machineId, pending.init)) {
      this.#fail(transferId, "send-failed");
      return;
    }
    void this.#pump(transferId);
  }

  /** Send chunks while the window has room; one loop per transfer at a time. */
  async #pump(transferId: string): Promise<void> {
    const pending = this.#pending.get(transferId);
    if (!pending || pending.pumping) return;
    pending.pumping = true;
    try {
      while (
        this.#pending.get(transferId) === pending &&
        pending.next < pending.total &&
        pending.next - pending.acked < UPLOAD_WINDOW_CHUNKS
      ) {
        const index = pending.next;
        pending.next += 1;
        const start = index * MAX_RESOURCE_CHUNK_BYTES;
        const bytes = new Uint8Array(
          await pending.file
            .slice(start, start + MAX_RESOURCE_CHUNK_BYTES)
            .arrayBuffer(),
        );
        if (this.#pending.get(transferId) !== pending) return;
        const sent = this.#send(pending.machineId, {
          t: "resourceChunk",
          sessionId: pending.sessionId,
          transferId,
          index,
          data: toBase64(bytes),
        });
        if (!sent) {
          this.#fail(transferId, "send-failed");
          return;
        }
      }
    } catch {
      // The file could not be read (e.g. the picked file went away).
      this.#fail(transferId, "unreadable");
    } finally {
      pending.pumping = false;
    }
  }

  /** End a transfer that failed on this side: tell the host to delete what
   *  it holds, then reject with `code`. */
  #fail(transferId: string, code: string): void {
    const pending = this.#pending.get(transferId);
    if (!pending) return;
    this.#send(pending.machineId, {
      t: "resourceAbort",
      sessionId: pending.sessionId,
      transferId,
    });
    this.#settle(transferId, new Error(code));
  }

  /** End a transfer: resolve with `resourceId`, or reject with `error`. */
  #settle(transferId: string, error?: Error, resourceId?: string): void {
    const pending = this.#pending.get(transferId);
    if (!pending) return;
    this.#pending.delete(transferId);
    pending.cancelTimer();
    pending.detach();
    if (error === undefined && resourceId !== undefined)
      pending.resolve(resourceId);
    else pending.reject(error ?? new Error("internal"));
  }
}
