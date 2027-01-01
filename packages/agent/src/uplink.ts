import {
  type ByteSink,
  SealedChannel,
  type SessionKeys,
} from "@omp-remote/crypto";
import {
  type AttentionMsg,
  type BackoffConfig,
  BoundedQueue,
  type ClientMessage,
  DEFAULT_BACKOFF,
  DeviceTag,
  type DownlinkCommand,
  type Scheduler,
  type SealedFrame,
  type SealedNotice,
  SealedWireEnvelope,
  backoffCeil,
  backoffDelay,
  defaultScheduler,
  deviceRoute,
  isDownlinkFrame,
  parseRoute,
} from "@omp-remote/protocol";
import { z } from "zod";
import { sameDevice } from "./devices";
import {
  type AgentDiagnosticSink,
  type ClientFrameRejectCode,
  noAgentDiagnostic,
} from "./diagnostics";
import { type NoticePush, type NoticeTarget, Notifier } from "./notifier";
import { NotifyPolicy, type NotifyPolicySource } from "./notify-policy";
import type { NotifierStateStore } from "./notify-state";

/**
 * The slice of `AgentService` the uplink drives. Kept structural so the uplink
 * can be tested against a fake feed and so it never reaches into service internals.
 */
export interface SessionFeed {
  /** Register an outbound sink for every frame the feed emits; returns an unsubscribe. */
  subscribe(sink: (msg: ClientMessage) => void): () => void;
  /** Full backfill for a (re)connecting client, bracketed by `replayStart`
   *  and `replayEnd`: session list + retained state. `syncId` names the
   *  phone's `sync` it answers, echoed on `replayEnd`. */
  replay(syncId?: string): ClientMessage[];
  /** Run `run` once the session list is confirmed (at once, or once the
   *  session sources found at start have listed their sessions): a replay
   *  before it could tell a device the machine runs no sessions. */
  whenListed(run: () => void): void;
  /** Route any phone command (every downlink frame but `sync`) to its target. */
  deliverDownlink(frame: DownlinkCommand): void;
}

/** `WebSocket.OPEN`; named so the socket seam needn't reference the DOM global. */
export const WS_OPEN = 1;

/**
 * The transport the uplink dials, abstracted from the ambient `WebSocket` so the
 * reconnect / backpressure / keepalive machinery can be driven by a test double.
 * The default factory wraps a real `WebSocket`.
 */
export interface UplinkSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(): void;
  onOpen(cb: () => void): void;
  onClose(cb: () => void): void;
  onMessage(cb: (data: unknown) => void): void;
  onError(cb: () => void): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toU8(data: unknown): Uint8Array {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array();
}

/** The one clear field the uplink reads to pick a device's channel. */
const RoutedLine = z.object({ route: z.string() });

/**
 * Bun's `WebSocket` accepts an options object carrying upgrade `headers`, but
 * lib.dom's constructor type (loaded workspace-wide) only admits subprotocols.
 */
const BunWebSocket = WebSocket as unknown as new (
  url: string,
  options: Bun.WebSocketOptions,
) => WebSocket;

/**
 * The production socket seam: a real outbound `WebSocket` that presents
 * `token` as `Authorization: Bearer` on the upgrade, so the aggregator
 * authenticates the agent before accepting the socket.
 */
export function browserUplinkSocket(url: string, token: string): UplinkSocket {
  const ws = new BunWebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    get readyState() {
      return ws.readyState;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send: (data) => ws.send(data),
    close: () => ws.close(),
    onOpen: (cb) => ws.addEventListener("open", () => cb(), { once: true }),
    onClose: (cb) => ws.addEventListener("close", () => cb(), { once: true }),
    onMessage: (cb) =>
      ws.addEventListener("message", (e) => cb((e as MessageEvent).data)),
    onError: (cb) => ws.addEventListener("error", () => cb(), { once: true }),
  };
}

/** Default outbound keepalive interval; under the aggregator's idle timeout (120s). */
export const DEFAULT_KEEPALIVE_MS = 30_000;
/**
 * Default wait for any line from the relay after a keepalive ping before the
 * link counts as dead, ms: the phone client's own deadline.
 */
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;
/**
 * The slowest uplink, in bytes a second, the pong deadline still counts as
 * alive. A ping queues behind whatever the socket has not yet sent, so its
 * deadline grows by that backlog's drain time at this rate: a slow link
 * carrying a replay is not a dead one, and closing it would restart the replay.
 */
const MIN_UPLINK_BYTES_PER_SEC = 16 * 1024;
/** Default depth of the queue that holds transient frames while the link is
 *  down (drop-oldest on overflow; drops are reported on the next open). */
export const DEFAULT_MAX_QUEUE = 256;
/** Default per-socket outbound byte cap before the backlog holds frames back. */
export const DEFAULT_MAX_BUFFERED = 1 << 20;
/**
 * Safety cap on the connected backlog: frames waiting for room in the socket
 * buffer. A full replay is at most ~1000 retained frames per session plus its
 * pending interactions and image announcements, so this holds the replays of
 * dozens of sessions with live traffic on top; a socket that drains never gets
 * near it. A backlog this deep means the socket stopped draining. Trimming it
 * would silently corrupt the phone's view, so the uplink closes the socket
 * instead and the reconnect sends a fresh full replay.
 */
export const MAX_CONNECTED_BACKLOG = 65_536;
/** How long a backlog the byte cap held back waits before the next flush. */
const FLUSH_RETRY_MS = 50;

/**
 * What becomes of an outbound frame produced while the link is down, by type.
 * `replayed`: the full `replay()` sent on the next open rebuilds it, so it is
 * not queued. `held`: an event no replay can rebuild, so it waits in the bounded
 * queue and follows that replay. Exhaustive: a new frame type does not compile
 * until it is classified here.
 */
const WHILE_DOWN: Record<ClientMessage["t"], "replayed" | "held"> = {
  // Only ever inside a replay, which each open and each `sync` send whole.
  replayStart: "replayed",
  replayEnd: "replayed",
  // The replay leads with a fresh session list.
  sessions: "replayed",
  // The latest reading follows the session list in every replay.
  usage: "replayed",
  // The latest project icons follow it in every replay.
  projectIcons: "replayed",
  // The machine's away time follows the latest reading in every replay.
  awayPolicy: "replayed",
  // Sent ahead of the wait it names in every replay.
  deskSeen: "replayed",
  // A replay lists them in its `replayEnd`.
  promptsQueued: "replayed",
  // Retained per session: the latest state, jobs, catalog, modes, commands,
  // agents and todos, and each message and tool call coalesced to its latest
  // frame.
  state: "replayed",
  jobs: "replayed",
  modelCatalog: "replayed",
  modes: "replayed",
  commands: "replayed",
  agents: "replayed",
  todos: "replayed",
  msg: "replayed",
  tool: "replayed",
  // Retained until it is answered or ended.
  interaction: "replayed",
  // The latest per session, retained until a frame settles it.
  attention: "replayed",
  // A retained image is re-announced `deferred`; the phone fetches its chunks.
  mediaInit: "replayed",
  mediaChunk: "replayed",
  // Events, not state: nothing is retained for them.
  controlError: "held",
  resourceProgress: "held",
  resourceReady: "held",
  resourceError: "held",
  // The replay omits a settled interaction but cannot retract one the phone shows.
  interactionEnd: "held",
  // An error drops the image from retention: the replay can omit it, not fail it.
  mediaError: "held",
  // A Collab `bye` leaves the session listed until its adapter stops.
  bye: "held",
  // An answer to one phone request: no replay rebuilds it, and dropping it
  // would leave the phone waiting, so it follows the reconnect's replay once.
  history: "held",
  // Answers to one phone's `toolOutputFetch`, the same: no replay resends them.
  toolOutput: "held",
  toolOutputError: "held",
  // The same for an `embedFetch`; a phone that gets none of it asks again.
  embedData: "held",
  embedError: "held",
  embedSet: "held",
  // Each replay that leaves rows out says so again.
  transcriptTrimmed: "replayed",
  transcriptWindow: "replayed",
  // Each replay carries a session's latest clear ahead of its rows.
  transcriptCleared: "replayed",
  // Each replay names a session's rows a move off their branch dropped.
  transcriptRewound: "replayed",
  // The answer to one phone's `transcriptFetch`, held like `toolOutput`.
  transcriptPage: "held",
  // The answer to one phone's `agentTranscriptFetch`, the same.
  agentTranscript: "held",
  // The answers to one phone's `rewindTo` and `treeFetch`, the same.
  rewound: "held",
  sessionTree: "held",
  // The answer to one phone's `spawn`, the same: the phone waits on it.
  spawnError: "held",
  // The answer to one phone's control frame: the phone keeps the frame until
  // it hears this, so it follows the reconnect's replay once.
  controlAck: "held",
  // The host consumes bridge hellos and never relays one; held if one ever is.
  hello: "held",
};

/** One device the uplink serves: a device the pairing store trusts (see
 *  `uplinkDevice` in `devices.ts`). */
export interface UplinkDevice {
  /** The pairing store's peer id: the device's public key. */
  id: string;
  /** `deviceTag(publicKey)`: names the device in its channel's route. */
  tag: string;
  /** Server-side session keys derived against the device. */
  keys: SessionKeys;
  /** Seals its push notices: `notifyKey(keys.tx)`, which the device derives
   *  from its `rx`. */
  notifyKey: Uint8Array;
}

/**
 * Default wait, in ms, before a device tag the pairing store does not trust
 * is told to pair again. A device that just paired says hello before
 * `omp-remote pair` (polling every 2 s) writes `pairing.json`, and before the
 * agent reads it again.
 */
export const DEFAULT_UNKNOWN_DEVICE_GRACE_MS = 30_000;
/** Untrusted device tags waiting out the grace at once; more are dropped. */
const MAX_PENDING_DEVICES = 64;
/** Instances (page loads) of one untrusted device remembered for its notice. */
const MAX_PENDING_EPOCHS = 16;
/** Removed device tags remembered, oldest forgotten first. */
const MAX_RETIRED_DEVICES = 256;
/** Instances told they were refused since their last hello, as a channel keeps. */
const MAX_REFUSED_EPOCHS = 1024;

export interface UplinkConfig {
  /** The aggregator's `/agent` WebSocket URL (see `agentSocketUrl`). */
  url: string;
  /** The machineId this agent claims; each device's route starts with it. */
  machineId: string;
  /**
   * This machine's `/agent` token at start, issued by pairing: sent as the
   * upgrade's `Authorization` bearer, and bound to `machineId` by the
   * aggregator. {@link Uplink.setToken} replaces it.
   */
  token: string;
  /** The devices to serve at start; {@link Uplink.setDevices} changes them. */
  devices: readonly UplinkDevice[];
  /** The local session feed to bridge (an `AgentService`). */
  feed: SessionFeed;
  backoff?: BackoffConfig;
  /** Jitter source in `[0, 1)`; defaults to `Math.random`. */
  random?: () => number;
  /** Reconnect/keepalive timer source; defaults to the ambient globals. */
  scheduler?: Scheduler;
  /** Keepalive ping interval in ms while connected; `0` disables it. */
  keepaliveMs?: number;
  /** Pong deadline after each keepalive ping, ms; default 10_000 (see
   *  `MIN_UPLINK_BYTES_PER_SEC` for how a backlog extends it); `0` disables it. */
  pongTimeoutMs?: number;
  /** Depth of the queue holding transient frames while the link is down;
   *  overflow drops the oldest, reported on the next open. */
  maxQueue?: number;
  /** Socket buffered-bytes cap; over it the backlog holds frames back and the
   *  flush retries on a timer. */
  maxBufferedBytes?: number;
  /**
   * Transport factory, handed `url` and the bearer token to present on the
   * upgrade; defaults to {@link browserUplinkSocket}.
   */
  socketFactory?: (url: string, token: string) => UplinkSocket;
  /** Privacy-safe operational diagnostics. */
  diagnostic?: AgentDiagnosticSink;
  /** How long the user must be away before a push (a device sets it);
   *  defaults to an in-memory {@link NotifyPolicy}. */
  notifyPolicy?: NotifyPolicySource;
  /** Where the notifier keeps what the devices were sent across restarts;
   *  without it each run starts empty. */
  notifyState?: NotifierStateStore;
  /** Milliseconds since this machine's last keyboard or mouse input, `null`
   *  when unknown; defaults to the Win32 probe `hostIdleMs`. */
  hostIdleMs?: () => number | null;
  /** See {@link DEFAULT_UNKNOWN_DEVICE_GRACE_MS}. */
  unknownDeviceGraceMs?: number;
}

/** A frame waiting to be sealed: for every bound device, or for `to` only. */
interface Outbound {
  msg: ClientMessage;
  /** The tag of the one device it answers (a `sync` replay). */
  to: string | undefined;
}

/** A served device and its sealed channel. */
interface DeviceLink {
  device: UplinkDevice;
  channel: SealedChannel;
  /** Hands the channel a line from the device's route. */
  deliver: (bytes: Uint8Array) => void;
}

/** A device tag the pairing store does not trust, waiting out the grace. */
interface PendingDevice {
  /** The instance epochs heard from it, oldest first. */
  epochs: Set<string>;
  cancel: () => void;
}

/** Add `value` as the newest entry of `set`, forgetting the oldest past `max`. */
function addBounded(set: Set<string>, value: string, max: number): void {
  set.delete(value);
  set.add(value);
  if (set.size <= max) return;
  const [oldest] = set;
  if (oldest !== undefined) set.delete(oldest);
}

/**
 * The host-agent's persistent OUTBOUND link to the aggregator. It dials the
 * `/agent` `url` presenting the token as the upgrade bearer, registers
 * `machineId` (the only machine the token claims), and bridges the local
 * session feed to every paired device. Each device has its own server-side
 * (responder) `SealedChannel` on the clear route `machineId/deviceTag`, keyed
 * against that device alone: the uplink seals the session list and relayed
 * frames OUT once per device, and opens device commands IN, routing them to
 * the owning session. No inbound ports; reconnects with bounded jittered
 * backoff and holds an idle keepalive. A ping the relay does not answer with
 * any line in time marks the socket half-open, so it is dropped and redialled.
 *
 * A device instance binds to its channel's random per-process epoch with a
 * hello the channel acks; a command opens only under that epoch and with a
 * counter past that instance's last, so a line the relay records and replays,
 * to this run or a later one, is dropped and reported as
 * `client_frame_rejected`. A relay can send any number of bad lines, so only
 * the first of each code on a connection is reported at once, and the count
 * of the rest when it closes.
 *
 * The devices follow the pairing store ({@link Uplink.setDevices}). A device
 * added gets a channel and its hello; a removed one loses its channel, and its
 * next line is answered with an `auth-failed` notice, which tells it to pair
 * again, except a hello: that one, like any line of a device the store has
 * never trusted, gets the notice only after a grace
 * ({@link DEFAULT_UNKNOWN_DEVICE_GRACE_MS}), because a device that just
 * paired says hello before the store names it, and is said hello to once it
 * does.
 *
 * Every (re)open sends `register`, then each device channel's hello, then the
 * feed's full replay, then the transient frames held while the link was down;
 * a device's `sync` is answered with the replay for that device alone. Frames
 * queue UNSEALED and are sealed as they are written, once for each device a
 * hello has bound (no other device could open them), so order holds. While
 * connected the uplink drops nothing: what the socket's byte cap holds back
 * drains on a retry timer, and a backlog past {@link MAX_CONNECTED_BACKLOG}
 * closes the socket so the reconnect replays full state. While down only
 * frames no replay can rebuild are kept (see `WHILE_DOWN`), in a bounded
 * drop-oldest queue whose drops are reported. The aggregator stays
 * content-blind: it only ever sees sealed envelopes (the clear route and
 * handshake header, the payload sealed), the clear notices answering a device
 * line that was refused (they name no key, session or frame), the clear
 * register/ping control, and `attention` push requests whose only payload is
 * a notice sealed under a key it never holds (see {@link Notifier}).
 */
export class Uplink {
  readonly #cfg: UplinkConfig;
  readonly #backoff: BackoffConfig;
  readonly #random: () => number;
  readonly #scheduler: Scheduler;
  readonly #keepaliveMs: number;
  readonly #pongTimeoutMs: number;
  readonly #maxBufferedBytes: number;
  readonly #graceMs: number;
  readonly #socketFactory: (url: string, token: string) => UplinkSocket;
  /** The token every dial from now on presents (see {@link setToken}). */
  #token: string;
  /**
   * Each served device's sealed channel by tag, reused across reconnects: its
   * epoch and each instance's counter outlive a dropped socket, so a replay
   * after a reconnect is still refused.
   */
  readonly #links = new Map<string, DeviceLink>();
  /** Tags of devices removed during this run: their lines are refused at once. */
  readonly #retired = new Set<string>();
  /** Tags never trusted during this run, waiting out the grace. */
  readonly #pending = new Map<string, PendingDevice>();
  /** Instances of untrusted devices told so since their last hello. */
  readonly #refused = new Set<string>();
  /** The current socket: dialing, or open once `#onOpen` ran for it. */
  #ws: UplinkSocket | undefined;
  /** `#ws` is open and registered: outbound frames go to the backlog. */
  #open = false;
  /** Unsealed frames for the open socket, FIFO; each is sealed as it is written. */
  #backlog: Outbound[] = [];
  /** Transient frames produced while the link is down (see `WHILE_DOWN`). */
  readonly #held: BoundedQueue<Outbound>;
  /** Held frames evicted since the last open, reported on the next one. */
  #heldDropped = 0;
  /**
   * Lines refused on the current socket, by code: how many past the first,
   * which alone was reported. The counts are reported when the socket goes.
   */
  readonly #rejected = new Map<ClientFrameRejectCode, number>();
  #unsubscribe: (() => void) | undefined;
  #cancelReconnect: (() => void) | undefined;
  #cancelKeepalive: (() => void) | undefined;
  /** The pong deadline a keepalive ping armed; any inbound line disarms it. */
  #cancelPong: (() => void) | undefined;
  #cancelFlushRetry: (() => void) | undefined;
  #attempt = 0;
  #stopped = false;
  readonly #diagnostic: AgentDiagnosticSink;
  #lastReportedReconnectCeil: number | undefined;
  #connectedOnce = false;
  /** Decides the pushes to the devices. */
  readonly #notifier: Notifier;

  constructor(cfg: UplinkConfig) {
    this.#cfg = cfg;
    this.#backoff = cfg.backoff ?? DEFAULT_BACKOFF;
    this.#random = cfg.random ?? Math.random;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
    this.#keepaliveMs = cfg.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.#pongTimeoutMs = cfg.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.#maxBufferedBytes = cfg.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED;
    this.#graceMs = cfg.unknownDeviceGraceMs ?? DEFAULT_UNKNOWN_DEVICE_GRACE_MS;
    this.#socketFactory = cfg.socketFactory ?? browserUplinkSocket;
    this.#token = cfg.token;
    this.#diagnostic = cfg.diagnostic ?? noAgentDiagnostic;
    this.#held = new BoundedQueue(cfg.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.#notifier = new Notifier({
      machineId: cfg.machineId,
      targets: () => {
        const targets: NoticeTarget[] = [];
        for (const { device } of this.#links.values())
          targets.push({ device: device.tag, key: device.notifyKey });
        return targets;
      },
      send: (pushes) => this.#push(pushes),
      policy: cfg.notifyPolicy ?? new NotifyPolicy(),
      idleMs: cfg.hostIdleMs,
      scheduler: this.#scheduler,
      diagnostic: this.#diagnostic,
      state: cfg.notifyState,
    });
    this.setDevices(cfg.devices);
  }

  /** Begin bridging: subscribe to the feed and open the first connection. */
  start(): void {
    this.#stopped = false;
    this.#diagnostic({
      event: "uplink_started",
      machineId: this.#cfg.machineId,
    });
    this.#notifier.start();
    this.#unsubscribe = this.#cfg.feed.subscribe((msg) => {
      this.#queue({ msg, to: undefined });
      this.#flush();
      // The same live frame tells the notifier what the sessions need; it asks
      // the aggregator for a push (or a clear) through `#push`.
      this.#notifier.observe(msg);
    });
    this.#connect();
  }

  /** Stop bridging and release the socket; no further reconnects occur. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#cancelReconnect?.();
    this.#cancelReconnect = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#notifier.stop();
    for (const pending of this.#pending.values()) pending.cancel();
    this.#pending.clear();
    this.#backlog = [];
    this.#held.clear();
    this.#heldDropped = 0;
    const ws = this.#ws;
    this.#detach();
    ws?.close();
    this.#diagnostic({
      event: "uplink_stopped",
      machineId: this.#cfg.machineId,
    });
  }

  /**
   * Serve exactly `devices` from now on. A new device gets a channel, and its
   * hello at once while the link is up, which makes a waiting instance of it
   * bind. A removed one loses its channel: its next line is told to pair
   * again. One unchanged keeps its channel, so its instances stay bound.
   */
  setDevices(devices: readonly UplinkDevice[]): void {
    const next = new Map<string, UplinkDevice>();
    for (const device of devices) next.set(device.tag, device);
    for (const [tag, link] of this.#links) {
      const device = next.get(tag);
      if (device !== undefined && sameDevice(link.device, device)) continue;
      link.channel.close();
      this.#links.delete(tag);
      if (device === undefined)
        addBounded(this.#retired, tag, MAX_RETIRED_DEVICES);
    }
    for (const device of next.values()) {
      if (this.#links.has(device.tag)) continue;
      this.#retired.delete(device.tag);
      this.#pending.get(device.tag)?.cancel();
      this.#pending.delete(device.tag);
      const link = this.#link(device);
      this.#links.set(device.tag, link);
      if (this.#open) link.channel.hello();
    }
  }

  /**
   * Present `token` from now on: the machine's token, renewed by
   * `omp-remote pair` in another process. The server retires the old token
   * the moment anything dials `/agent` with the new one, and refuses every
   * later dial that presents the old one. So a socket open or opening under
   * the old token is left at once for one dialled with the new token, and a
   * reconnect waiting out its backoff (the old token refused) dials now. The
   * same token, or an uplink not started or stopped, dials nothing.
   */
  setToken(token: string): void {
    if (token === this.#token) return;
    this.#token = token;
    const ws = this.#ws;
    if (ws !== undefined) {
      this.#detach();
      ws.close();
    } else if (this.#cancelReconnect !== undefined) {
      this.#cancelReconnect();
      this.#cancelReconnect = undefined;
    } else return;
    this.#diagnostic({
      event: "uplink_token_renewed",
      machineId: this.#cfg.machineId,
    });
    this.#connect();
  }

  /** Pre-jitter, capped delay for a given attempt (exposed for testing). */
  backoffCeil(attempt: number): number {
    return backoffCeil(this.#backoff, attempt);
  }

  /**
   * The device's sealed channel. It seals straight onto the socket. Only
   * #flush hands it frames, and only while the socket is open, so the backlog
   * alone fixes the order. Its handshake lines (hello, ack) and notices bypass
   * the backlog and go out at once; frames still waiting there are sealed
   * later, under higher counters, so an instance that verifies an ack still
   * accepts them.
   */
  #link(device: UplinkDevice): DeviceLink {
    let deliver: ((bytes: Uint8Array) => void) | undefined;
    const sink: ByteSink = {
      send: (bytes) => this.#ws?.send(bytes),
      onBytes: (cb) => {
        deliver = cb;
      },
    };
    // The agent is the responder: it acks each instance's hello, opens only
    // commands bound to its current epoch with a counter past that
    // instance's last, and broadcasts to every instance of the device.
    const channel = new SealedChannel(
      device.keys,
      sink,
      deviceRoute(this.#cfg.machineId, device.tag),
      { role: "responder", onReject: (reason) => this.#reject(reason) },
    );
    channel.onFrame((f) => this.#onFrame(device.tag, f));
    return { device, channel, deliver: (bytes) => deliver?.(bytes) };
  }

  /** A frame the device tagged `tag` sent. */
  #onFrame(tag: string, f: SealedFrame): void {
    // The channel carries both directions; only device→agent frames are routed.
    if (!isDownlinkFrame(f)) {
      this.#reject("invalid-frame");
      return;
    }
    // A (re)connecting instance requests backfill: the full replay, for this
    // device alone, queued behind whatever is still waiting so it lands in
    // order, once the session list is confirmed.
    if (f.t === "sync") {
      this.#cfg.feed.whenListed(() => {
        for (const msg of this.#cfg.feed.replay(f.id))
          this.#queue({ msg, to: tag });
        this.#flush();
      });
      return;
    }
    // Every command goes to the one router the loopback client also uses; a
    // reply also answers the need a push may be waiting on, and a
    // `noticeSeen` tells the notifier the device closed that push itself.
    this.#cfg.feed.deliverDownlink(f);
    this.#notifier.command(f, tag);
  }

  #connect(): void {
    if (this.#stopped) return;
    const ws = this.#socketFactory(this.#cfg.url, this.#token);
    this.#ws = ws;
    ws.onOpen(() => this.#onOpen(ws));
    ws.onClose(() => this.#onClose(ws));
    ws.onMessage((data) => {
      if (ws !== this.#ws) return;
      // Any line from the relay proves the link alive, the pong or not.
      this.#disarmPong();
      for (const line of dec.decode(toU8(data)).split("\n")) {
        // A line can end the socket (a sync past the backlog cap): the rest
        // came on a socket this uplink has left.
        if (ws !== this.#ws) return;
        if (line.trim() !== "") this.#onLine(line);
      }
    });
    // An error is always followed by a close event, which schedules the retry;
    // swallow it here so it never bubbles out of the socket.
    ws.onError(() => {});
  }

  /**
   * One line from the relay: to the channel of the device its clear route
   * names. The aggregator's clear control (`pong`, `error`) shares the socket:
   * it carries a discriminant `type`, an envelope only its clear header (the
   * aggregator tells them apart the same way).
   */
  #onLine(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.#reject("malformed");
      return;
    }
    if (typeof json === "object" && json !== null && "type" in json) return;
    const routed = RoutedLine.safeParse(json);
    if (!routed.success) {
      this.#reject("malformed");
      return;
    }
    const { machineId, device } = parseRoute(routed.data.route);
    const tag = DeviceTag.safeParse(device);
    // Another machine's line, or one from a web that predates devices: no
    // channel of this agent is keyed for it.
    if (machineId !== this.#cfg.machineId || !tag.success) {
      this.#reject("unknown-route");
      return;
    }
    const link = this.#links.get(tag.data);
    if (link !== undefined) {
      link.deliver(enc.encode(line));
      return;
    }
    this.#reject("unknown-device");
    const wire = SealedWireEnvelope.safeParse(json);
    // Only an envelope names the instance a notice would go to.
    if (wire.success) this.#unknownDevice(tag.data, wire.data);
  }

  /**
   * A line from a device the pairing store does not trust. A hello, from a
   * device removed during this run or never trusted, may come from one
   * pairing again ahead of the store naming it (`pair` runs apart from this
   * agent): its instances are told only once the grace passes without the
   * store naming it, which also keeps a relay from retiring a tag before
   * that device pairs. Any other line of a removed device is refused at
   * once, once for each instance until its next hello.
   */
  #unknownDevice(tag: string, wire: SealedWireEnvelope): void {
    if (this.#retired.has(tag) && wire.k !== "h") {
      if (!this.#refused.has(wire.e)) this.#refuse(tag, wire.e);
      return;
    }
    let pending = this.#pending.get(tag);
    if (pending === undefined) {
      if (this.#pending.size >= MAX_PENDING_DEVICES) return;
      const cancel = this.#scheduler.setTimer(
        () => this.#graceOver(tag),
        this.#graceMs,
      );
      pending = { epochs: new Set(), cancel };
      this.#pending.set(tag, pending);
    }
    addBounded(pending.epochs, wire.e, MAX_PENDING_EPOCHS);
  }

  /** The store still does not name the device: tell its instances to pair
   *  again, and refuse its later lines at once. */
  #graceOver(tag: string): void {
    const pending = this.#pending.get(tag);
    if (pending === undefined) return;
    this.#pending.delete(tag);
    addBounded(this.#retired, tag, MAX_RETIRED_DEVICES);
    for (const epoch of pending.epochs) this.#refuse(tag, epoch);
  }

  /**
   * Tell the instance `epoch` of the device tagged `tag`, in a clear
   * `SealedNotice` as nothing sealed would reach it, that this agent does not
   * trust it: `auth-failed`, which makes it ask its user to pair again. Sent
   * only on an open socket; a later line of the instance draws it then.
   */
  #refuse(tag: string, epoch: string): void {
    const ws = this.#ws;
    if (!this.#open || !ws || ws.readyState !== WS_OPEN) return;
    if (this.#refused.size >= MAX_REFUSED_EPOCHS) this.#refused.clear();
    this.#refused.add(epoch);
    const notice: SealedNotice = {
      route: deviceRoute(this.#cfg.machineId, tag),
      k: "r",
      a: epoch,
      code: "auth-failed",
    };
    ws.send(enc.encode(`${JSON.stringify(notice)}\n`));
  }

  #onOpen(ws: UplinkSocket): void {
    if (this.#stopped || ws !== this.#ws) return;
    this.#attempt = 0;
    const reconnected = this.#connectedOnce;
    this.#connectedOnce = true;
    this.#lastReportedReconnectCeil = undefined;
    this.#diagnostic({
      event: "uplink_connected",
      machineId: this.#cfg.machineId,
      reconnected,
    });
    if (this.#heldDropped > 0) {
      this.#diagnostic({
        event: "uplink_frames_dropped",
        machineId: this.#cfg.machineId,
        dropped: this.#heldDropped,
      });
      this.#heldDropped = 0;
    }
    ws.send(
      JSON.stringify({ type: "register", machineId: this.#cfg.machineId }),
    );
    // Say hello before the replay: an instance still bound to an earlier run
    // of this agent (an epoch that is gone) answers with a hello of its own,
    // and once this agent's ack binds it, syncs the replay it could not verify.
    for (const link of this.#links.values()) link.channel.hello();
    this.#startKeepalive();
    // Rebuild the bound devices' view in full (session list, transcripts,
    // pending interactions, image announcements), then deliver what was held
    // while the link was down. It all goes through the backlog, so a replay
    // bigger than the socket buffer drains on the retry timer instead of being
    // cut short. Right after a restart no device is bound yet: each syncs once
    // the ack to its hello binds it, so none is sent the replay twice. Both
    // wait for the session list to be confirmed (a restarted agent's first
    // Collab discovery).
    this.#open = true;
    const bound = [...this.#links.values()].some(
      ({ channel }) => channel.hasPeers,
    );
    this.#cfg.feed.whenListed(() => {
      // A socket left meanwhile: its successor's open does this.
      if (ws !== this.#ws) return;
      if (bound)
        for (const msg of this.#cfg.feed.replay())
          this.#queue({ msg, to: undefined });
      for (const entry of this.#held.drain()) this.#queue(entry);
      this.#flush();
    });
    // The pushes (and clears) the notifier decided while the link was down.
    this.#notifier.resume();
  }

  /** Ask the aggregator to push each device its sealed copy of a notice;
   *  `false` while the link is down. */
  #push(pushes: readonly NoticePush[]): boolean {
    const ws = this.#ws;
    if (!this.#open || !ws || ws.readyState !== WS_OPEN) return false;
    for (const { device, notice } of pushes) {
      const msg: AttentionMsg = { type: "attention", notice, device };
      ws.send(JSON.stringify(msg));
    }
    return true;
  }

  #onClose(ws: UplinkSocket): void {
    if (ws !== this.#ws) return;
    this.#detach();
    this.#scheduleReconnect();
  }

  /** Leave the current socket: stop its timers, report the rejections counted
   *  on it, and keep, of its unsent backlog, only the frames the reconnect's
   *  replay cannot rebuild. */
  #detach(): void {
    this.#ws = undefined;
    this.#open = false;
    this.#stopKeepalive();
    this.#stopFlushRetry();
    this.#reportSuppressedRejections();
    const unsent = this.#backlog;
    this.#backlog = [];
    for (const entry of unsent) this.#queue(entry);
  }

  /**
   * Report a line a device channel (or the routing ahead of them) refused:
   * the first of each code on a connection at once. A relay can send any
   * number of bad lines, so the rest are only counted.
   */
  #reject(code: ClientFrameRejectCode): void {
    const suppressed = this.#rejected.get(code);
    if (suppressed === undefined) {
      this.#rejected.set(code, 0);
      this.#diagnostic({ event: "client_frame_rejected", code });
    } else this.#rejected.set(code, suppressed + 1);
  }

  /** Report, once, the rejections counted but not reported on the socket left. */
  #reportSuppressedRejections(): void {
    const suppressedCount: Partial<Record<ClientFrameRejectCode, number>> = {};
    let suppressed = false;
    for (const [code, count] of this.#rejected) {
      if (count === 0) continue;
      suppressedCount[code] = count;
      suppressed = true;
    }
    this.#rejected.clear();
    if (suppressed)
      this.#diagnostic({
        event: "client_frame_rejections_suppressed",
        suppressedCount,
      });
  }

  /** Open: append to the backlog. Down: hold it only if no replay rebuilds it. */
  #queue(entry: Outbound): void {
    if (this.#open) this.#backlog.push(entry);
    else if (
      WHILE_DOWN[entry.msg.t] === "held" &&
      this.#held.push(entry) !== undefined
    )
      this.#heldDropped += 1;
  }

  /**
   * Write the backlog to the open socket in FIFO order, sealing each frame as
   * it goes for each bound device it is for, until the socket's buffer passes
   * the byte cap. What the cap holds back drains on a retry timer, never
   * waiting for the next outbound frame; a backlog past MAX_CONNECTED_BACKLOG
   * closes the socket instead of trimming it.
   */
  #flush(): void {
    const ws = this.#ws;
    if (!this.#open || !ws || ws.readyState !== WS_OPEN) return;
    let sent = 0;
    for (const { msg, to } of this.#backlog) {
      if (ws.bufferedAmount > this.#maxBufferedBytes) break;
      // A device no hello has bound could open none of it: it syncs once bound.
      if (to === undefined) {
        for (const { channel } of this.#links.values())
          if (channel.hasPeers) channel.sendFrame(msg);
      } else {
        const channel = this.#links.get(to)?.channel;
        if (channel?.hasPeers) channel.sendFrame(msg);
      }
      sent += 1;
    }
    this.#backlog.splice(0, sent);
    if (this.#backlog.length > MAX_CONNECTED_BACKLOG) this.#overflow(ws);
    else if (this.#backlog.length > 0) this.#scheduleFlushRetry();
    else this.#stopFlushRetry();
  }

  #scheduleFlushRetry(): void {
    if (this.#cancelFlushRetry) return;
    this.#cancelFlushRetry = this.#scheduler.setTimer(() => {
      this.#cancelFlushRetry = undefined;
      this.#flush();
    }, FLUSH_RETRY_MS);
  }

  #stopFlushRetry(): void {
    this.#cancelFlushRetry?.();
    this.#cancelFlushRetry = undefined;
  }

  /** The socket stopped draining and the backlog passed the safety cap. Rather
   *  than trim it, drop the socket: the reconnect replays full state. */
  #overflow(ws: UplinkSocket): void {
    this.#diagnostic({
      event: "uplink_backlog_overflow",
      machineId: this.#cfg.machineId,
      backlog: this.#backlog.length,
    });
    this.#detach();
    ws.close();
    this.#scheduleReconnect();
  }

  #startKeepalive(): void {
    if (this.#keepaliveMs <= 0) return;
    this.#stopKeepalive();
    this.#cancelKeepalive = this.#scheduler.setInterval(() => {
      const ws = this.#ws;
      if (ws?.readyState !== WS_OPEN) return;
      // Whatever the socket has not yet sent goes out ahead of the ping.
      const queued = ws.bufferedAmount;
      ws.send(JSON.stringify({ type: "ping" }));
      this.#armPong(ws, queued);
    }, this.#keepaliveMs);
  }

  /**
   * Expect a line from the relay within the pong deadline, plus the time the
   * `queued` bytes ahead of the ping need to leave the socket. It runs from the
   * oldest unanswered ping, so a later ping does not push it back. If it passes,
   * the socket is half-open (the relay, or the path to it, went away without a
   * close): it is dropped and redialled, as an overflowing one is, rather than
   * left for the OS to give up on.
   */
  #armPong(ws: UplinkSocket, queued: number): void {
    if (this.#pongTimeoutMs <= 0 || this.#cancelPong !== undefined) return;
    const waitMs =
      this.#pongTimeoutMs + (queued / MIN_UPLINK_BYTES_PER_SEC) * 1000;
    this.#cancelPong = this.#scheduler.setTimer(() => {
      this.#cancelPong = undefined;
      if (ws !== this.#ws) return;
      this.#diagnostic({
        event: "uplink_pong_timeout",
        machineId: this.#cfg.machineId,
      });
      this.#detach();
      ws.close();
      this.#scheduleReconnect();
    }, waitMs);
  }

  #disarmPong(): void {
    this.#cancelPong?.();
    this.#cancelPong = undefined;
  }

  #stopKeepalive(): void {
    this.#cancelKeepalive?.();
    this.#cancelKeepalive = undefined;
    this.#disarmPong();
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return;
    const ceiling = backoffCeil(this.#backoff, this.#attempt);
    const delay = backoffDelay(this.#backoff, this.#attempt, this.#random);
    this.#attempt += 1;
    if (ceiling !== this.#lastReportedReconnectCeil) {
      this.#lastReportedReconnectCeil = ceiling;
      this.#diagnostic({
        event: "uplink_reconnect_scheduled",
        machineId: this.#cfg.machineId,
        retryDelayMs: delay,
        code: "transport-closed",
      });
    }
    this.#cancelReconnect = this.#scheduler.setTimer(() => {
      this.#cancelReconnect = undefined;
      this.#connect();
    }, delay);
  }
}
