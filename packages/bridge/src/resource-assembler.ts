import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_CHUNK_BYTES,
  type ResourceChunkFrame,
  type ResourceInitFrame,
  maxResourceBytes,
} from "@omp-remote/protocol";

export type ResourceErrorCode =
  | "too-large"
  | "integrity"
  | "expired"
  | "internal";

/** A fully assembled image, ready to wrap as model image content. */
export interface AssembledImage {
  kind: "image";
  mimeType: string;
  /** Base64 of the complete bytes. */
  data: string;
}

/** A verified file saved on the host: a video, or any other file that is not
 *  an image. Models take neither, so a prompt names its path and the agent
 *  opens it with its own tools. */
export interface AssembledFile {
  kind: "video" | "file";
  /** Absolute path of the saved file. */
  path: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  /** The name the phone gave the file. */
  name: string;
}

export type AssembledResource = AssembledImage | AssembledFile;

export interface ResourceAssemblerCallbacks {
  /** `received` counts the leading chunks the host holds (indexes 0 to
   *  `received - 1`), so a phone that lost frames sends again from there. */
  onProgress(transferId: string, received: number): void;
  onReady(transferId: string, resourceId: string): void;
  onError(transferId: string, code: ResourceErrorCode): void;
}

export interface ResourceAssemblerOptions {
  /** Epoch ms; transfer expiry and upload pruning read it, never a timer. */
  now?: () => number;
  /** Where videos and other files are saved, one directory per session. */
  uploadRoot?: string;
}

interface ImageTransfer {
  kind: "image";
  meta: ResourceInitFrame;
  chunks: (Uint8Array | undefined)[];
  /** Chunks 0 to `prefix - 1` are all held; what progress reports. */
  prefix: number;
  bytes: number;
  touchedAt: number;
}

/** A video or other file streaming to its file under the upload root. */
interface SavedTransfer {
  kind: "saved";
  /** What the saved resource is: a `video/*`, or any other non-image file. */
  resourceKind: AssembledFile["kind"];
  meta: ResourceInitFrame;
  path: string;
  /** Chunk indexes taken in (their write may still be queued). */
  seen: boolean[];
  /** Chunk indexes on disk. */
  written: boolean[];
  /** Chunks 0 to `prefix - 1` are all on disk; what progress reports. */
  prefix: number;
  bytes: number;
  touchedAt: number;
  /** Every file operation of the transfer, in order. */
  tail: Promise<void>;
  /** Ready, failed or aborted: queued steps no longer run. */
  settled: boolean;
}

type PendingTransfer = ImageTransfer | SavedTransfer;

/** How a transfer ended, kept so a frame of it sent again gets the same answer. */
type EndedTransfer =
  | { kind: "ready"; resourceId: string }
  | { kind: "failed"; code: ResourceErrorCode }
  | { kind: "aborted" };

/** Ended transfers remembered; the oldest is forgotten first. */
const MAX_ENDED = 256;

/** Abandoned transfers are pruned once silent this long (opportunistically, on the next init). */
const TRANSFER_TTL_MS = 5 * 60_000;
/** Saved files are deleted once this old, on the next saved-file init. The
 *  agent reads one after its prompt, so a release never deletes it. */
const UPLOAD_TTL_MS = 24 * 60 * 60_000;
/** Longest saved file name, extension included. */
const MAX_NAME_CHARS = 80;
/** Longest kept extension, dot included. */
const MAX_EXTENSION_CHARS = 16;
/** Read size while hashing a saved file. */
const HASH_READ_BYTES = 1024 * 1024;
const UNSAFE_NAME_CHARS = new Set('<>:"/\\|?*[]');

/** The default directory videos and other files are saved under. */
export function defaultUploadRoot(): string {
  return join(tmpdir(), "omp-remote-uploads");
}

/**
 * A phone's file name, safe as one path segment on Windows and Unix: no path,
 * no control or reserved characters, no leading dot, whitespace as `_`, the
 * extension kept and the whole capped at {@link MAX_NAME_CHARS}. `fallback`
 * stands in for a name with nothing left.
 */
export function sanitizeUploadName(name: string, fallback = "file"): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = Array.from(base)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f && !UNSAFE_NAME_CHARS.has(ch);
    })
    .join("")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "");
  const dot = clean.lastIndexOf(".");
  const extension =
    dot > 0 && clean.length - dot <= MAX_EXTENSION_CHARS
      ? clean.slice(dot)
      : "";
  const stem = (extension ? clean.slice(0, dot) : clean).slice(
    0,
    MAX_NAME_CHARS - extension.length,
  );
  return `${stem || fallback}${extension}`;
}

function sessionDirName(sessionId: string): string {
  const clean = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return clean.slice(0, 64) || "session";
}

/** Lowercase hex SHA-256 of a file, read in pieces so a large video never
 *  sits in memory whole. */
async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const buffer = new Uint8Array(HASH_READ_BYTES);
  const handle = await open(path, "r");
  try {
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        position,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** Write `bytes` at `offset` of the file at `path`. A handle is held only for
 *  the write: one left open would be closed by the garbage collector, which
 *  Bun treats as an error, should the assembler be dropped mid-transfer. */
async function writeAt(
  path: string,
  bytes: Uint8Array,
  offset: number,
): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.write(bytes, 0, bytes.length, offset);
  } finally {
    await handle.close();
  }
}

/**
 * Reassembles a phone's chunked, sealed attachment upload into one verified
 * resource. Bounds come from the protocol (whole-resource per type + per
 * chunk); integrity is checked against the announced SHA-256 and byte count, so
 * a corrupted or reordered stream can never yield a resource. Clockless — the
 * caller supplies `now`, so tests stay timer-free; a fresh `init`
 * opportunistically expires stale transfers rather than a wall-clock timer.
 *
 * Images assemble in memory and become model image content. Models take no
 * other type, so a video or any other file streams to a file under the upload
 * root (each chunk written at its own offset, the hash read back from disk at
 * the end) and its prompt names the file. A failed transfer's partial file is
 * deleted; a ready one stays for the agent to open, until a later saved-file
 * init prunes it after a day.
 *
 * A phone whose link dropped sends the init and chunks again from the count it
 * last heard. A repeat never counts twice: the first copy of a chunk stands
 * and the answer is where the transfer stands. A frame of a transfer that
 * already ended gets the answer it ended with, and a chunk of one this host
 * never knew (omp restarted) gets `expired`, so the phone stops sending it.
 */
export class ResourceAssembler {
  readonly #cbs: ResourceAssemblerCallbacks;
  readonly #now: () => number;
  readonly #uploadRoot: string;
  readonly #pending = new Map<string, PendingTransfer>();
  readonly #resources = new Map<string, AssembledResource>();
  /** How recent transfers ended, by transfer id; see {@link MAX_ENDED}. */
  readonly #ended = new Map<string, EndedTransfer>();
  /** File work still running, for {@link idle}. */
  readonly #work = new Set<Promise<void>>();

  constructor(
    cbs: ResourceAssemblerCallbacks,
    options: ResourceAssemblerOptions = {},
  ) {
    this.#cbs = cbs;
    this.#now = options.now ?? Date.now;
    this.#uploadRoot = options.uploadRoot ?? defaultUploadRoot();
  }

  init(frame: ResourceInitFrame): void {
    this.#pruneStale();
    // Sent again after a reconnect: answer where the transfer stands.
    const known = this.#pending.get(frame.transferId);
    if (known) {
      this.#reportProgress(known);
      return;
    }
    if (this.#repeatEnd(frame.transferId)) return;
    const max = maxResourceBytes(frame.mimeType);
    if (frame.size < 0 || frame.size > max) {
      this.#reject(frame.transferId, "too-large");
      return;
    }
    const maxChunks = Math.ceil(max / MAX_RESOURCE_CHUNK_BYTES) + 1;
    if (frame.totalChunks < 1 || frame.totalChunks > maxChunks) {
      this.#reject(frame.transferId, "too-large");
      return;
    }
    // Images become model content; anything else is saved for the agent to open.
    if (!frame.mimeType.startsWith("image/")) {
      this.#initSaved(
        frame,
        frame.mimeType.startsWith("video/") ? "video" : "file",
      );
      return;
    }
    this.#pending.set(frame.transferId, {
      kind: "image",
      meta: frame,
      chunks: new Array<Uint8Array | undefined>(frame.totalChunks).fill(
        undefined,
      ),
      prefix: 0,
      bytes: 0,
      touchedAt: this.#now(),
    });
  }

  chunk(frame: ResourceChunkFrame): void {
    const transfer = this.#pending.get(frame.transferId);
    if (!transfer) {
      if (!this.#repeatEnd(frame.transferId))
        this.#reject(frame.transferId, "expired");
      return;
    }
    if (transfer.kind === "saved") {
      this.#savedChunk(frame, transfer);
      return;
    }
    if (frame.index < 0 || frame.index >= transfer.chunks.length) {
      this.#fail(frame.transferId, "internal");
      return;
    }
    transfer.touchedAt = this.#now();
    // Sent again after a reconnect: the first copy stands (the SHA-256 check
    // catches a bad one) and the answer says where to go on from.
    if (transfer.chunks[frame.index] !== undefined) {
      this.#reportProgress(transfer);
      return;
    }
    // Buffer.from is lenient on malformed base64; the SHA-256 check below is the
    // real integrity gate, so a bad decode can never pass as a valid resource.
    const bytes = Buffer.from(frame.data, "base64");
    if (bytes.length > MAX_RESOURCE_CHUNK_BYTES) {
      this.#fail(frame.transferId, "too-large");
      return;
    }
    transfer.chunks[frame.index] = bytes;
    transfer.bytes += bytes.length;
    if (transfer.bytes > MAX_RESOURCE_BYTES) {
      this.#fail(frame.transferId, "too-large");
      return;
    }
    const { chunks } = transfer;
    while (transfer.prefix < chunks.length && chunks[transfer.prefix])
      transfer.prefix += 1;
    this.#reportProgress(transfer);
    if (transfer.prefix === chunks.length)
      this.#finish(frame.transferId, transfer);
  }

  /** The phone dropped the upload: forget it, delete a saved transfer's
   *  partial file, and free a resource it will never send. */
  abort(transferId: string): void {
    const transfer = this.#pending.get(transferId);
    if (transfer?.kind === "saved") {
      this.#settleSaved(transfer);
      return;
    }
    const end = this.#ended.get(transferId);
    if (!transfer && end?.kind !== "ready") return;
    this.#pending.delete(transferId);
    if (end?.kind === "ready") this.#resources.delete(end.resourceId);
    this.#remember(transferId, { kind: "aborted" });
  }

  /**
   * Resolve resource ids to their assembled resources, in order. Returns the
   * missing ids instead when any is not ready, so the caller refuses the send
   * rather than silently dropping an attachment.
   */
  resolve(
    ids: readonly string[],
  ):
    | { ok: true; resources: AssembledResource[] }
    | { ok: false; missing: string[] } {
    const resources: AssembledResource[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const resource = this.#resources.get(id);
      if (resource) resources.push(resource);
      else missing.push(id);
    }
    return missing.length === 0
      ? { ok: true, resources }
      : { ok: false, missing };
  }

  /** Drop a resolved resource once its prompt has consumed it. A saved file
   *  stays: the agent opens it after the prompt. */
  release(id: string): void {
    this.#resources.delete(id);
  }

  /** Resolves once every file operation started so far (and any it started) is done. */
  async idle(): Promise<void> {
    while (this.#work.size > 0) await Promise.all([...this.#work]);
  }

  #finish(transferId: string, transfer: ImageTransfer): void {
    this.#pending.delete(transferId);
    if (transfer.bytes !== transfer.meta.size) {
      this.#reject(transferId, "integrity");
      return;
    }
    const full = new Uint8Array(transfer.bytes);
    let offset = 0;
    for (const chunk of transfer.chunks) {
      if (!chunk) {
        this.#reject(transferId, "internal");
        return;
      }
      full.set(chunk, offset);
      offset += chunk.length;
    }
    const digest = createHash("sha256").update(full).digest("hex");
    if (digest !== transfer.meta.sha256.toLowerCase()) {
      this.#reject(transferId, "integrity");
      return;
    }
    const resourceId = randomUUID();
    this.#resources.set(resourceId, {
      kind: "image",
      mimeType: transfer.meta.mimeType,
      data: Buffer.from(full).toString("base64"),
    });
    this.#remember(transferId, { kind: "ready", resourceId });
    this.#cbs.onReady(transferId, resourceId);
  }

  #fail(transferId: string, code: ResourceErrorCode): void {
    const transfer = this.#pending.get(transferId);
    if (transfer?.kind === "saved") {
      this.#settleSaved(transfer, code);
      return;
    }
    this.#pending.delete(transferId);
    this.#reject(transferId, code);
  }

  /** End a transfer that is not in progress with `code`, and report it. */
  #reject(transferId: string, code: ResourceErrorCode): void {
    this.#remember(transferId, { kind: "failed", code });
    this.#cbs.onError(transferId, code);
  }

  #remember(transferId: string, end: EndedTransfer): void {
    this.#ended.delete(transferId);
    this.#ended.set(transferId, end);
    if (this.#ended.size <= MAX_ENDED) return;
    const oldest = this.#ended.keys().next().value;
    if (oldest !== undefined) this.#ended.delete(oldest);
  }

  /** Answer a frame of a transfer that already ended as it ended; false when
   *  none did. An abort gets no answer: the phone ended it itself. */
  #repeatEnd(transferId: string): boolean {
    const end = this.#ended.get(transferId);
    if (end === undefined) return false;
    if (end.kind === "failed") this.#cbs.onError(transferId, end.code);
    else if (end.kind === "ready") {
      // Once a prompt took the resource it is gone.
      if (this.#resources.has(end.resourceId))
        this.#cbs.onReady(transferId, end.resourceId);
      else this.#cbs.onError(transferId, "expired");
    }
    return true;
  }

  /** Report how many leading chunks a transfer holds; for a saved file, once
   *  the writes queued before it are on disk. */
  #reportProgress(transfer: PendingTransfer): void {
    const { transferId } = transfer.meta;
    if (transfer.kind === "image") {
      this.#cbs.onProgress(transferId, transfer.prefix);
      return;
    }
    this.#queue(transfer, async () =>
      this.#cbs.onProgress(transferId, transfer.prefix),
    );
  }

  #pruneStale(): void {
    const cutoff = this.#now() - TRANSFER_TTL_MS;
    for (const [id, transfer] of this.#pending)
      if (transfer.touchedAt < cutoff) this.#fail(id, "expired");
  }

  #initSaved(
    frame: ResourceInitFrame,
    resourceKind: AssembledFile["kind"],
  ): void {
    this.#track(this.#pruneUploads());
    const dir = join(this.#uploadRoot, sessionDirName(frame.sessionId));
    const name = sanitizeUploadName(frame.name, resourceKind);
    const path = join(dir, `${randomUUID()}-${name}`);
    const transfer: SavedTransfer = {
      kind: "saved",
      resourceKind,
      meta: frame,
      path,
      seen: new Array<boolean>(frame.totalChunks).fill(false),
      written: new Array<boolean>(frame.totalChunks).fill(false),
      prefix: 0,
      bytes: 0,
      touchedAt: this.#now(),
      tail: Promise.resolve(),
      settled: false,
    };
    this.#pending.set(frame.transferId, transfer);
    this.#queue(transfer, async () => {
      // Owner-only: the files are the user's, in a directory other local
      // users can list. Windows ignores the modes.
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // `wx` never reuses an existing file.
      await writeFile(path, new Uint8Array(0), { flag: "wx", mode: 0o600 });
    });
  }

  #savedChunk(frame: ResourceChunkFrame, transfer: SavedTransfer): void {
    const { transferId, index } = frame;
    if (index < 0 || index >= transfer.seen.length) {
      this.#fail(transferId, "internal");
      return;
    }
    transfer.touchedAt = this.#now();
    // Sent again after a reconnect: the first copy stands.
    if (transfer.seen[index]) {
      this.#reportProgress(transfer);
      return;
    }
    const bytes = Buffer.from(frame.data, "base64");
    if (bytes.length > MAX_RESOURCE_CHUNK_BYTES) {
      this.#fail(transferId, "too-large");
      return;
    }
    const offset = index * MAX_RESOURCE_CHUNK_BYTES;
    // Past the announced size: the file would outgrow it, so stop here.
    if (offset + bytes.length > transfer.meta.size) {
      this.#fail(transferId, "integrity");
      return;
    }
    transfer.seen[index] = true;
    transfer.bytes += bytes.length;
    this.#queue(transfer, async () => {
      await writeAt(transfer.path, bytes, offset);
      const { written } = transfer;
      written[index] = true;
      while (transfer.prefix < written.length && written[transfer.prefix])
        transfer.prefix += 1;
      this.#cbs.onProgress(transferId, transfer.prefix);
      if (transfer.prefix === written.length) await this.#finishSaved(transfer);
    });
  }

  async #finishSaved(transfer: SavedTransfer): Promise<void> {
    const { meta } = transfer;
    if (transfer.bytes !== meta.size) {
      this.#settleSaved(transfer, "integrity");
      return;
    }
    const digest = await hashFile(transfer.path);
    if (digest !== meta.sha256.toLowerCase()) {
      this.#settleSaved(transfer, "integrity");
      return;
    }
    transfer.settled = true;
    this.#pending.delete(meta.transferId);
    const resourceId = randomUUID();
    this.#resources.set(resourceId, {
      kind: transfer.resourceKind,
      path: transfer.path,
      mimeType: meta.mimeType,
      size: meta.size,
      name: meta.name,
    });
    this.#remember(meta.transferId, { kind: "ready", resourceId });
    this.#cbs.onReady(meta.transferId, resourceId);
  }

  /** Run `step` after the transfer's earlier file work; a throw fails it. */
  #queue(transfer: SavedTransfer, step: () => Promise<void>): void {
    transfer.tail = transfer.tail.then(async () => {
      if (transfer.settled) return;
      try {
        await step();
      } catch {
        this.#settleSaved(transfer, "internal");
      }
    });
    this.#track(transfer.tail);
  }

  /** End a saved transfer that will not become a resource: report `code`
   *  (none for an abort), then delete its partial file after any write in
   *  flight. */
  #settleSaved(transfer: SavedTransfer, code?: ResourceErrorCode): void {
    if (transfer.settled) return;
    transfer.settled = true;
    const { transferId } = transfer.meta;
    this.#pending.delete(transferId);
    if (code === undefined) this.#remember(transferId, { kind: "aborted" });
    else this.#reject(transferId, code);
    transfer.tail = transfer.tail.then(async () => {
      // Settled: no step of the transfer writes after this.
      await rm(transfer.path, { force: true }).catch(() => {});
    });
    this.#track(transfer.tail);
  }

  /** Delete saved files older than {@link UPLOAD_TTL_MS} by their mtime,
   *  except those of a transfer or resource still held here. */
  async #pruneUploads(): Promise<void> {
    const cutoff = this.#now() - UPLOAD_TTL_MS;
    const held = new Set<string>();
    for (const transfer of this.#pending.values())
      if (transfer.kind === "saved") held.add(transfer.path);
    for (const resource of this.#resources.values())
      if (resource.kind !== "image") held.add(resource.path);
    let sessions: string[];
    try {
      sessions = await readdir(this.#uploadRoot);
    } catch {
      return; // nothing saved yet
    }
    for (const session of sessions) {
      const dir = join(this.#uploadRoot, session);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue; // not a directory, or gone meanwhile
      }
      for (const name of names) {
        const path = join(dir, name);
        if (held.has(path)) continue;
        try {
          if ((await stat(path)).mtimeMs < cutoff)
            await rm(path, { force: true });
        } catch {
          // gone meanwhile, or not ours to delete: leave it
        }
      }
    }
  }

  #track(work: Promise<void>): void {
    const tracked = work.finally(() => this.#work.delete(tracked));
    this.#work.add(tracked);
  }
}
