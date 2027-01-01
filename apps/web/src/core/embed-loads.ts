/**
 * The local files replies embed (`<iframe src="clip.mp4">`), fetched from
 * their host when the reader taps one: asked for window by window
 * (`embedFetch`), so a large file never outruns the relay, and gone on with
 * after a new link. Of a set of pictures the host first says which it holds
 * (`embedSetFetch`). In memory only, like every transcript.
 */
import {
  EMBED_WINDOW_CHUNKS,
  type EmbedDataFrame,
  type EmbedErrorFrame,
  type EmbedFetchFrame,
  type EmbedOriginal,
  type EmbedSetFetchFrame,
  type EmbedSetFrame,
  MAX_RESOURCE_CHUNK_BYTES,
} from "@omp-remote/protocol";
import { fromBase64 } from "./base64";

/** One file: which message shows it, as what, and which half of a comparison
 *  or picture of a set it is. */
export type EmbedRef = Pick<
  EmbedFetchFrame,
  "sessionId" | "msgId" | "src" | "part" | "file" | "small"
>;

/** One set of pictures, by the message that shows it. */
export type EmbedSetRef = Pick<
  EmbedSetFetchFrame,
  "sessionId" | "msgId" | "src"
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
      /** What the host made it from; absent from an older host. */
      original?: EmbedOriginal;
    }
  | { status: "failed"; code: EmbedErrorFrame["code"] };

/** The pictures of a set, by name. */
export type EmbedSetLoad =
  | { status: "loading" }
  | { status: "ready"; files: readonly string[] }
  | { status: "failed"; code: EmbedErrorFrame["code"] };

interface Transfer {
  ref: EmbedRef;
  size: number;
  received: number;
  /** Where the window asked for ends. */
  until: number;
  /** That window is on its way. */
  asked: boolean;
  parts: Uint8Array<ArrayBuffer>[];
}

/** How many windows of one session's files are on their way at once, the small
 *  pictures of a set aside: the relay drops a phone that falls too far behind. */
const WINDOWS_MAX = 3;
/** Files kept besides the ones on screen, newest first. */
const KEEP_BYTES = 64 * 1024 * 1024;

const keyOf = ({
  sessionId,
  msgId,
  src,
  part,
  file,
  small,
}: EmbedRef): string =>
  JSON.stringify([sessionId, msgId, src, part, file, small]);

const setKeyOf = ({ sessionId, msgId, src }: EmbedSetRef): string =>
  JSON.stringify([sessionId, msgId, src]);

export class EmbedLoads {
  /** By key, the one asked for last at the end. */
  readonly #loads = new Map<string, EmbedLoad>();
  readonly #transfers = new Map<string, Transfer>();
  readonly #sets = new Map<string, { ref: EmbedSetRef; load: EmbedSetLoad }>();
  /** How many cards show each file. */
  readonly #shown = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  /** Sends a fetch; false while there is no link to the session's machine. */
  #send: (frame: EmbedFetchFrame | EmbedSetFetchFrame) => boolean = () => false;

  connect(
    send: (frame: EmbedFetchFrame | EmbedSetFetchFrame) => boolean,
  ): void {
    this.#send = send;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get(ref: EmbedRef): EmbedLoad | undefined {
    return this.#loads.get(keyOf(ref));
  }

  /** Ask for a file, unless it is here or on its way. It comes while a card
   *  shows it ({@link hold}), and without a link once there is one. */
  open(ref: EmbedRef): void {
    const key = keyOf(ref);
    const known = this.#loads.get(key);
    if (known && known.status !== "failed") return;
    const transfer: Transfer = {
      ref,
      size: 0,
      received: 0,
      until: 0,
      asked: false,
      parts: [],
    };
    this.#transfers.set(key, transfer);
    this.#set(key, { status: "loading", received: 0, size: 0 });
    this.#askNext(ref.sessionId);
  }

  getSet(ref: EmbedSetRef): EmbedSetLoad | undefined {
    return this.#sets.get(setKeyOf(ref))?.load;
  }

  /** Ask which pictures a set holds, as {@link open} asks for a file. */
  openSet(ref: EmbedSetRef): void {
    const known = this.getSet(ref);
    if (known && known.status !== "failed") return;
    this.#setSet(ref, { status: "loading" });
    this.#send({ t: "embedSetFetch", ...ref });
  }

  /** A card shows `ref` until the returned call: its file stays, and goes on
   *  if it stopped half way, when no card showed it. */
  hold(ref: EmbedRef): () => void {
    const key = keyOf(ref);
    this.#shown.set(key, (this.#shown.get(key) ?? 0) + 1);
    if (this.#transfers.has(key)) this.#askNext(ref.sessionId);
    return () => {
      const left = (this.#shown.get(key) ?? 1) - 1;
      if (left > 0) this.#shown.set(key, left);
      else this.#shown.delete(key);
      this.#trim();
    };
  }

  take(frame: EmbedDataFrame | EmbedErrorFrame | EmbedSetFrame): void {
    // An error about one picture answers another device that has the list.
    const listing =
      frame.t === "embedSet" ||
      (frame.t === "embedError" && frame.file === undefined);
    if (listing && this.getSet(frame)?.status === "loading") {
      const { sessionId, msgId, src } = frame;
      this.#setSet(
        { sessionId, msgId, src },
        frame.t === "embedSet"
          ? { status: "ready", files: frame.files }
          : { status: "failed", code: frame.code },
      );
      return;
    }
    if (frame.t === "embedSet") return;
    const key = keyOf(frame);
    const transfer = this.#transfers.get(key);
    // Another phone asked, or this one no longer waits.
    if (!transfer) return;
    if (frame.t === "embedError") {
      this.#transfers.delete(key);
      this.#set(key, { status: "failed", code: frame.code });
      this.#askNext(frame.sessionId);
      return;
    }
    if (transfer.size !== 0 && transfer.size !== frame.size) {
      // The file changed on the host.
      Object.assign(transfer, {
        size: 0,
        received: 0,
        parts: [],
        asked: false,
      });
      this.#askNext(frame.sessionId);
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
      if (transfer.received >= transfer.until) {
        transfer.asked = false;
        this.#askNext(frame.sessionId);
      }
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
      ...(frame.original === undefined ? {} : { original: frame.original }),
    });
    this.#trim();
    this.#askNext(frame.sessionId);
  }

  /** The machine of these sessions is back: go on where each file stopped. */
  resume(sessionIds: ReadonlySet<string>): void {
    for (const transfer of this.#transfers.values())
      if (sessionIds.has(transfer.ref.sessionId)) transfer.asked = false;
    for (const sessionId of sessionIds) this.#askNext(sessionId);
    for (const { ref, load } of this.#sets.values())
      if (load.status === "loading" && sessionIds.has(ref.sessionId))
        this.#send({ t: "embedSetFetch", ...ref });
  }

  /** Asks for the next windows of the session's files on screen, as many as
   *  may be on their way. */
  #askNext(sessionId: string): void {
    const own = [...this.#transfers].filter(
      ([, { ref }]) => ref.sessionId === sessionId,
    );
    let underway = own.filter(([, t]) => t.asked && !t.ref.small).length;
    for (const [key, transfer] of own) {
      const { ref, received } = transfer;
      if (transfer.asked || !this.#shown.has(key)) continue;
      if (!ref.small && underway >= WINDOWS_MAX) continue;
      transfer.until =
        received + EMBED_WINDOW_CHUNKS * MAX_RESOURCE_CHUNK_BYTES;
      transfer.asked = this.#send({
        t: "embedFetch",
        ...ref,
        offset: received,
      });
      if (transfer.asked && !ref.small) underway += 1;
    }
  }

  #set(key: string, load: EmbedLoad): void {
    this.#loads.delete(key);
    this.#loads.set(key, load);
    this.#tell();
  }

  #setSet(ref: EmbedSetRef, load: EmbedSetLoad): void {
    this.#sets.set(setKeyOf(ref), { ref, load });
    this.#tell();
  }

  #tell(): void {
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
