/**
 * The Collab relay (spec "Architecture C", option A). The host-agent serves it
 * on loopback for the omp sessions on its machine; the aggregator can still
 * serve it (`server.collabRelay`) for rooms opened against it.
 *
 * omp's Collab protocol frames a message as `[4B big-endian peerId][sealed]`.
 * This relay reads and rewrites ONLY that 4-byte routing header and forwards the
 * sealed payload VERBATIM: it never decrypts, parses, or logs content, so it is
 * as content-blind as the aggregator's `BlindRouter`. It lets omp sessions host
 * their Collab rooms on our own relay instead of `my.omp.sh`.
 *
 * Routing (mirrors pi-coding-agent@18.1.20 collab/relay-client.ts + protocol.ts):
 *   guest -> relay : peerId is always 0; the relay stamps it to the sender's id
 *                    before forwarding to the host, so the host knows who spoke.
 *   host  -> relay : peerId 0 broadcasts to every guest; peerId N targets guest N.
 *                    Delivered to guests stamped 0 (the host is always peer 0).
 *   control (TEXT JSON, relay-originated): -> host {peer-joined|peer-left,peer};
 *                    -> guest {room-closed}.
 *
 * Host replacement: omp dials `<origin>/r/<roomId>?role=host` and keeps only the
 * origin of its `collab.relayUrl`, so a host join carries no credential, just a
 * room id. A second host for a room is the same process reconnecting after its
 * old socket went half-open, or someone who learned the room id. The relay holds
 * the newcomer and pings the current host:
 *   - it answers (a pong or any frame) within {@link HOST_LIVENESS_MS}: it is
 *     alive, so the newcomer is refused with 4009 and the room stays as it is;
 *   - it stays silent: it is evicted (closed 1012, non-fatal, so omp would
 *     reconnect), the room is torn down as if it had left, and the newcomer
 *     takes it;
 *   - it closes first: the newcomer takes the room at once.
 * A reconnecting host's old socket cannot answer, so it never draws the 4009
 * that omp before 18.3.3 took as fatal. Later omp retries 4009 for 150 s, but
 * eviction still does better: the host is back within seconds instead of after
 * the idle-timeout reap, and it holds the room before a guest rejoins. A third
 * host join while one waits is refused with 4009. A guest that joins a hostless
 * room is admitted and its `hello` dropped (omp's reference relay closes it
 * with 4004 instead); the next host to take the room closes it with
 * `room-closed`, so it rejoins and greets that host. Every route/leave is
 * identity-checked against the sending port, so late frames or closes from
 * evicted, waiting or refused sockets never touch the new room.
 */

import { type Scheduler, defaultScheduler } from "./scheduler";

/** `[4B uint32 BE peerId]` header; from `@oh-my-pi/pi-wire` ENVELOPE_HEADER_LENGTH. */
const PEER_HEADER = 4;
const CLOSE_HOST_REPLACED = 1012;
const CLOSE_ROOM_CLOSED = 4001;
/** omp's "a host is already connected for this room". */
const CLOSE_HOST_CONFLICT = 4009;
/**
 * How long a host join waits for the current host to answer a ping. A live host
 * answers within one round trip, a half-open socket never. Long enough for a
 * slow link, short enough that a reconnecting host is back within seconds.
 */
export const HOST_LIVENESS_MS = 3_000;

export type CollabRole = "host" | "guest";

const ROOM_PATH = /^\/r\/([A-Za-z0-9_-]{10,64})$/;

/**
 * The room and role a relay request asks for (`/r/<roomId>?role=host|guest`),
 * or undefined when it is not a room request.
 */
export function collabRoomRequest(
  url: URL,
): { roomId: string; role: CollabRole } | undefined {
  const roomId = ROOM_PATH.exec(url.pathname)?.[1];
  const role = url.searchParams.get("role");
  if (roomId === undefined || (role !== "host" && role !== "guest"))
    return undefined;
  return { roomId, role };
}

/** A connected Collab peer, abstracted from the transport (a WS in production). */
export interface CollabPort {
  readonly id: string;
  /** Forward an opaque sealed frame (the relay only touches its 4-byte header). */
  sendBinary(data: Uint8Array): void;
  /** Send a clear relay-control message (never session data). */
  sendText(text: string): void;
  /** Ask the peer for a pong; the transport reports it to {@link CollabRelay.heard}. */
  ping(): void;
  close(code?: number, reason?: string): void;
}

/** A second host's join, waiting while the current host is pinged. */
interface HostCheck {
  readonly candidate: CollabPort;
  /** Cancels the answer deadline. */
  readonly cancel: () => void;
}

interface CollabRoom {
  host: CollabPort | null;
  guests: Map<number, CollabPort>;
  nextPeer: number;
  check: HostCheck | undefined;
}

function readPeer(data: Uint8Array): number {
  return new DataView(data.buffer, data.byteOffset, PEER_HEADER).getUint32(
    0,
    false,
  );
}

function writePeer(data: Uint8Array, peerId: number): void {
  new DataView(data.buffer, data.byteOffset, PEER_HEADER).setUint32(
    0,
    peerId,
    false,
  );
}

export class CollabRelay {
  readonly #rooms = new Map<string, CollabRoom>();
  readonly #scheduler: Scheduler;

  constructor(scheduler: Scheduler = defaultScheduler) {
    this.#scheduler = scheduler;
  }

  /** Live room count (tests/metrics). */
  get roomCount(): number {
    return this.#rooms.size;
  }

  #room(roomId: string): CollabRoom {
    let room = this.#rooms.get(roomId);
    if (!room) {
      room = { host: null, guests: new Map(), nextPeer: 1, check: undefined };
      this.#rooms.set(roomId, room);
    }
    return room;
  }

  /**
   * Admit a peer to a room. Returns its peerId (guests get 1,2,…; a host is 0).
   * A host join for a room that has a host waits on that host's answer to a
   * ping, and is closed 4009 if it comes (see the module comment).
   */
  join(port: CollabPort, roomId: string, role: CollabRole): number {
    if (role === "host") {
      const room = this.#rooms.get(roomId);
      const current = room?.host;
      if (!room || !current) {
        this.#seat(port, roomId);
        return 0;
      }
      if (room.check) {
        port.close(CLOSE_HOST_CONFLICT, "host already connected");
        return 0;
      }
      room.check = {
        candidate: port,
        cancel: this.#scheduler.setTimer(
          () => this.#checkExpired(roomId, port),
          HOST_LIVENESS_MS,
        ),
      };
      current.ping();
      return 0;
    }
    const room = this.#room(roomId);
    const peerId = room.nextPeer++;
    room.guests.set(peerId, port);
    room.host?.sendText(JSON.stringify({ t: "peer-joined", peer: peerId }));
    return peerId;
  }

  /**
   * The transport heard from `port` (a pong or any frame). A host that a newer
   * host join waits on is alive, so that join is refused and the room kept.
   */
  heard(port: CollabPort, roomId: string): void {
    const room = this.#rooms.get(roomId);
    const check = room?.check;
    if (!room || !check || room.host !== port) return;
    room.check = undefined;
    check.cancel();
    check.candidate.close(CLOSE_HOST_CONFLICT, "host already connected");
  }

  /** The current host never answered: evict it and seat the waiting host. */
  #checkExpired(roomId: string, candidate: CollabPort): void {
    const room = this.#rooms.get(roomId);
    if (!room || room.check?.candidate !== candidate) return;
    room.check = undefined;
    this.#seat(candidate, roomId);
  }

  /** Make `port` the host, evicting the current one and closing every guest. */
  #seat(port: CollabPort, roomId: string): void {
    // Any guests here either belong to an evicted host or joined while the room
    // had none (their hello went nowhere, so omp would never serve them). Close
    // them so they rejoin and greet this host.
    const stale = this.#rooms.get(roomId)?.host;
    this.#closeRoom(roomId);
    stale?.close(CLOSE_HOST_REPLACED, "host replaced");
    this.#room(roomId).host = port;
  }

  /** True when `port` is the room's current occupant of `role`/`peerId`. */
  #isCurrent(
    room: CollabRoom,
    port: CollabPort,
    role: CollabRole,
    peerId: number,
  ): boolean {
    return role === "host"
      ? room.host === port
      : room.guests.get(peerId) === port;
  }

  /** Route one opaque frame from `role`/`peerId`, rewriting only its peerId header. */
  routeBinary(
    port: CollabPort,
    roomId: string,
    role: CollabRole,
    peerId: number,
    data: Uint8Array,
  ): void {
    const room = this.#rooms.get(roomId);
    if (!room || data.byteLength < PEER_HEADER) return;
    if (!this.#isCurrent(room, port, role, peerId)) return;
    if (role === "guest") {
      writePeer(data, peerId);
      room.host?.sendBinary(data);
      return;
    }
    const target = readPeer(data);
    writePeer(data, 0);
    if (target === 0) {
      for (const guest of room.guests.values()) guest.sendBinary(data);
      return;
    }
    room.guests.get(target)?.sendBinary(data);
  }

  /**
   * Detach a peer. A host leaving closes every guest with `room-closed`, and
   * hands the room to a host join that was waiting on it.
   */
  leave(
    port: CollabPort,
    roomId: string,
    role: CollabRole,
    peerId: number,
  ): void {
    const room = this.#rooms.get(roomId);
    if (!room) return;
    if (room.check?.candidate === port) {
      room.check.cancel();
      room.check = undefined;
      return;
    }
    if (!this.#isCurrent(room, port, role, peerId)) return;
    if (role === "host") {
      const candidate = room.check?.candidate;
      this.#closeRoom(roomId);
      if (candidate) this.#room(roomId).host = candidate;
      return;
    }
    room.guests.delete(peerId);
    room.host?.sendText(JSON.stringify({ t: "peer-left", peer: peerId }));
    if (!room.host && room.guests.size === 0) this.#rooms.delete(roomId);
  }

  /** Close every guest with `room-closed`, drop a waiting host join's deadline, and forget the room. */
  #closeRoom(roomId: string): void {
    const room = this.#rooms.get(roomId);
    if (!room) return;
    this.#rooms.delete(roomId);
    room.check?.cancel();
    for (const guest of room.guests.values()) {
      guest.sendText(JSON.stringify({ t: "room-closed" }));
      guest.close(CLOSE_ROOM_CLOSED, "room closed");
    }
  }
}
