import {
  type ByteSink,
  SealedChannel,
  type SessionKeys,
} from "@omp-remote/crypto";
import {
  type BackoffConfig,
  BoundedQueue,
  type ControlFrame,
  RoutedEnvelope,
  type Scheduler,
  ServerControl,
  backoffCeil,
  backoffDelay,
  defaultScheduler,
  deviceRoute,
} from "@omp-remote/protocol";
import { randomId } from "./ids";
import {
  type SessionCheck,
  type TokenRenewal,
  renewalDue,
} from "./session-check";
import type { AppStore } from "./store";

/**
 * The transport the client drives, abstracted from the browser `WebSocket` so it
 * can be tested against a double and driven against a real aggregator in the E2E.
 */
export interface ClientSocket {
  send(raw: string): void;
  onMessage(cb: (raw: string) => void): void;
  onOpen(cb: () => void): void;
  /** `cb` gets the close code the socket reported and, where it reports one,
   *  the reason the relay gave with it. */
  onClose(cb: (code: number, reason?: string) => void): void;
  close(): void;
}

/**
 * A machine this browser has paired with, plus the derived per-session keys.
 * `device` is this browser's routing tag (`deviceTag` of its public key), the
 * same on every machine: it names this device's channel with the machine.
 */
export interface PairedMachine {
  machineId: string;
  keys: SessionKeys;
  device: string;
}

/**
 * The client's link to the relay (aggregator): the socket is open, being
 * dialled, or down, waiting to retry or stopped.
 */
export type RelayState = "connected" | "connecting" | "offline";

/**
 * Why this sign-in ended: the relay revoked it, or its session token ran out
 * or is no longer accepted.
 */
export type SignOutReason = "revoked" | "expired";

/** Reconnect / keepalive / backpressure tuning for the client. */
export interface PhoneClientOptions {
  backoff?: BackoffConfig;
  /** Jitter source in `[0, 1)`; defaults to `Math.random`. */
  random?: () => number;
  /** Reconnect/keepalive timer source; defaults to the ambient globals. */
  scheduler?: Scheduler;
  /** Keepalive ping interval in ms while connected; `0` disables it. */
  keepaliveMs?: number;
  /** Outbound line queue depth; overflow drops the oldest line. */
  maxQueue?: number;
  /** Called once per change of {@link PhoneClient.relayState}. */
  onRelayState?: (state: RelayState) => void;
  /**
   * Called once when this sign-in ends; the client has stopped for good by
   * then. `"revoked"`: the relay closed the socket as signed out (a passkey
   * was revoked, or every device was signed out). `"expired"`: the session
   * token ran out (`tokenExpiresAt`), the relay closed the socket saying its
   * token expired (a relay that only says "signed out" counts as revoked), or
   * the relay no longer accepts the token (`checkSession`, `renewSession`).
   */
  onSignedOut?: (reason: SignOutReason) => void;
  /**
   * Session token expiry, epoch ms. Undefined = never expires (local dev). It
   * follows the token a renewal lands (`renewSession`).
   */
  tokenExpiresAt?: number;
  /**
   * When the session token was issued, epoch ms. With `tokenExpiresAt` it gives
   * the lifetime `renewSession` is asked at half of; absent, the client never
   * renews.
   */
  tokenIssuedAt?: number;
  /**
   * Renews the sign-in: asks the relay for a fresh token and keeps it where the
   * app keeps the sign-in, so the next dial presents it (see `renewSignIn`).
   * Asked once less than half the token's lifetime remains, checked on every
   * keepalive tick, dial and resume (`probe()`), one request at a time.
   * `"invalid"`, the relay refusing the sign-in, ends it as expired;
   * `"unsupported"`, a relay that predates renewal, stops the asking for
   * good; `"unknown"` leaves it for the next check.
   */
  renewSession?: () => Promise<TokenRenewal>;
  /** Clock for the expiry check; default Date.now. */
  now?: () => number;
  /** Pong deadline after each keepalive ping, ms; default 10_000; 0 disables the watchdog. */
  pongTimeoutMs?: number;
  /**
   * How long a dial may take to open before it is dropped and retried, ms;
   * default 8_000; 0 waits for the browser. A phone waking its radio can leave
   * a dial hanging far longer than a retry takes.
   */
  dialTimeoutMs?: number;
  /**
   * How long `probe()` waits for the relay's pong before redialling, ms, and
   * how old a pending dial must be for `probe()` to redial it; default 3_000.
   */
  probeTimeoutMs?: number;
  /**
   * How long a control frame sent to an agent that acks waits for its
   * `controlAck` before the link is doubted, ms; default 3_000. The frame is
   * then held again, the link checked as on resume (`probe()`), and the next
   * ack sends it again.
   */
  ackTimeoutMs?: number;
  /** Asks the relay whether the token is still accepted (HTTP). */
  checkSession?: () => Promise<SessionCheck>;
  /**
   * Called with a machine's id each time its channel becomes ready on a
   * socket (see {@link PhoneClient.channelReady}), after its sync is sent.
   */
  onChannelReady?: (machineId: string) => void;
  /** Called each time {@link PhoneClient.holdsControls} changes. */
  onHeldChange?: () => void;
  /** This page's own web build (`__OMP_BUILD_ID__`): see `onWebBuild`. */
  buildId?: string;
  /**
   * Called with a web build the relay serves that is not this page's
   * (`buildId`). The relay names its build on every (re)connect and again the
   * moment a deploy lands; a build is handed on when it differs from the one
   * handed on last, so a reconnect naming it again does nothing.
   */
  onWebBuild?: (build: string) => void;
}

/**
 * The close code the relay gives the `/client` socket of a sign-in it has
 * just ended (a passkey revoked, or signed out everywhere), and the reason
 * it gives when the token merely expired. A relay that predates the expiry
 * reason says "signed out" for both.
 */
const SIGNED_OUT_CLOSE = 4401;
const EXPIRED_CLOSE_REASON = "expired";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Default outbound keepalive interval; under the aggregator's idle timeout (120s). */
export const DEFAULT_KEEPALIVE_MS = 30_000;
/** Default outbound line queue depth (drop-oldest on overflow). */
export const DEFAULT_MAX_QUEUE = 256;
/** Default wait for any line after a keepalive ping before the socket counts as dead. */
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;
/** Default wait for a dial to open; see `dialTimeoutMs`. */
export const DEFAULT_DIAL_TIMEOUT_MS = 8_000;
/** Default wait for the pong a resume probe asks for; see `probe()`. */
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
/** Default wait for a control frame's `controlAck`; see `ackTimeoutMs`. */
export const DEFAULT_ACK_TIMEOUT_MS = 3_000;
/**
 * The phone's reconnect backoff: capped at 8 s, not the agent's 30 s, since a
 * person is waiting on it. Still growing, so a relay shedding load (1013) is
 * not hammered.
 */
export const PHONE_BACKOFF: BackoffConfig = {
  baseMs: 500,
  maxMs: 8_000,
  factor: 2,
};
/**
 * Dials in a row that close without ever opening before the client asks the
 * relay whether it still accepts the token. It asks again at each failed
 * dial after that whose backoff wait is at its cap.
 */
const FAILED_DIALS_BEFORE_CHECK = 2;
/**
 * How long `sendControl` keeps a control frame, ms, from when it was taken:
 * held for a link not known live, or, sent to an agent that acks, waiting for
 * its ack. Several redials fit in it, and a prompt's echo shows it waiting
 * all the while, then as not delivered. Past it the frame is dropped and
 * never sent again.
 */
export const CONTROL_HOLD_MS = 60_000;
/**
 * The same for an interrupt, ms, counted from the tap. Proving a half-open
 * socket dead and redialling takes the probe's 3 s pong deadline, one dial
 * and one hello/ack round trip: about 5 s (plus the ack wait, when the frame
 * went out on the dead socket). A Stop is about the turn on screen when it
 * was tapped; sent much later it could stop a turn begun since (a queued
 * follow-up), so past this it is dropped and the user, told so, decides again.
 */
export const INTERRUPT_HOLD_MS = 10_000;
/** Control frames kept per machine; `sendControl` refuses more. */
const MAX_HELD_CONTROLS = 32;

function toU8(data: unknown): Uint8Array {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array();
}

/**
 * A `ByteSink` for one machine's `SealedChannel`, multiplexed over the single
 * `/client` socket. Outbound bytes are written through the client's send path
 * (which queues while disconnected); inbound bytes are only ever the lines the
 * client has already matched to this route.
 */
class RouteSink implements ByteSink {
  #onBytes: ((b: Uint8Array) => void) | undefined;
  readonly #send: (raw: string) => void;
  constructor(send: (raw: string) => void) {
    this.#send = send;
  }
  send(bytes: Uint8Array): void {
    this.#send(dec.decode(bytes));
  }
  onBytes(cb: (b: Uint8Array) => void): void {
    this.#onBytes = cb;
  }
  deliver(raw: string): void {
    this.#onBytes?.(enc.encode(raw));
  }
}

/**
 * A control frame `sendControl` took: held until its machine's link is
 * proven live, then, sent to an agent that acks, kept until its ack.
 */
interface HeldControl {
  frame: ControlFrame;
  /** The id an agent that acks names it by; the frame's own when it has one
   *  (a prompt's, a subagent message's). */
  clientId: string;
  /** From this `now` on, the frame is dropped, never sent again. */
  expiresAt: number;
  /** Settles `sendControl`'s promise: true once sent (to an agent that acks,
   *  once acked), false once dropped. */
  settle: (sent: boolean) => void;
  /** When it went out on the current socket to the agent epoch `sentTo`,
   *  awaiting its ack; undefined while held. */
  sentAt: number | undefined;
  sentTo: string | undefined;
}

/**
 * The production `ClientSocket`: the browser `WebSocket` to the aggregator
 * `/client`, offering `protocols` (see `relayDial`).
 */
export function browserSocket(url: string, protocols: string[]): ClientSocket {
  const ws = new WebSocket(url, protocols);
  return {
    send: (raw) => ws.send(raw),
    onMessage: (cb) =>
      ws.addEventListener("message", (e) =>
        cb(dec.decode(toU8((e as MessageEvent).data))),
      ),
    onOpen: (cb) => ws.addEventListener("open", () => cb()),
    onClose: (cb) => ws.addEventListener("close", (e) => cb(e.code, e.reason)),
    close: () => ws.close(),
  };
}

/**
 * The PWA's connection to the aggregator: one `/client` WebSocket carrying, for
 * each paired machine, an initiator `SealedChannel` keyed by the clear `route`
 * (`machineId/device`, see `deviceRoute`). On (re)connect it attaches to every paired machine and says a
 * sealed hello on each channel. The agent answers with an ack bound to this
 * page's channel, which proves it live and bound, and each ack pulls one sealed
 * `sync`, so a late attach to a steady machine still gets the current snapshot.
 * The channel opens agent frames only under an agent epoch an ack verified, so
 * the relay cannot replay a recorded agent stream; a restarted agent's first
 * broadcast makes the channel say hello again. Frames sent before a machine's
 * first ack wait in its channel. An agent that cannot open this device's lines
 * (it no longer trusts this device) says so in a clear notice, and the store shows
 * that machine as needing a re-pair until an ack proves the keys match again.
 * Inbound lines are demultiplexed by their clear `route` to the matching
 * channel, so a line for another device's route is dropped; clear control (`machines`/`auth`) drives the store. Frame
 * plaintext is never on the wire. When the socket drops it
 * reconnects with bounded jittered backoff and re-attaches; lines sealed
 * meanwhile wait in a bounded drop-oldest queue, and an idle keepalive ping
 * holds the connection open (spec §4.1/§9).
 * A ping no line answers in time marks the socket half-open, so it is redialled.
 * Control frames (`sendControl`) go out only over a link known live; else
 * each machine holds them, unsealed, until an ack proves the link again, and
 * drops the ones held too long. An agent that acks control frames gets each
 * with an id, and the client keeps it until that agent's `controlAck`,
 * sending it again over the next live link while its hold lasts.
 * The sign-in ends, and the client stops for good, when the relay closes it as
 * signed out (or as expired), when the session token runs out, or when the
 * relay says it no longer accepts the token after dials that never open.
 * While it lasts, the client renews the sign-in (`renewSession`) once less than
 * half the token's lifetime remains, so a sign-in in use does not lapse.
 * The relay's clear `webBuild` names the web build it serves; one other than
 * this page's goes to `onWebBuild`.
 */
export class PhoneClient {
  readonly #factory: () => ClientSocket;
  readonly #machines: PairedMachine[];
  /** The machines this phone holds keys for; the aggregator lists every live one. */
  readonly #paired: ReadonlySet<string>;
  readonly #store: AppStore;
  readonly #channels = new Map<string, SealedChannel>();
  /** Machine → the agent epoch this socket already synced from. */
  readonly #synced = new Map<string, string>();
  /** Machine → an away time the user chose while its channel was not ready. */
  readonly #pendingAway = new Map<string, number>();
  readonly #sinks = new Map<string, RouteSink>();
  readonly #outbound: BoundedQueue<string>;
  readonly #backoff: BackoffConfig;
  readonly #random: () => number;
  readonly #scheduler: Scheduler;
  readonly #keepaliveMs: number;
  readonly #pongTimeoutMs: number;
  readonly #dialTimeoutMs: number;
  readonly #probeTimeoutMs: number;
  readonly #ackTimeoutMs: number;
  /** The session token's expiry and issue time, epoch ms; a renewal replaces both. */
  #tokenExpiresAt: number | undefined;
  #tokenIssuedAt: number | undefined;
  /** The token expiry the current dial presented, to tell a renewal landed since. */
  #dialTokenExpiresAt: number | undefined;
  readonly #renewSession: (() => Promise<TokenRenewal>) | undefined;
  /** A renewal request is out; one at a time. */
  #renewing = false;
  /** The relay answered a renewal with 404/405: it predates renewal, so none is asked for again. */
  #renewalUnsupported = false;
  readonly #now: () => number;
  readonly #checkSession: (() => Promise<SessionCheck>) | undefined;
  readonly #onRelayState: ((state: RelayState) => void) | undefined;
  readonly #onSignedOut: ((reason: SignOutReason) => void) | undefined;
  readonly #onChannelReady: ((machineId: string) => void) | undefined;
  readonly #onHeldChange: (() => void) | undefined;
  readonly #buildId: string | undefined;
  readonly #onWebBuild: ((build: string) => void) | undefined;
  /** The web build last handed to `onWebBuild`, so a reconnect naming it again does nothing. */
  #handedBuild: string | undefined;
  /** What `onHeldChange` last heard, so each change is reported once. */
  #reportedHeld = false;
  /** The state `onRelayState` last heard, so each change is reported once. */
  #reportedRelay: RelayState = "offline";
  #socket: ClientSocket | undefined;
  #connected = false;
  #generation = 0;
  #attempt = 0;
  /** Dials in a row that closed without ever opening. */
  #failedDials = 0;
  /**
   * The run of failed dials a session check belongs to. A new run starts when
   * a socket opens, and on `wake()` and `stop()`.
   */
  #streak = 0;
  /** The run whose session check is out, so it asks one at a time. */
  #checkOut: number | undefined;
  #stopped = false;
  #cancelReconnect: (() => void) | undefined;
  #cancelKeepalive: (() => void) | undefined;
  /** The pong deadline a keepalive ping armed; any inbound line disarms it. */
  #cancelPong: (() => void) | undefined;
  /** Drops a dial that has not opened in time; see `dialTimeoutMs`. */
  #cancelDial: (() => void) | undefined;
  /** The pong deadline `probe()` armed; only a pong disarms it. */
  #cancelProbe: (() => void) | undefined;
  /** When the current dial began, by `now`; see `probe()`. */
  #dialStartedAt = 0;
  /** When the current socket last gave a line (or opened), by `now`; see `#silent`. */
  #lastLineAt = 0;
  /** Control frames per machine, oldest first, from `sendControl` until
   *  sent (to an agent that acks, until acked) or dropped. */
  readonly #controls = new Map<string, HeldControl[]>();
  /** Machines whose agent said in its last `replayStart` that it acks
   *  control frames (`controlAck`). */
  readonly #acking = new Set<string>();
  /** Machines a hold said hello to on this socket that have not acked since. */
  readonly #asked = new Set<string>();
  /** The timer for the next kept frame to go stale; armed only while one is kept. */
  #cancelExpiry: (() => void) | undefined;
  /** The timer for the next sent frame's ack to be overdue; armed only while
   *  one waits for its ack. */
  #cancelAckWait: (() => void) | undefined;

  constructor(
    factory: () => ClientSocket,
    machines: PairedMachine[],
    store: AppStore,
    opts: PhoneClientOptions = {},
  ) {
    this.#factory = factory;
    this.#machines = machines;
    this.#paired = new Set(machines.map((machine) => machine.machineId));
    this.#store = store;
    this.#backoff = opts.backoff ?? PHONE_BACKOFF;
    this.#random = opts.random ?? Math.random;
    this.#scheduler = opts.scheduler ?? defaultScheduler;
    this.#keepaliveMs = opts.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.#pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.#dialTimeoutMs = opts.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS;
    this.#probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.#tokenExpiresAt = opts.tokenExpiresAt;
    this.#tokenIssuedAt = opts.tokenIssuedAt;
    this.#renewSession = opts.renewSession;
    this.#now = opts.now ?? Date.now;
    this.#checkSession = opts.checkSession;
    this.#outbound = new BoundedQueue(opts.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.#onRelayState = opts.onRelayState;
    this.#onSignedOut = opts.onSignedOut;
    this.#onChannelReady = opts.onChannelReady;
    this.#onHeldChange = opts.onHeldChange;
    this.#buildId = opts.buildId;
    this.#onWebBuild = opts.onWebBuild;
  }

  start(): void {
    this.#stopped = false;
    // Build each machine's sealed channel ONCE: its keys, epoch and the agent
    // it verified persist across reconnects, so a new socket only re-attaches
    // and says hello again.
    for (const machine of this.#machines) {
      const route = deviceRoute(machine.machineId, machine.device);
      const sink = new RouteSink((raw) => this.#sendRaw(raw));
      const channel = new SealedChannel(machine.keys, sink, route, {
        role: "initiator",
        // The agent could not open this device's line: it no longer trusts
        // this device (it was removed, or the machine's identity changed), so
        // this device has to pair with it again. (The channel answers an
        // `unknown-peer` refusal itself, with a new hello.)
        onRefused: (code) => {
          if (code === "auth-failed")
            this.#store.markUnpaired(machine.machineId);
        },
      });
      // An ack for a control frame settles it here; the rest is the store's.
      // Each replay says whether the agent acks control frames at all.
      channel.onFrame((f) => {
        if (f.t === "controlAck") {
          this.#acked(machine.machineId, f.clientId);
          return;
        }
        if (f.t === "replayStart")
          this.#noteAcks(machine.machineId, f.controlAcks === true);
        this.#store.applyFrame(machine.machineId, f);
      });
      // Each ack proves the agent live and bound to this channel, under this
      // phone's keys: pull its full state (the snapshot, transcripts, pending
      // interactions) then. Only once per agent epoch per socket: a second ack
      // from the same epoch (the agent answered two hellos) would pull a
      // second full replay. The sync is named, so the store knows the replay
      // that answers it.
      channel.onReady((peerEpoch) => {
        this.#store.markPaired(machine.machineId);
        // The ack proved this socket and the agent's epoch live: what was held
        // for the machine goes now, sealed to that epoch, ahead of any sync,
        // so the replay answering that sync knows every prompt held for it.
        this.#flushHeld(machine.machineId, channel, peerEpoch);
        if (this.#synced.get(machine.machineId) === peerEpoch) return;
        this.#synced.set(machine.machineId, peerEpoch);
        const id = randomId();
        this.#store.noteSync(machine.machineId, id);
        channel.sendFrame({ t: "sync", id });
        // A choice made while this machine was out of reach goes now.
        const chosen = this.#pendingAway.get(machine.machineId);
        if (chosen !== undefined) {
          this.#pendingAway.delete(machine.machineId);
          channel.sendFrame({ t: "notifyPolicy", awaySec: chosen });
        }
        this.#onChannelReady?.(machine.machineId);
      });
      this.#sinks.set(route, sink);
      this.#channels.set(machine.machineId, channel);
    }
    this.#connect();
  }

  /**
   * The sealed channel for a machine, for frames that need no live link
   * (reads, uploads); control frames go through `sendControl`.
   */
  channelFor(machineId: string): SealedChannel | undefined {
    return this.#channels.get(machineId);
  }

  /**
   * Send a control frame (a prompt, an interrupt, …) to a machine, only over a
   * link known live. A half-open socket (a frozen tab's, which the relay
   * idle-closed unseen) takes bytes and loses them without an error. So a
   * frame goes at once only while an ack on this socket has verified the
   * machine's agent, a line came within the keepalive interval plus the pong
   * deadline, no resume probe doubts the socket, and nothing is held for that
   * machine. Else it is held, in order, while the link is checked (`probe()`:
   * a redial, or a ping answered in time) and the agent is asked for an ack.
   * The next ack sends the hold, sealed to the agent epoch it verified (a
   * restarted agent's new one), ahead of the sync it may pull.
   *
   * An agent whose replay says `controlAcks` gets each frame with a
   * `clientId` (a prompt's or a subagent message's own) and answers it with
   * a `controlAck`. Until then the frame is kept: one whose ack is overdue
   * (`ackTimeoutMs`) is held again while the link is checked, and the next
   * ack on a live link sends it again. The agent acts on one id once. An
   * older agent acts on every copy it gets, so to it each frame goes once. A
   * frame kept past its time (`INTERRUPT_HOLD_MS` for an interrupt, else
   * `CONTROL_HOLD_MS`, from when it was taken) is dropped, never sent again,
   * and the echo of a dropped prompt or subagent message shows as not
   * delivered.
   *
   * Undefined when the frame cannot be taken: the machine has no channel here
   * (not paired, or the client stopped), or it keeps too many already. Else a
   * promise: true once the agent acked the frame (an older agent: once it is
   * sent over a live link), false if it was dropped.
   */
  sendControl(
    machineId: string,
    frame: ControlFrame,
  ): Promise<boolean> | undefined {
    const channel = this.#channels.get(machineId);
    if (channel === undefined) return undefined;
    const kept = this.#controls.get(machineId) ?? [];
    if (kept.length >= MAX_HELD_CONTROLS) return undefined;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const holdMs =
      frame.t === "interrupt" ? INTERRUPT_HOLD_MS : CONTROL_HOLD_MS;
    const entry: HeldControl = {
      frame,
      clientId: frame.clientId ?? randomId(),
      expiresAt: this.#now() + holdMs,
      settle: resolve,
      sentAt: undefined,
      sentTo: undefined,
    };
    const epoch = this.#synced.get(machineId);
    if (
      !this.#holds(machineId) &&
      this.#linkLive(machineId) &&
      epoch !== undefined
    ) {
      if (this.#transmit(machineId, channel, entry, epoch)) {
        this.#controls.set(machineId, [...kept, entry]);
        this.#armExpiry();
        // Only now does the ack wait see the frame it waits for.
        this.#armAckWait();
      }
      return promise;
    }
    this.#controls.set(machineId, [...kept, entry]);
    this.#armExpiry();
    this.#heldChanged();
    this.#checkLink(machineId, channel);
    // A redial finding the token run out ends the sign-in: nothing was taken.
    return this.#stopped ? undefined : promise;
  }

  /**
   * A control frame waits for the link to its machine: held for a link not
   * known live, or sent and its ack overdue. The connection dot says the
   * link is being checked meanwhile.
   */
  get holdsControls(): boolean {
    for (const machineId of this.#controls.keys())
      if (this.#holds(machineId)) return true;
    return false;
  }

  /**
   * A control frame is not settled yet: held, or sent to an agent that acks
   * and waiting for its ack. It lives in this page only, so a reload would
   * lose it.
   */
  get controlsInFlight(): boolean {
    return this.#controls.size > 0;
  }

  /**
   * A machine's channel is ready on this socket: its agent acked it, so a
   * frame sent now is sealed to that agent rather than held until the next ack.
   */
  channelReady(machineId: string): boolean {
    return this.#connected && this.#synced.has(machineId);
  }

  /**
   * Tell a machine the away time the user chose for it (`notifyPolicy`): now
   * when its channel is ready on this socket, else on its next ready. The
   * machine owns the value and announces it (`awayPolicy`), so this is the
   * only time the app sends one.
   */
  sendNotifyPolicy(machineId: string, awaySec: number): void {
    const channel = this.#channels.get(machineId);
    if (channel && this.channelReady(machineId)) {
      this.#pendingAway.delete(machineId);
      channel.sendFrame({ t: "notifyPolicy", awaySec });
    } else this.#pendingAway.set(machineId, awaySec);
  }

  /** The link to the relay now; see {@link RelayState}. */
  get relayState(): RelayState {
    if (this.#connected) return "connected";
    return this.#socket === undefined ? "offline" : "connecting";
  }

  stop(): void {
    this.#stopped = true;
    this.#leaveSocket();
    this.#outbound.clear();
    for (const ch of this.#channels.values()) ch.close();
    this.#channels.clear();
    this.#sinks.clear();
    // Nothing kept can be sent, or acked, any more.
    const kept = [...this.#controls.values()].flat();
    this.#controls.clear();
    this.#acking.clear();
    this.#asked.clear();
    this.#armExpiry();
    this.#armAckWait();
    this.#relayChanged();
    for (const entry of kept) this.#drop(entry);
    this.#heldChanged();
  }

  /**
   * Force a fresh reconnect + resync, at once and with the backoff reset: a
   * person or the network asked for it (Retry, the network returning, a
   * bfcache restore, a socket found dead). It drops the current socket and
   * dials a new one, which re-attaches and says hello on every machine; each
   * agent's ack pulls a sync, so the agent backfills the current snapshot and
   * transcript. A no-op after `stop()`.
   */
  wake(): void {
    if (this.#stopped) return;
    this.#attempt = 0;
    this.#leaveSocket();
    this.#connect();
  }

  /**
   * Check the link on resume without dropping a healthy one. A backgrounded
   * PWA freezes its keepalive, so the relay may have idle-closed the socket
   * while the frozen tab never saw it (half-open). A link that is down and
   * waiting out its backoff redials at once, and so does a dial pending since
   * before the page was hidden (older than `probeTimeoutMs`); a newer dial
   * (the network just came back) is left to open. An open one is pinged and
   * kept if the relay's pong comes back within `probeTimeoutMs`; else it is
   * redialled as `wake()` does. Only a pong counts: lines the browser queued
   * while the tab was frozen prove nothing about the socket now. Until the
   * pong, every machine's list shows as syncing (`AppStore.doubtLists`). A
   * control frame held on a silent socket, or a link that is down, runs it too.
   * It also renews a sign-in that is due (`renewSession`).
   */
  probe(): void {
    if (this.#stopped) return;
    this.#renewIfDue();
    const socket = this.#socket;
    if (socket === undefined) {
      this.wake();
      return;
    }
    if (!this.#connected) {
      if (this.#now() - this.#dialStartedAt >= this.#probeTimeoutMs)
        this.wake();
      return;
    }
    if (this.#cancelProbe !== undefined) return;
    this.#store.doubtLists();
    socket.send(JSON.stringify({ type: "ping" }));
    const gen = this.#generation;
    this.#cancelProbe = this.#scheduler.setTimer(() => {
      this.#cancelProbe = undefined;
      if (gen === this.#generation) this.wake();
    }, this.#probeTimeoutMs);
  }

  /**
   * Let go of the current socket: cancel every timer it runs (reconnect, dial,
   * keepalive, pong and probe deadlines), orphan its callbacks (generation check) so its
   * own close can't schedule a competing reconnect nor a late line land, then
   * close it. The run of failed dials ends with it, so a session check still
   * out is ignored when it answers. An open socket takes the lists' currency
   * with it: each machine syncs until the next socket resends its list.
   */
  #leaveSocket(): void {
    const wasOpen = this.#connected;
    this.#cancelReconnect?.();
    this.#cancelReconnect = undefined;
    this.#disarmDial();
    this.#stopKeepalive();
    this.#connected = false;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#generation += 1;
    this.#endStreak();
    socket?.close();
    if (wasOpen) this.#store.awaitSnapshots();
    this.#unsend();
  }

  #connect(): void {
    if (this.#stopped) return;
    // A token past its expiry can only be refused, and a refused upgrade shows
    // the browser nothing but 1006: sign in again rather than dial.
    if (this.#tokenExpired()) {
      this.#signOut("expired");
      return;
    }
    this.#renewIfDue();
    this.#dialTokenExpiresAt = this.#tokenExpiresAt;
    const socket = this.#factory();
    this.#socket = socket;
    this.#dialStartedAt = this.#now();
    this.#generation += 1;
    const gen = this.#generation;
    socket.onOpen(() => this.#onOpen(gen));
    socket.onClose((code, reason) => this.#onClose(gen, code, reason));
    if (this.#dialTimeoutMs > 0)
      this.#cancelDial = this.#scheduler.setTimer(() => {
        this.#cancelDial = undefined;
        if (gen === this.#generation) this.#dialTimedOut();
      }, this.#dialTimeoutMs);
    socket.onMessage((raw) => {
      if (gen !== this.#generation) return;
      // Any line proves the socket alive, not just the pong.
      this.#lastLineAt = this.#now();
      this.#disarmPong();
      this.#onMessage(raw);
    });
    this.#relayChanged();
  }

  #sendRaw(raw: string): void {
    // Send when the current socket is open; otherwise buffer (drop-oldest) until
    // the next open flushes the queue in FIFO order.
    if (this.#connected && this.#socket) this.#socket.send(raw);
    else this.#outbound.push(raw);
  }

  /**
   * A frame sent to `machineId` now would reach its agent: an ack on this
   * socket verified the agent, no resume probe doubts the socket, and it is
   * not silent.
   */
  #linkLive(machineId: string): boolean {
    return (
      this.channelReady(machineId) &&
      this.#cancelProbe === undefined &&
      !this.#silent()
    );
  }

  /**
   * No line for longer than a keepalive interval plus the pong deadline, when
   * a keepalive's pong would have come: the tab was frozen, or the socket is
   * half-open. With no keepalive, silence proves nothing.
   */
  #silent(): boolean {
    return (
      this.#keepaliveMs > 0 &&
      this.#now() - this.#lastLineAt > this.#keepaliveMs + this.#pongTimeoutMs
    );
  }

  /**
   * Get the link proven for a frame just held for `machineId`: one that is
   * down, or a socket gone silent, is checked as on resume (`probe()`), and
   * an open socket asks the agent for the ack that sends the hold, once until
   * it comes. A socket that opens says hello on every channel itself.
   */
  #checkLink(machineId: string, channel: SealedChannel): void {
    if (!this.#connected || this.#silent()) this.probe();
    if (!this.#connected || this.#asked.has(machineId)) return;
    this.#asked.add(machineId);
    channel.hello();
  }

  /** A frame waits for `machineId`'s link: one kept and not sent on it. */
  #holds(machineId: string): boolean {
    return (
      this.#controls
        .get(machineId)
        ?.some((entry) => entry.sentAt === undefined) === true
    );
  }

  /**
   * Seal `entry` to the agent epoch `epoch` the last ack verified. An agent
   * that acks gets it with its id, and it stays kept until its ack: true; the
   * caller keeps it, then arms the ack wait. An older agent acts on every copy
   * it gets, so the frame goes as it was given, once, and counts as sent:
   * false.
   */
  #transmit(
    machineId: string,
    channel: SealedChannel,
    entry: HeldControl,
    epoch: string,
  ): boolean {
    if (!this.#acking.has(machineId)) {
      channel.sendFrame(entry.frame);
      entry.settle(true);
      return false;
    }
    channel.sendFrame({ ...entry.frame, clientId: entry.clientId });
    entry.sentAt = this.#now();
    entry.sentTo = epoch;
    return true;
  }

  /**
   * An ack on this socket verified `machineId`'s agent at `epoch`: send what
   * is held for it, in order. A frame sent to that epoch on this socket waits
   * on for its ack; one sent to an older epoch goes again. A frame past its
   * time is dropped instead: a frozen tab runs no timer, so the ack can come
   * after the deadline.
   */
  #flushHeld(machineId: string, channel: SealedChannel, epoch: string): void {
    this.#asked.delete(machineId);
    const controls = this.#controls.get(machineId);
    if (controls === undefined) return;
    const now = this.#now();
    const kept: HeldControl[] = [];
    const stale: HeldControl[] = [];
    for (const entry of controls) {
      if (now >= entry.expiresAt) stale.push(entry);
      else if (
        (entry.sentAt !== undefined && entry.sentTo === epoch) ||
        this.#transmit(machineId, channel, entry, epoch)
      )
        kept.push(entry);
    }
    this.#keep(machineId, kept);
    this.#armExpiry();
    this.#armAckWait();
    for (const entry of stale) this.#drop(entry);
    this.#heldChanged();
  }

  /** `controls` are what `machineId` keeps now; none when it is empty. */
  #keep(machineId: string, controls: HeldControl[]): void {
    if (controls.length === 0) this.#controls.delete(machineId);
    else this.#controls.set(machineId, controls);
  }

  /** Keep one timer for the next kept frame to go stale; none while none is kept. */
  #armExpiry(): void {
    this.#cancelExpiry?.();
    this.#cancelExpiry = undefined;
    let next = Number.POSITIVE_INFINITY;
    for (const controls of this.#controls.values())
      for (const entry of controls) next = Math.min(next, entry.expiresAt);
    if (next === Number.POSITIVE_INFINITY) return;
    const delay = Math.max(0, next - this.#now());
    this.#cancelExpiry = this.#scheduler.setTimer(() => {
      this.#cancelExpiry = undefined;
      this.#expireHeld();
    }, delay);
  }

  /** Drop every kept frame past its time; the rest keep their order. */
  #expireHeld(): void {
    const now = this.#now();
    const stale: HeldControl[] = [];
    for (const [machineId, controls] of this.#controls) {
      const kept: HeldControl[] = [];
      for (const entry of controls) {
        if (now < entry.expiresAt) kept.push(entry);
        else stale.push(entry);
      }
      this.#keep(machineId, kept);
    }
    this.#armExpiry();
    this.#armAckWait();
    for (const entry of stale) this.#drop(entry);
    this.#heldChanged();
  }

  /** A kept frame will never be sent again: settle it so, and fail the echo
   *  of a prompt or a subagent message. */
  #drop(entry: HeldControl): void {
    entry.settle(false);
    const { frame } = entry;
    if (
      (frame.t === "prompt" || frame.t === "agentChat") &&
      frame.clientId !== undefined
    )
      this.#store.failPrompt(frame.clientId);
  }

  /**
   * `machineId`'s agent took the frame sent as `clientId`: it is settled as
   * sent. An ack for an id this page does not keep (another phone's, or one
   * already settled) changes nothing.
   */
  #acked(machineId: string, clientId: string): void {
    const controls = this.#controls.get(machineId);
    const entry = controls?.find((each) => each.clientId === clientId);
    if (controls === undefined || entry === undefined) return;
    this.#keep(
      machineId,
      controls.filter((each) => each !== entry),
    );
    this.#armExpiry();
    this.#armAckWait();
    entry.settle(true);
    this.#heldChanged();
  }

  /**
   * `machineId`'s replay says whether its agent acks control frames. One that
   * does not acts on every copy it gets: what went out to it counts as sent.
   */
  #noteAcks(machineId: string, acks: boolean): void {
    if (acks) {
      this.#acking.add(machineId);
      return;
    }
    this.#acking.delete(machineId);
    const controls = this.#controls.get(machineId);
    if (controls === undefined) return;
    const sent = controls.filter((entry) => entry.sentAt !== undefined);
    if (sent.length === 0) return;
    this.#keep(
      machineId,
      controls.filter((entry) => entry.sentAt === undefined),
    );
    this.#armExpiry();
    this.#armAckWait();
    for (const entry of sent) entry.settle(true);
  }

  /** Keep one timer for the next sent frame's ack to be overdue; none while
   *  no frame waits for one. */
  #armAckWait(): void {
    this.#cancelAckWait?.();
    this.#cancelAckWait = undefined;
    let next = Number.POSITIVE_INFINITY;
    for (const controls of this.#controls.values())
      for (const entry of controls)
        if (entry.sentAt !== undefined)
          next = Math.min(next, entry.sentAt + this.#ackTimeoutMs);
    if (next === Number.POSITIVE_INFINITY) return;
    const delay = Math.max(0, next - this.#now());
    this.#cancelAckWait = this.#scheduler.setTimer(() => {
      this.#cancelAckWait = undefined;
      this.#ackOverdue();
    }, delay);
  }

  /**
   * A sent frame's ack is overdue: the socket may be half-open, or the agent
   * gone. The frame is held again, the link checked as on resume (`probe()`),
   * and the agent asked for the ack that sends it again.
   */
  #ackOverdue(): void {
    const now = this.#now();
    const doubted: string[] = [];
    for (const [machineId, controls] of this.#controls) {
      let overdue = false;
      for (const entry of controls) {
        if (entry.sentAt === undefined) continue;
        if (now - entry.sentAt < this.#ackTimeoutMs) continue;
        entry.sentAt = undefined;
        entry.sentTo = undefined;
        overdue = true;
      }
      if (overdue) doubted.push(machineId);
    }
    this.#armAckWait();
    if (doubted.length === 0) return;
    this.#heldChanged();
    this.probe();
    for (const machineId of doubted) {
      const channel = this.#channels.get(machineId);
      if (channel !== undefined) this.#checkLink(machineId, channel);
    }
  }

  /** The socket is gone, and what went out on it with it: every frame still
   *  waiting for its ack is held again, for the next ack to send. */
  #unsend(): void {
    let changed = false;
    for (const controls of this.#controls.values())
      for (const entry of controls) {
        if (entry.sentAt === undefined) continue;
        entry.sentAt = undefined;
        entry.sentTo = undefined;
        changed = true;
      }
    if (!changed) return;
    this.#armAckWait();
    this.#heldChanged();
  }

  /** Tell the store which prompts and subagent messages wait for the link
   *  (their echoes say so), and `onHeldChange` when `holdsControls` moved. */
  #heldChanged(): void {
    const prompts: string[] = [];
    for (const controls of this.#controls.values())
      for (const entry of controls)
        if (
          entry.sentAt === undefined &&
          (entry.frame.t === "prompt" || entry.frame.t === "agentChat")
        )
          prompts.push(entry.clientId);
    this.#store.holdPrompts(prompts);
    const held = this.holdsControls;
    if (held === this.#reportedHeld) return;
    this.#reportedHeld = held;
    this.#onHeldChange?.();
  }

  #onOpen(gen: number): void {
    if (this.#stopped || gen !== this.#generation) return;
    this.#connected = true;
    // An open proves the socket live, as a line does.
    this.#lastLineAt = this.#now();
    this.#disarmDial();
    // The relay took the token: a later run of failed dials counts from zero.
    this.#endStreak();
    // The backoff resets only once the link has stayed up a keepalive interval
    // (first keepalive tick): a relay that closes each new socket at once (1013
    // backpressure while a burst replays) then meets a growing delay, not a
    // tight reconnect loop. Without a keepalive, an open is proof enough.
    if (this.#keepaliveMs <= 0) this.#attempt = 0;
    // Image and tool-output transfers in flight on the old socket are lost with it.
    this.#store.restartTransfers();
    this.#relayChanged();
    const socket = this.#socket;
    if (!socket) return;
    // (Re)attach every machine first: the aggregator drops envelopes for a route
    // this socket has not attached, so a frame buffered while disconnected must
    // follow its attach. Then flush the buffer in order, then say hello on every
    // channel: the agent's ack triggers the sync that restores full state. A
    // buffered frame was sealed to the agent epoch its channel had verified; if
    // that agent restarted meanwhile, the new one drops it (an accepted loss),
    // and its first broadcast makes the channel handshake again. Control frames
    // never wait here: they are held unsealed until an ack (see `sendControl`).
    for (const machine of this.#machines)
      socket.send(
        JSON.stringify({
          type: "attach",
          machineId: machine.machineId,
          device: machine.device,
        }),
      );
    for (const raw of this.#outbound.drain()) socket.send(raw);
    // A new socket may have missed broadcasts: the next ack syncs again.
    this.#synced.clear();
    this.#asked.clear();
    for (const machine of this.#machines)
      this.#channels.get(machine.machineId)?.hello();
    this.#startKeepalive();
    // With nothing to attach the relay sends no machine list, yet the live
    // answer is known: this phone has no machines.
    if (this.#machines.length === 0) this.#store.setMachineList([]);
  }

  #onClose(gen: number, code: number, reason?: string): void {
    if (gen !== this.#generation) return;
    const opened = this.#connected;
    this.#connected = false;
    this.#socket = undefined;
    this.#disarmDial();
    // A relay that says the token expired, though a renewal landed since this
    // socket dialled (the renewal raced the dial, which presented the old
    // token), refused only the old token: the renewed one is valid, so dial
    // again with it rather than sign out.
    const renewedSince =
      reason === EXPIRED_CLOSE_REASON &&
      this.#tokenExpiresAt !== undefined &&
      this.#tokenExpiresAt !== this.#dialTokenExpiresAt &&
      !this.#tokenExpired();
    if (code === SIGNED_OUT_CLOSE && !renewedSince) {
      // The relay refuses this token from now on, so dialling again could only
      // fail: stop for good and let the app return to the sign-in screen. A
      // relay that says the token expired is believed; one that only says
      // "signed out" (or nothing) ended the sign-in some other way.
      this.#signOut(reason === EXPIRED_CLOSE_REASON ? "expired" : "revoked");
      return;
    }
    this.#relayChanged();
    this.#stopKeepalive();
    this.#scheduleReconnect();
    // Frames sent meanwhile are lost with the socket: the next one resyncs,
    // and its ack sends again what waited for an ack on this one.
    if (opened) {
      this.#store.awaitSnapshots();
      this.#unsend();
    } else this.#onDialFailed();
  }

  /**
   * A dial that never opened in time: drop it (its late close is orphaned)
   * and retry on the backoff, counting it as a failed dial.
   */
  #dialTimedOut(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#generation += 1;
    socket?.close();
    this.#relayChanged();
    this.#scheduleReconnect();
    this.#onDialFailed();
  }

  #disarmDial(): void {
    this.#cancelDial?.();
    this.#cancelDial = undefined;
  }

  /** This sign-in is over: stop for good, then tell the app why. */
  #signOut(reason: SignOutReason): void {
    this.stop();
    this.#onSignedOut?.(reason);
  }

  /** Whether the session token has run out by this client's clock. */
  #tokenExpired(): boolean {
    return (
      this.#tokenExpiresAt !== undefined && this.#now() >= this.#tokenExpiresAt
    );
  }

  /**
   * Renew the sign-in once less than half its token's lifetime remains. Asked
   * on every keepalive tick, dial and resume, so a sign-in in use never nears
   * its end. One request is out at a time, and a relay that predates renewal is
   * not asked again. A try that fails (the network or the relay down) is made
   * again at the next check; the token lasts until then.
   */
  #renewIfDue(): void {
    const renew = this.#renewSession;
    const issuedAt = this.#tokenIssuedAt;
    const expiresAt = this.#tokenExpiresAt;
    if (
      renew === undefined ||
      issuedAt === undefined ||
      expiresAt === undefined
    )
      return;
    if (this.#renewing || this.#renewalUnsupported) return;
    if (!renewalDue(issuedAt, expiresAt, this.#now())) return;
    this.#renewing = true;
    void renew().then(
      (outcome) => {
        this.#renewing = false;
        this.#renewed(outcome);
      },
      () => {
        this.#renewing = false; // no answer: tried again at the next check
      },
    );
  }

  #renewed(outcome: TokenRenewal): void {
    // Stopped meanwhile (signed out, or rebuilt): this client's token is moot.
    if (this.#stopped) return;
    switch (outcome.status) {
      case "renewed":
        this.#tokenIssuedAt = outcome.issuedAt;
        this.#tokenExpiresAt = outcome.expiresAt;
        return;
      case "invalid":
        this.#signOut("expired");
        return;
      case "unsupported":
        this.#renewalUnsupported = true;
        return;
      case "unknown":
        return;
    }
  }

  /** Start a new run of failed dials; a session check the old run asked is stale. */
  #endStreak(): void {
    this.#failedDials = 0;
    this.#streak += 1;
  }

  /**
   * A dial closed without ever opening. The relay refusing the upgrade — what
   * a token it no longer accepts gets — looks to the browser like a dead link
   * (1006), so after two such dials in a row the relay is asked about the
   * token, and again at each failed dial after that whose backoff wait is at
   * its cap: one answer of "unknown" (the relay was down then) does not leave
   * a revoked sign-in retrying for good. One check is out per run at a time.
   * "invalid" ends the sign-in; any other answer, or none, leaves the backoff
   * retrying.
   */
  #onDialFailed(): void {
    this.#failedDials += 1;
    const checkSession = this.#checkSession;
    if (checkSession === undefined || this.#checkOut === this.#streak) return;
    // `#scheduleReconnect` set this dial's retry wait, then counted it.
    const atCap =
      backoffCeil(this.#backoff, this.#attempt - 1) >= this.#backoff.maxMs;
    const due =
      this.#failedDials === FAILED_DIALS_BEFORE_CHECK ||
      (this.#failedDials > FAILED_DIALS_BEFORE_CHECK && atCap);
    if (!due) return;
    const streak = this.#streak;
    this.#checkOut = streak;
    const answered = (): void => {
      if (this.#checkOut === streak) this.#checkOut = undefined;
    };
    void checkSession().then(
      (status) => {
        answered();
        // Stale once a socket opened, or the client woke or stopped, since.
        if (status === "invalid" && streak === this.#streak)
          this.#signOut("expired");
      },
      answered, // no answer: keep retrying
    );
  }

  /** Tell `onRelayState` when `relayState` moved; call after `#connected` or `#socket` does. */
  #relayChanged(): void {
    const state = this.relayState;
    if (state === this.#reportedRelay) return;
    this.#reportedRelay = state;
    this.#onRelayState?.(state);
  }

  #onMessage(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return; // not a JSON line — drop
    }
    // Clear control carries a discriminant `type`; sealed envelopes carry `route`.
    if (typeof json === "object" && json !== null && "type" in json) {
      this.#onControl(json);
      return;
    }
    const env = RoutedEnvelope.safeParse(json);
    if (!env.success) return;
    this.#sinks.get(env.data.route)?.deliver(raw);
  }

  #onControl(json: unknown): void {
    const parsed = ServerControl.safeParse(json);
    if (!parsed.success) return;
    const msg = parsed.data;
    // The aggregator lists every live agent; show only the machines paired
    // here, so one forgotten on this device stays out of the tree.
    if (msg.type === "machines") {
      this.#store.setMachineList(
        msg.machineIds.filter((machineId) => this.#paired.has(machineId)),
      );
      // The relay drops lines to a route with no agent, so the hello a hold
      // asked with may be lost: ask a listed machine holding frames again.
      for (const machineId of msg.machineIds) {
        const channel = this.#channels.get(machineId);
        if (channel === undefined || !this.#holds(machineId)) continue;
        this.#asked.add(machineId);
        channel.hello();
      }
    }
    // A pong answers a resume probe: the link stayed up, so the lists are
    // current. It also disarmed the keepalive deadline, as any line does.
    // "error" is surfaced by the shell.
    if (msg.type === "pong" && this.#cancelProbe !== undefined) {
      this.#disarmProbe();
      this.#store.confirmLists();
    }
    // The relay serves a web build other than this page's: hand it on once,
    // for the app to have its service worker fetch it.
    if (
      msg.type === "webBuild" &&
      msg.build !== this.#buildId &&
      msg.build !== this.#handedBuild
    ) {
      this.#handedBuild = msg.build;
      this.#onWebBuild?.(msg.build);
    }
  }

  #startKeepalive(): void {
    if (this.#keepaliveMs <= 0) return;
    this.#stopKeepalive();
    this.#cancelKeepalive = this.#scheduler.setInterval(
      () => this.#keepalive(),
      this.#keepaliveMs,
    );
  }

  /**
   * One keepalive tick: end the sign-in if the token ran out meanwhile, else
   * renew it if due, then ping and await an answer. A link that stayed up a
   * whole interval also resets the reconnect backoff.
   */
  #keepalive(): void {
    if (this.#tokenExpired()) {
      this.#signOut("expired");
      return;
    }
    this.#renewIfDue();
    this.#attempt = 0;
    const socket = this.#socket;
    if (!this.#connected || socket === undefined) return;
    socket.send(JSON.stringify({ type: "ping" }));
    this.#armPong();
  }

  /**
   * Expect a line within the pong deadline. It runs from the oldest unanswered
   * ping, so a later ping does not push it back. If it passes, the socket is
   * half-open (the relay, or the path to it, went away without a close): it is
   * dropped and redialled at once, as `wake()` does, and a redial that fails
   * backs off as usual.
   */
  #armPong(): void {
    if (this.#pongTimeoutMs <= 0 || this.#cancelPong !== undefined) return;
    const gen = this.#generation;
    this.#cancelPong = this.#scheduler.setTimer(() => {
      this.#cancelPong = undefined;
      if (gen === this.#generation) this.wake();
    }, this.#pongTimeoutMs);
  }

  #disarmPong(): void {
    this.#cancelPong?.();
    this.#cancelPong = undefined;
  }

  #disarmProbe(): void {
    this.#cancelProbe?.();
    this.#cancelProbe = undefined;
  }

  #stopKeepalive(): void {
    this.#cancelKeepalive?.();
    this.#cancelKeepalive = undefined;
    this.#disarmPong();
    this.#disarmProbe();
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return;
    const delay = backoffDelay(this.#backoff, this.#attempt, this.#random);
    this.#attempt += 1;
    this.#cancelReconnect = this.#scheduler.setTimer(() => {
      this.#cancelReconnect = undefined;
      this.#connect();
    }, delay);
  }
}
