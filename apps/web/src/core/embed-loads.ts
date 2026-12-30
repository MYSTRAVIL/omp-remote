/**
 * The local files replies embed (`<iframe src="clip.mp4">`), fetched from
 * their host when the reader taps one: asked for window by window
 * (`embedFetch`), so a large file never outruns the relay, and gone on with
 * after a new link. In memory only, like every transcript.
 */
import {
  EMBED_WINDOW_CHUNKS,
  type EmbedDataFrame,
  type EmbedErrorFrame,
  type EmbedFetchFrame,
  MAX_RESOURCE_CHUNK_BYTES,
} from "@omp-remote/protocol";
import { fromBase64 } from "./base64";

/** One file: which message shows it, as what, and which half of a comparison. */
export type EmbedRef = Pick<
  EmbedFetchFrame,
  "sessionId" | "msgId" | "src" | "part"
>;

/** What a card shows of a file. */
export type EmbedLoad =
  | {
      status: "loading";
      /** Bytes held, and of how many; 0 of 0 while the host prepares it. */
      received: number;
      size: number;
    }
  | {
      status: "ready";
      mimeType: string;
      blob: Blob;
      url: string;
      note?: string;
    }
  | { status: "failed"; code: EmbedErrorFrame["code"] };

interface Transfer {
  ref: EmbedRef;
  size: number;
  received: number;
  /** Where the window asked for ends. */
  until: number;
  parts: Uint8Array<ArrayBuffer>[];
}

/** Files kept besides the ones on screen, newest first. */
const KEEP_BYTES = 64 * 1024 * 1024;

const keyOf = ({ sessionId, msgId, src, part }: EmbedRef): string =>
  JSON.stringify([sessionId, msgId, src, part]);

export class EmbedLoads {
  /** By key, the one asked for last at the end. */
  readonly #loads = new Map<string, EmbedLoad>();
  readonly #transfers = new Map<string, Transfer>();
  /** How many cards show each file. */
  readonly #shown = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  /** Sends a fetch; false while there is no link to the session's machine. */
  #send: (frame: EmbedFetchFrame) => boolean = () => false;

  connect(send: (frame: EmbedFetchFrame) => boolean): void {
    this.#send = send;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get(ref: EmbedRef): EmbedLoad | undefined {
    return this.#loads.get(keyOf(ref));
  }

  /** Ask for a file, unless it is here or on its way. Without a link it goes
   *  out once there is one. */
  open(ref: EmbedRef): void {
    const key = keyOf(ref);
    const known = this.#loads.get(key);
    if (known && known.status !== "failed") return;
    const transfer: Transfer = {
      ref,
      size: 0,
      received: 0,
      until: 0,
      parts: [],
    };
    this.#transfers.set(key, transfer);
    this.#set(key, { status: "loading", received: 0, size: 0 });
    this.#ask(transfer);
  }

  /** A card shows `ref` until the returned call: its file stays. */
  hold(ref: EmbedRef): () => void {
    const key = keyOf(ref);
    this.#shown.set(key, (this.#shown.get(key) ?? 0) + 1);
    return () => {
      const left = (this.#shown.get(key) ?? 1) - 1;
      if (left > 0) this.#shown.set(key, left);
      else this.#shown.delete(key);
      this.#trim();
    };
  }

  take(frame: EmbedDataFrame | EmbedErrorFrame): void {
    const key = keyOf(frame);
    const transfer = this.#transfers.get(key);
    // Another phone asked, or this one no longer waits.
    if (!transfer) return;
    if (frame.t === "embedError") {
      this.#transfers.delete(key);
      this.#set(key, { status: "failed", code: frame.code });
      return;
    }
    if (transfer.size !== 0 && transfer.size !== frame.size) {
      // The file changed on the host.
      Object.assign(transfer, { size: 0, received: 0, parts: [] });
      this.#ask(transfer);
      return;
    }
    // Asked twice around a new link, a window can come twice.
    if (frame.offset !== transfer.received) return;
    const bytes = fromBase64(frame.data);
    transfer.size = frame.size;
    transfer.parts.push(bytes);
    transfer.received += bytes.length;
    if (transfer.received < frame.size) {
      this.#set(key, {
        status: "loading",
        received: transfer.received,
        size: frame.size,
      });
      if (transfer.received >= transfer.until) this.#ask(transfer);
      return;
    }
    this.#transfers.delete(key);
    const blob = new Blob(transfer.parts, { type: frame.mimeType });
    this.#set(key, {
      status: "ready",
      mimeType: frame.mimeType,
      blob,
      url: URL.createObjectURL(blob),
      ...(frame.note === undefined ? {} : { note: frame.note }),
    });
    this.#trim();
  }

  /** The machine of these sessions is back: go on where each file stopped. */
  resume(sessionIds: ReadonlySet<string>): void {
    for (const transfer of this.#transfers.values())
      if (sessionIds.has(transfer.ref.sessionId)) this.#ask(transfer);
  }

  #ask(transfer: Transfer): void {
    const { sessionId, msgId, src, part } = transfer.ref;
    transfer.until =
      transfer.received + EMBED_WINDOW_CHUNKS * MAX_RESOURCE_CHUNK_BYTES;
    this.#send({
      t: "embedFetch",
      sessionId,
      msgId,
      src,
      part,
      offset: transfer.received,
    });
  }

  #set(key: string, load: EmbedLoad): void {
    this.#loads.delete(key);
    this.#loads.set(key, load);
    for (const listener of [...this.#listeners]) listener();
  }

  /** Lets go of the oldest files no card shows, over the budget. */
  #trim(): void {
    let kept = 0;
    for (const [key, load] of [...this.#loads].reverse()) {
      if (load.status !== "ready") continue;
      kept += load.blob.size;
      if (kept <= KEEP_BYTES || this.#shown.has(key)) continue;
      URL.revokeObjectURL(load.url);
      this.#loads.delete(key);
    }
  }
}
