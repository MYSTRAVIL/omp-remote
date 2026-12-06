/**
 * The loopback Collab relay. With `agent.collab` on, the host-agent serves
 * {@link CollabRelay} on 127.0.0.1, and omp's `collab.relayUrl` points at it
 * (`omp-remote install` sets it). omp hosts each session's room here and the
 * agent joins it as a guest, so Collab traffic never leaves the machine: omp's
 * send queue drains at loopback speed instead of the home uplink's, and a
 * chatty background job no longer overflows it ("collab send backlog exceeded
 * its limit"). omp accepts a plain `ws://` relay only on localhost.
 *
 * Content-blind like the aggregator's relay: it routes `[4B peerId][sealed]`
 * frames by their header and never holds a room key.
 */
import {
  type CollabPort,
  CollabRelay,
  type CollabRole,
  type Scheduler,
  collabRoomRequest,
  defaultScheduler,
} from "@omp-remote/protocol";
import type { Server, ServerWebSocket } from "bun";

export const COLLAB_RELAY_HOST = "127.0.0.1";

/** Body of the 404 the relay sends any request that is not a room upgrade;
 *  `omp-remote doctor` looks for it to tell the relay from another program. */
export const COLLAB_RELAY_BANNER = "omp-remote collab relay";

/** The value omp's `collab.relayUrl` must hold to use the relay on `port`. */
export function collabRelayUrl(port: number): string {
  return `ws://${COLLAB_RELAY_HOST}:${port}`;
}

/**
 * A peer whose unsent backlog passes this is closed 1013 and rejoins. Only a
 * guest that stops reading gets there: the relay reads every host as fast as
 * it writes, which is the point of serving it on loopback.
 */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const BACKPRESSURE_CODE = 1013;

interface PeerData {
  roomId: string;
  role: CollabRole;
  peerId: number;
  port: LoopbackPort | undefined;
}

/** A relay socket seen as a {@link CollabPort}, closed instead of queueing past the cap. */
class LoopbackPort implements CollabPort {
  readonly id: string;
  readonly #ws: ServerWebSocket<PeerData>;
  readonly #maxBuffered: number;
  #closed = false;
  constructor(id: string, ws: ServerWebSocket<PeerData>, maxBuffered: number) {
    this.id = id;
    this.#ws = ws;
    this.#maxBuffered = maxBuffered;
  }
  sendBinary(data: Uint8Array): void {
    if (this.#writable()) this.#ws.send(data);
  }
  sendText(text: string): void {
    if (this.#writable()) this.#ws.send(text);
  }
  ping(): void {
    if (this.#writable()) this.#ws.ping();
  }
  close(code?: number, reason?: string): void {
    if (this.#closed) return;
    // Marked first: Bun runs the close handler synchronously.
    this.#closed = true;
    this.#ws.close(code, reason);
  }
  #writable(): boolean {
    if (this.#closed) return false;
    if (this.#ws.getBufferedAmount() <= this.#maxBuffered) return true;
    this.close(BACKPRESSURE_CODE, "backpressure");
    return false;
  }
}

/** The relay could not listen; `code` says why. */
export class CollabRelayListenError extends Error {
  readonly code: "port-in-use" | "listen-failed";
  constructor(code: "port-in-use" | "listen-failed", cause: unknown) {
    super(`collab relay could not listen: ${String(cause)}`, { cause });
    this.code = code;
  }
}

export interface CollabRelayServer {
  /** The port it listens on (the bound one when asked for port 0). */
  readonly port: number;
  stop(): void;
}

export interface CollabRelayOptions {
  port: number;
  /** Timers for the host liveness check; tests inject one. */
  scheduler?: Scheduler;
  maxBufferedBytes?: number;
}

/** Listen on 127.0.0.1:`port`; throws {@link CollabRelayListenError}. */
export function startCollabRelay(opts: CollabRelayOptions): CollabRelayServer {
  const relay = new CollabRelay(opts.scheduler ?? defaultScheduler);
  const maxBuffered = opts.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  let nextId = 0;
  let http: Server<PeerData>;
  try {
    http = Bun.serve<PeerData>({
      hostname: COLLAB_RELAY_HOST,
      port: opts.port,
      fetch(req, server) {
        const room = collabRoomRequest(new URL(req.url));
        if (room === undefined)
          return new Response(COLLAB_RELAY_BANNER, { status: 404 });
        if (
          server.upgrade(req, { data: { ...room, peerId: 0, port: undefined } })
        )
          return undefined;
        return new Response("expected websocket upgrade", { status: 426 });
      },
      websocket: {
        sendPings: true,
        // Bun drops a send past this limit; keep it above the cap so the 1013
        // close comes first and no frame is dropped silently.
        backpressureLimit: maxBuffered + (1 << 20),
        open(ws) {
          const port = new LoopbackPort(`p${nextId++}`, ws, maxBuffered);
          ws.data.port = port;
          ws.data.peerId = relay.join(port, ws.data.roomId, ws.data.role);
        },
        message(ws, raw) {
          const { port, roomId, role, peerId } = ws.data;
          if (port === undefined) return;
          // Anything from a host shows it is alive (see `CollabRelay.heard`).
          relay.heard(port, roomId);
          // Relay control is relay-originated only; peers send binary frames.
          if (typeof raw !== "string")
            relay.routeBinary(port, roomId, role, peerId, raw);
        },
        pong(ws) {
          if (ws.data.port) relay.heard(ws.data.port, ws.data.roomId);
        },
        close(ws) {
          const { port, roomId, role, peerId } = ws.data;
          if (port) relay.leave(port, roomId, role, peerId);
        },
      },
    });
  } catch (err) {
    const inUse =
      err instanceof Error && "code" in err && err.code === "EADDRINUSE";
    throw new CollabRelayListenError(
      inUse ? "port-in-use" : "listen-failed",
      err,
    );
  }
  return {
    port: http.port ?? opts.port,
    stop: () => void http.stop(true),
  };
}
