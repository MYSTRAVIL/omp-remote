import {
  COLLAB_PROTO,
  type GuestFrame,
  type ParsedCollabLink,
  packEnvelope,
  parseCollabLink,
  unpackEnvelope,
} from "@oh-my-pi/pi-wire";
/**
 * Headless Collab guest transport. Joins a room over the relay, performs the
 * `hello` handshake, and pumps sealed frames: inbound sealed payloads are
 * decrypted and surfaced as raw JSON (the adapter Zod-parses them), outbound
 * guest frames are sealed and enveloped. A thin wrapper over the proven wire
 * primitives; higher-level translation/lifecycle lives in the adapter.
 *
 * The socket is abstracted behind {@link GuestSocket} so the adapter can be
 * unit-tested without a real network, mirroring the uplink's socket seam.
 */
import { type Scheduler, defaultScheduler } from "@omp-remote/protocol";
import { importRoomKey, open, seal } from "./wire";

/** Transport seam: a binary WebSocket to the relay. The default wraps `WebSocket`. */
export interface GuestSocket {
  send(data: Uint8Array): void;
  close(): void;
  onOpen(cb: () => void): void;
  onClose(cb: (reason: string) => void): void;
  onMessage(cb: (data: unknown) => void): void;
  onError(cb: () => void): void;
  /** Send a WebSocket ping; the relay answers with a pong. */
  ping(): void;
  onPong(cb: () => void): void;
}

export type GuestSocketFactory = (wsUrl: string) => GuestSocket;
export type CollabCloseCode = "transport-closed" | "decrypt-failed";

/** How often an open guest pings the relay (omp's host uses the same 15 s). */
export const GUEST_PING_INTERVAL_MS = 15_000;
/**
 * Ping ticks without a frame or pong before the guest drops the socket: 30-45 s
 * of silence. A guest sends nothing after `hello` (prompts go over IPC), so
 * without this a socket the relay closed while the FIN was lost stays
 * "established" here forever and the session silently stops updating.
 */
export const GUEST_SILENT_TICKS = 3;

const browserGuestSocket: GuestSocketFactory = (wsUrl) => {
  // Bun's client WebSocket has ping() and a "pong" event; the DOM type lacks them.
  const ws = new WebSocket(wsUrl) as unknown as WebSocket & { ping(): void };
  ws.binaryType = "arraybuffer";
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(1000),
    onOpen: (cb) => ws.addEventListener("open", () => cb(), { once: true }),
    onClose: (cb) =>
      ws.addEventListener("close", (ev) => cb(ev.reason || `code ${ev.code}`), {
        once: true,
      }),
    onMessage: (cb) => ws.addEventListener("message", (ev) => cb(ev.data)),
    onError: (cb) => ws.addEventListener("error", () => cb(), { once: true }),
    ping: () => ws.ping(),
    onPong: (cb) => ws.addEventListener("pong", () => cb()),
  };
};

export interface CollabGuestOptions {
  /** Collab control or view link. */
  link: string;
  /** Display name the host shows for this participant. */
  name?: string;
  /** Join read-only even if the link carries a write token. */
  readOnly?: boolean;
  socketFactory?: GuestSocketFactory;
  /** Keepalive timer source; injectable for deterministic tests. */
  scheduler?: Scheduler;
}

export class CollabGuest {
  /** A decrypted inbound host frame as raw JSON; the adapter validates it. */
  onFrame?: (frame: unknown, fromPeer: number) => void;
  /** Terminal close (relay drop, room closed, or bad key). */
  onClose?: (code: CollabCloseCode) => void;
  onOpen?: () => void;

  readonly #link: ParsedCollabLink;
  readonly #name: string;
  readonly #writeToken?: Uint8Array;
  readonly #factory: GuestSocketFactory;
  readonly #scheduler: Scheduler;
  #cancelPing: (() => void) | undefined;
  #silentTicks = 0;
  #socket: GuestSocket | null = null;
  #key: CryptoKey | null = null;
  #sendChain: Promise<void> = Promise.resolve();
  #recvChain: Promise<void> = Promise.resolve();
  #closed = false;
  /** Settles `true` once `hello` is on the wire, `false` if the guest closes
   *  first. Queued frames wait on it: a WebSocket throws on `send` while it is
   *  still connecting, and nothing may precede `hello`. */
  readonly #ready = Promise.withResolvers<boolean>();
  #handshake: Promise<void> = Promise.resolve();

  constructor(opts: CollabGuestOptions) {
    const link = parseCollabLink(opts.link);
    if ("error" in link) throw new Error(link.error);
    this.#link = link;
    this.#name = opts.name ?? "omp-remote";
    this.#writeToken = opts.readOnly ? undefined : this.#link.writeToken;
    this.#factory = opts.socketFactory ?? browserGuestSocket;
    this.#scheduler = opts.scheduler ?? defaultScheduler;
  }

  get canWrite(): boolean {
    return this.#writeToken !== undefined;
  }

  async start(): Promise<void> {
    this.#key = await importRoomKey(this.#link.key);
    const socket = this.#factory(`${this.#link.wsUrl}?role=guest`);
    this.#socket = socket;
    socket.onOpen(() => {
      this.#handshake = this.#sealAndSend(this.#hello()).then(() => {
        this.#ready.resolve(!this.#closed);
      });
      this.#startKeepalive(socket);
      this.onOpen?.();
    });
    socket.onMessage((data) => {
      this.#silentTicks = 0;
      this.#recvChain = this.#recvChain.then(() => this.#onMessage(data));
    });
    socket.onPong(() => {
      this.#silentTicks = 0;
    });
    // What came before the close still counts, though it is not decrypted
    // yet: omp's goodbye is the last thing it sends.
    socket.onClose(() => {
      this.#recvChain = this.#recvChain.then(() =>
        this.#fail("transport-closed"),
      );
    });
    socket.onError(() => {});
  }

  /**
   * Seal and send a guest frame. Sends are serialized so they hit the wire in
   * order, and wait for the handshake, so a frame queued while the socket is
   * connecting goes out after `hello` instead of throwing.
   */
  send(frame: GuestFrame): void {
    this.#sendChain = this.#sendChain.then(async () => {
      if (await this.#ready.promise) await this.#sealAndSend(frame);
    });
  }

  /** Say `hello` again on this socket, after anything already queued: the
   *  host shed this guest and drops what it sends until it rejoins. The
   *  host answers with a fresh welcome and snapshot. */
  rejoin(): void {
    this.send(this.#hello());
  }

  #hello(): GuestFrame {
    const hello: GuestFrame = {
      t: "hello",
      proto: COLLAB_PROTO,
      name: this.#name,
    };
    if (this.#writeToken)
      hello.writeToken = Buffer.from(this.#writeToken).toString("base64url");
    return hello;
  }

  /** Never rejects: a socket that refuses a frame closes the guest instead. */
  async #sealAndSend(frame: GuestFrame): Promise<void> {
    const key = this.#key;
    if (this.#closed || !key) return;
    try {
      const payload = await seal(key, frame);
      // Re-read after the await: the guest may have closed meanwhile.
      const socket = this.#socket;
      if (this.#closed || !socket) return;
      socket.send(packEnvelope(0, payload));
    } catch {
      this.#fail("transport-closed");
    }
  }

  /**
   * Resolves once all queued sends and receives have settled (test/shutdown
   * aid). Sends queued before the handshake settle only once the socket opens
   * or the guest closes, so call `stop()` first when shutting down unopened.
   */
  settled(): Promise<void> {
    return Promise.allSettled([
      this.#handshake,
      this.#sendChain,
      this.#recvChain,
    ]).then(() => undefined);
  }

  stop(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ready.resolve(false);
    this.#cancelPing?.();
    this.#socket?.close();
    this.#socket = null;
  }

  #startKeepalive(socket: GuestSocket): void {
    this.#silentTicks = 0;
    this.#cancelPing = this.#scheduler.setInterval(() => {
      if (this.#closed) return;
      this.#silentTicks++;
      if (this.#silentTicks >= GUEST_SILENT_TICKS) {
        this.#fail("transport-closed");
        return;
      }
      try {
        socket.ping();
      } catch {
        this.#fail("transport-closed");
      }
    }, GUEST_PING_INTERVAL_MS);
  }

  async #onMessage(data: unknown): Promise<void> {
    if (typeof data === "string") return; // relay control (e.g. room-closed) arrives via onClose too
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : data instanceof Uint8Array
          ? data
          : null;
    if (!bytes || !this.#key) return;
    const env = unpackEnvelope(bytes);
    if (!env) return;
    let frame: unknown;
    try {
      frame = await open(this.#key, env.payload);
    } catch {
      this.#fail("decrypt-failed");
      return;
    }
    if (!this.#closed) this.onFrame?.(frame, env.peerId);
  }

  #fail(code: CollabCloseCode): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ready.resolve(false);
    this.#cancelPing?.();
    this.#socket?.close();
    this.#socket = null;
    this.onClose?.(code);
  }
}
