/**
 * Bridges one omp Collab session to the phone: joins the room as a headless
 * guest, translates host frames to omp-remote uplink frames (relayed to the
 * phone via the AgentService registration), translates the phone's downlink
 * control back into Collab guest frames, and reads a subagent's transcript
 * (`fetch-transcript`) for a phone that asks. This is the per-session engine
 * that replaces the shadow-`ask` bridge path for a Collab-backed session.
 */
import {
  AUTO_REJOIN_WINDOW_MS,
  COLLAB_PROTO,
  type GuestFrame,
  type TranscriptFileIdentity,
  takeAutoRejoin,
} from "@oh-my-pi/pi-wire";
import {
  AGENT_TRANSCRIPT_MAX_ROWS,
  type AgentTranscriptFetchFrame,
  type AgentsFrame,
  type BranchLeafFrame,
  type DownlinkFrame,
  type MsgFrame,
  type Scheduler,
  type SessionMeta,
  TOOL_INTERRUPTED,
  TRANSCRIPT_PAGE_CHARS,
  type ToolFrame,
  type TranscriptClearedFrame,
  type UplinkFrame,
  defaultScheduler,
  transcriptRowKey,
} from "@omp-remote/protocol";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "../diagnostics";
import type { CollabRegistration } from "../service";
import {
  type CollabCloseCode,
  CollabGuest,
  type GuestSocketFactory,
} from "./guest";
import {
  CollabHostFrameSchema,
  type CollabSessionEntry,
  CollabSessionEntrySchema,
  shapeProblem,
  unreadable,
} from "./schema";
import { CollabTranslator } from "./translate";

/** The slice of AgentService the adapter drives; structural so it can be faked in tests. */
export interface CollabSessionSink {
  registerCollabSession(
    meta: SessionMeta,
    onDownlink: (frame: DownlinkFrame) => void,
    onBranch?: (frame: BranchLeafFrame | TranscriptClearedFrame) => void,
  ): CollabRegistration;
  /** True when an IPC bridge already owns this session; the controller skips it (fallback wins). */
  hasIpcSession(sessionId: string): boolean;
}

export interface CollabAdapterOptions {
  /** Metadata for the bridged session; `meta.id` routes downlink frames. */
  meta: SessionMeta;
  /** Collab control link for the session's room. */
  link: string;
  service: CollabSessionSink;
  name?: string;
  socketFactory?: GuestSocketFactory;
  /** Reconnect timer source; injectable for deterministic lifecycle tests. */
  scheduler?: Scheduler;
  /** Privacy-safe operational diagnostics. */
  diagnostic?: AgentDiagnosticSink;
  /** Clock (epoch ms) for the Stop hold and omp's auto-rejoin budget;
   *  injectable for tests. */
  now?: () => number;
}

/** How long a phone's Stop waits for the guest to rejoin before it is
 *  dropped: a late Stop could end a run the user started since. */
const HOLD_ABORT_MS = 10_000;
/** How long any other phone command (an answer, a chat to a subagent) waits
 *  for the rejoin. omp re-asks a question still open when the guest rejoins. */
const HOLD_REPLY_MS = 60_000;
/** How long after a rejoin's snapshot omp has to re-send its still-open
 *  requests before the others are taken as answered at the desk. */
const REJOIN_SETTLE_MS = 2_000;
/** How long a `hello` waits for its welcome before the guest says it again
 *  (omp's own guest waits as long, `WELCOME_TIMEOUT_MS`). */
const WELCOME_TIMEOUT_MS = 30_000;
/** How long no guest is in a room it was in before the phone is told
 *  (`SessionMeta.relinking`): a short cut heals before anyone looks. */
const RELINK_AFTER_MS = 10_000;
/** The first wait before the guest dials or asks again; it doubles up to
 *  {@link RETRY_MAX_MS} until a welcome comes. */
const RETRY_MS = 500;
const RETRY_MAX_MS = 30_000;
/** omp's answers to a `hello` it does not take: while the session moves to
 *  another, and from a guest that speaks another version of the protocol. */
const HELLO_TOO_EARLY = "Session transition in progress";
const HELLO_MISMATCH = /^protocol mismatch: host speaks v(\d+)/;
/** omp's refusal of a Stop while it starts up or moves to another session,
 *  naming what it waits for. */
const STOP_REFUSED = /^interrupting is unavailable until (.+)$/;
/** How long one `fetch-transcript` waits for omp's `transcript` reply: a
 *  full 4 MiB page takes seconds through the relay. */
const TRANSCRIPT_REPLY_MS = 30_000;
/** Subagents whose transcript stays read, per session; the one fetched
 *  least recently is forgotten first. */
const TRANSCRIPT_AGENTS_MAX = 16;
/** How much of a subagent's session file a first fetch reads, from its end:
 *  the rows a reply carries ({@link TRANSCRIPT_PAGE_CHARS}) come from far
 *  fewer bytes of entries, whose tool results hold whole outputs. */
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;
/** omp's answer when the entry at the asked byte is longer than one reply
 *  carries (`TRANSCRIPT_READ_CAP`, 4 MiB in omp 18.16), naming that cap. */
const OVERSIZED_ENTRY = /transcript fetch cap \((\d+) bytes\)/;
const TRANSCRIPT_UNREACHABLE =
  "The session is reconnecting. Try again in a moment.";
const TRANSCRIPT_TIMEOUT = "The session did not send the transcript in time.";
const TRANSCRIPT_LOST = "The session went away while sending the transcript.";
const TRANSCRIPT_FAILED = "The session could not read the transcript.";
/** omp reports each running subagent's progress every 150 ms: `agents`
 *  frames go at most this often, the latest held to the end of the interval.
 *  One that changes the set of agents or a status goes at once. */
const AGENTS_INTERVAL_MS = 1_000;
/** Subagents whose latest chat stays remembered for omp's error about it,
 *  per session; the one chatted to least recently is forgotten first. */
const CHAT_AGENTS_MAX = 32;
/** How omp's refusal of any agent command begins: on a read-only link, or
 *  while the host starts up (`agent control is unavailable until …`). */
const AGENT_CONTROL_REFUSED = "agent control ";
const CHAT_UNREACHABLE =
  "Your message didn't reach the subagent: the session was unreachable for a minute. Send it again once it is back.";

/** A phone command held while the guest rejoins; `cancel` stops its expiry.
 *  `clientId`: a chat's `AgentChatFrame.clientId`, which its expiry names. */
interface HeldCommand {
  frame: GuestFrame;
  clientId?: string;
  cancel: () => void;
}

/** A phone's chat to a subagent that went to omp, which answers only its
 *  failure; `clientId` is the phone's id of it. */
interface ChatSent {
  agentId: string;
  clientId: string | undefined;
}

/** What has been read of one subagent's transcript (its session file). */
interface AgentTranscript {
  /** Its own translator: a call and its result may come in two reads. */
  translator: CollabTranslator;
  /** Byte offset of the next read; undefined until the file's size is
   *  known, so a first fetch reads only its tail. */
  offset: number | undefined;
  /** `offset` lies inside a line (a tail's start, or an entry too large for
   *  omp to send): the next read skips to the line after it. */
  partial: boolean;
  /** The file `offset` counts in, as omp's last reply named it (omp
   *  19.4.8+); undefined until one does. */
  file: TranscriptFileIdentity | undefined;
  /** The newest rows, by `transcriptRowKey`, oldest first. */
  rows: Map<string, MsgFrame | ToolFrame>;
  /** Older rows were dropped, or never read. */
  older: boolean;
  /** The fetch in progress, or the last; the next one waits for it. */
  reading: Promise<void>;
}

/** One `transcript` reply: session-file text from the asked byte, and the
 *  offset to ask from next. `oversized`: the entry at the asked byte runs
 *  past this many bytes, the most omp sends at once, so `text` is empty.
 *  `file`: the identity of the file read (omp 19.4.8+). */
interface TranscriptPage {
  text: string;
  newSize: number;
  oversized?: number;
  file?: TranscriptFileIdentity;
}

export class CollabAdapter {
  readonly #meta: SessionMeta;
  readonly #service: CollabSessionSink;
  #guest: CollabGuest | null = null;
  readonly #translator: CollabTranslator;
  #registration: CollabRegistration | null = null;
  #stopped = false;
  readonly #diagnostic: AgentDiagnosticSink;
  readonly #link: string;
  readonly #name: string;
  readonly #socketFactory: GuestSocketFactory | undefined;
  readonly #scheduler: Scheduler;
  #retryMs = RETRY_MS;
  /** The host counts the current guest as joined: its welcome came. Until
   *  then, and once it left, phone commands are held. */
  #open = false;
  /** A guest was in the room before. */
  #joinedBefore = false;
  /** The room said goodbye: nothing dials it again to follow the session. */
  #goodbye = false;
  /** Set from the moment a joined guest was lost until the next welcome;
   *  cancels the word to the phone if that did not go out yet. */
  #cancelRelink: (() => void) | undefined;
  /** Why the room last took no first hello, so a repeat is not logged. */
  #joinFailure: "no-welcome" | "refused" | "protocol-mismatch" | undefined;
  /** What was left out of the room's frames and logged. */
  readonly #skipped = new Set<string>();
  /** Phone commands held while the guest rejoins, oldest first. One that
   *  expires first is dropped and the phone told (`controlError`). */
  #held: HeldCommand[] = [];
  #cancelReconnect: (() => void) | undefined;
  #cancelSettle: (() => void) | undefined;
  readonly #now: () => number;
  /** When the guest said `hello` again after the host shed it (pi-wire
   *  `takeAutoRejoin`): omp's budget of automatic rejoins. */
  readonly #autoRejoins: number[] = [];
  /** Set while a `hello` waits for its welcome, or to be said again; ends
   *  that wait. Host frames but the welcome, `bye` and errors are dropped
   *  meanwhile: the welcome's snapshot states them again. */
  #cancelWelcome: (() => void) | undefined;
  /** That `hello` was said again on the socket of an earlier one. */
  #rejoining = false;
  /** What the chunks of the snapshot being received became; handed over as
   *  one piece with the last. One cut off changes nothing. */
  #snapshot: UplinkFrame[] = [];
  /** When the phone last pressed Stop: a Stop the room may have lost goes
   *  again while its hold lasts. */
  #stopAt: number | undefined;
  /** Each subagent transcript read so far, the least recently fetched
   *  first. */
  readonly #transcripts = new Map<string, AgentTranscript>();
  /** `fetch-transcript` requests waiting on their `transcript` reply. */
  readonly #transcriptReplies = new Map<
    number,
    (reply: TranscriptPage | Error) => void
  >();
  #transcriptReqId = 0;
  /** Ends the current `agents` interval; undefined when none runs. */
  #agentsInterval: (() => void) | undefined;
  /** The latest `agents` frame, held to the end of the interval. */
  #agentsHeld: AgentsFrame | undefined;
  /** The agents, their statuses and outcomes the last `agents` frame sent
   *  (JSON). */
  #agentsShape = "";
  /** The latest chat sent to each subagent on this connection, the one
   *  chatted to least recently first: omp's error naming the agent is about
   *  it. Each is reported once at most. */
  readonly #chats = new Map<string, ChatSent>();
  /** The latest chat sent on this connection, which omp's refusal of agent
   *  control (naming no agent) is about. */
  #lastChat: ChatSent | undefined;

  constructor(opts: CollabAdapterOptions) {
    this.#meta = opts.meta;
    this.#service = opts.service;
    this.#now = opts.now ?? Date.now;
    this.#translator = new CollabTranslator(
      opts.meta.id,
      (frame) => this.#guest?.send(frame),
      this.#now,
      (callId, text) =>
        this.#registration?.retainToolOutput(callId, text) ?? false,
      (frame) => this.#emit(frame),
      () => this.#resync(),
    );
    this.#diagnostic = opts.diagnostic ?? noAgentDiagnostic;
    this.#link = opts.link;
    this.#name = opts.name ?? "omp-remote";
    this.#socketFactory = opts.socketFactory;
    this.#scheduler = opts.scheduler ?? defaultScheduler;
  }

  get sessionId(): string {
    return this.#meta.id;
  }

  get pid(): number {
    return this.#meta.pid;
  }

  async start(): Promise<void> {
    if (!this.#registration) {
      this.#registration = this.#service.registerCollabSession(
        this.#meta,
        (frame) => this.#onDownlink(frame),
        (frame) => {
          if (frame.t === "transcriptCleared")
            this.#translator.cleared(frame.at);
          else
            for (const out of this.#translator.branchLeaf(frame))
              this.#emit(out);
        },
      );
    }
    await this.#startGuest();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#cancelReconnect?.();
    this.#cancelReconnect = undefined;
    this.#cancelSettle?.();
    this.#cancelSettle = undefined;
    this.#cancelWelcome?.();
    this.#cancelWelcome = undefined;
    this.#cancelRelink?.();
    this.#cancelRelink = undefined;
    for (const held of this.#held.splice(0)) held.cancel();
    this.#endAgentsInterval();
    this.#failTranscriptReplies(TRANSCRIPT_LOST);
    this.#transcripts.clear();
    this.#guest?.stop();
    this.#guest = null;
    this.#registration?.close();
    this.#registration = null;
  }

  /** Whether the session's room is still discovered; the phone lists it
   *  unreachable while it is not. */
  setReachable(reachable: boolean): void {
    this.#registration?.reachable(reachable);
  }

  /** Whether the guest is in the session's room: the room is there, whatever
   *  discovery says. */
  get joined(): boolean {
    return this.#open;
  }

  /** The session's omp process is gone. Tells the phone when that was no
   *  exit: no goodbye came and the session was at work. True when it did. */
  processGone(): boolean {
    const frames = this.#translator.processGone();
    for (const frame of frames) this.#emit(frame);
    return frames.length > 0;
  }

  /** Test/shutdown aid: resolves once the active guest has drained its queued work. */
  settled(): Promise<void> {
    return this.#guest?.settled() ?? Promise.resolve();
  }

  #onHostFrame(raw: unknown): void {
    const parsed = CollabHostFrameSchema.safeParse(raw);
    if (!parsed.success) {
      const type =
        typeof raw === "object" &&
        raw !== null &&
        "t" in raw &&
        typeof raw.t === "string"
          ? raw.t
          : undefined;
      this.#skip("frame", { type, problem: shapeProblem(parsed.error) });
      return;
    }
    const host = parsed.data;
    if (host.t === "snapshot-chunk" || host.t === "entry")
      for (const entry of host.t === "entry" ? [host.entry] : host.entries) {
        const left = unreadable(entry);
        if (left) this.#skip("entry", left);
      }
    if (host.t === "error") {
      // A reply to what this guest sent, not state a welcome restates: read
      // during a rejoin's wait too.
      if (host.resync) this.#onShed();
      else if (!this.#helloRefused(host.message))
        this.#onHostError(host.message);
      return;
    }
    if (this.#cancelWelcome) {
      if (host.t === "welcome") this.#onWelcome();
      // The welcome's snapshot states again what the host sent meanwhile.
      else if (host.t !== "bye") return;
    }
    if (host.t === "transcript") {
      const settle = this.#transcriptReplies.get(host.reqId);
      if (!settle) return;
      if (host.error === undefined) {
        settle(host);
        return;
      }
      const cap = Number(OVERSIZED_ENTRY.exec(host.error)?.[1]);
      settle(
        cap > 0
          ? { text: "", newSize: host.newSize, oversized: cap }
          : new Error(host.error || TRANSCRIPT_FAILED),
      );
      return;
    }
    // A rejoined room may run another omp on the session, an ended one none:
    // a transcript is read afresh.
    if (host.t === "welcome" || host.t === "bye") this.#transcripts.clear();
    // The list goes with the session; a held one must not bring it back.
    // Nothing is answered for its chats.
    if (host.t === "bye") {
      this.#endAgentsInterval();
      this.#forgetChats();
      this.#open = false;
      this.#goodbye = true;
    }
    if (!this.#registration) return;
    const frames = this.#translator.host(host);
    if (host.t === "welcome") this.#snapshot = [];
    if (host.t !== "snapshot-chunk")
      for (const frame of frames) this.#emit(frame);
    else {
      for (const frame of frames) this.#snapshot.push(frame);
      if (host.final) this.#registration.snapshot(this.#snapshot.splice(0));
    }
    // An idle session sends nothing after its re-sent requests: settle the
    // rejoin on a timer too.
    if (this.#translator.rejoinPending && !this.#cancelSettle)
      this.#cancelSettle = this.#scheduler.setTimer(() => {
        this.#cancelSettle = undefined;
        for (const frame of this.#translator.settleRejoin()) this.#emit(frame);
      }, REJOIN_SETTLE_MS);
  }

  /** Log what was left out of the room's frames, each kind once. */
  #skip(
    part: "frame" | "entry",
    what: { type?: string | undefined; problem?: string | undefined },
  ): void {
    const key = `${part} ${what.type} ${what.problem}`;
    if (this.#skipped.has(key)) return;
    this.#skipped.add(key);
    this.#diagnostic({
      event: "collab_frame_skipped",
      sessionId: this.#meta.id,
      part,
      ...(what.type === undefined ? {} : { type: what.type }),
      ...(what.problem === undefined ? {} : { problem: what.problem }),
    });
  }

  /** Relay a translated frame. An `agents` frame waits for the end of the
   *  interval the last one opened ({@link AGENTS_INTERVAL_MS}), the latest
   *  replacing an earlier one, unless it changes the set of agents, a status
   *  or how one's run ended. */
  #emit(frame: UplinkFrame): void {
    if (frame.t !== "agents") {
      this.#registration?.emit(frame);
      return;
    }
    const shape = JSON.stringify(
      frame.agents.map(({ id, status, outcome }) => [id, status, outcome]),
    );
    if (this.#agentsInterval && shape === this.#agentsShape) {
      this.#agentsHeld = frame;
      return;
    }
    this.#sendAgents(frame, shape);
  }

  /** Send `frame` now and open an interval; a frame held when it ends goes
   *  then, and opens the next. */
  #sendAgents(frame: AgentsFrame, shape: string): void {
    this.#endAgentsInterval();
    this.#agentsShape = shape;
    this.#registration?.emit(frame);
    this.#agentsInterval = this.#scheduler.setTimer(() => {
      this.#agentsInterval = undefined;
      const held = this.#agentsHeld;
      if (held) this.#sendAgents(held, shape);
    }, AGENTS_INTERVAL_MS);
  }

  /** Close the `agents` interval and forget the frame it held. */
  #endAgentsInterval(): void {
    this.#agentsInterval?.();
    this.#agentsInterval = undefined;
    this.#agentsHeld = undefined;
  }

  #onDownlink(frame: DownlinkFrame): void {
    if (frame.t === "agentTranscriptFetch") {
      this.#fetchAgentTranscript(frame);
      return;
    }
    const guestFrame = this.#translator.downlink(frame);
    if (!guestFrame) return;
    if (guestFrame.t === "abort") this.#stopAt = this.#now();
    const clientId = frame.t === "agentChat" ? frame.clientId : undefined;
    if (this.#guest && this.#open) {
      this.#send(this.#guest, guestFrame, clientId);
      return;
    }
    // A Stop, answer or chat sent while the guest rejoins would be lost; one
    // that waits past its hold is dropped, and the phone told so.
    this.#hold(
      guestFrame,
      guestFrame.t === "abort" ? HOLD_ABORT_MS : HOLD_REPLY_MS,
      clientId,
    );
  }

  /** Keep `frame` for the guest's return, `ms` at most. */
  #hold(frame: GuestFrame, ms: number, clientId?: string): void {
    const held: HeldCommand = { frame, clientId, cancel: () => {} };
    held.cancel = this.#scheduler.setTimer(() => this.#expire(held), ms);
    this.#held.push(held);
  }

  /** Send the held commands, oldest first. */
  #flushHeld(guest: CollabGuest): void {
    for (const held of this.#held.splice(0)) {
      held.cancel();
      this.#send(guest, held.frame, held.clientId);
    }
  }

  /** Send a phone command to the room. A chat is remembered as the latest
   *  to its subagent, for omp's error about it. */
  #send(
    guest: CollabGuest,
    frame: GuestFrame,
    clientId: string | undefined,
  ): void {
    guest.send(frame);
    if (frame.t !== "agent-cmd") return;
    const chat: ChatSent = { agentId: frame.agentId, clientId };
    this.#chats.delete(chat.agentId);
    this.#chats.set(chat.agentId, chat);
    for (const agentId of this.#chats.keys()) {
      if (this.#chats.size <= CHAT_AGENTS_MAX) break;
      this.#chats.delete(agentId);
    }
    this.#lastChat = chat;
  }

  /** omp's error to this guest, other than a resync. One naming a subagent
   *  (`agent <id>: …`) is about the latest chat sent to it, one refusing
   *  agent control (`agent control …`) about the latest chat sent, one
   *  refusing to interrupt about a Stop: the phone is told it was not taken.
   *  Any other is dropped. */
  #onHostError(message: string): void {
    const until = STOP_REFUSED.exec(message)?.[1];
    if (until !== undefined) {
      this.#stopAt = undefined;
      this.#registration?.emit({
        t: "controlError",
        sessionId: this.#meta.id,
        action: "interrupt",
        code: "control-failed",
        message: `The session cannot be stopped until ${until}. Press Stop again then.`,
      });
      return;
    }
    let chat: ChatSent | undefined;
    let named = "";
    for (const [agentId, sent] of this.#chats) {
      const prefix = `agent ${agentId}: `;
      // The longest that fits: an id may itself hold ": ".
      if (message.startsWith(prefix) && prefix.length > named.length) {
        chat = sent;
        named = prefix;
      }
    }
    if (chat) {
      // omp names the failure as `String(err)`.
      const detail = message.slice(named.length).replace(/^Error: /, "");
      this.#chatRefused(
        chat,
        `The subagent did not take your message: ${detail}`,
      );
    } else if (this.#lastChat && message.startsWith(AGENT_CONTROL_REFUSED))
      this.#chatRefused(
        this.#lastChat,
        `The session did not take your message: ${message}`,
      );
  }

  /** omp did not take `chat`: tell the phone, once. */
  #chatRefused(chat: ChatSent, message: string): void {
    if (this.#chats.get(chat.agentId) === chat)
      this.#chats.delete(chat.agentId);
    if (this.#lastChat === chat) this.#lastChat = undefined;
    this.#chatFailed(chat.clientId, message);
  }

  /** Tell the phone its chat `clientId` did not reach the subagent. The
   *  chat's text stays out of it, as out of every log. */
  #chatFailed(clientId: string | undefined, message: string): void {
    this.#registration?.emit({
      t: "controlError",
      sessionId: this.#meta.id,
      action: "agentChat",
      code: "control-failed",
      message,
      ...(clientId === undefined ? {} : { clientId }),
    });
  }

  #forgetChats(): void {
    this.#chats.clear();
    this.#lastChat = undefined;
  }

  /**
   * The guest left the room (its socket closed, or the host shed it): what
   * it sent there may never have reached omp, so it goes again once the
   * guest is back. That is each reply omp has not ended (omp ends one it
   * took already when it comes again) and a Stop still within its hold (one
   * omp took already may end a run started since, as a held Stop may).
   * A chat that went out is not sent again: omp may have it already, and a
   * message doubled to a subagent is worse than a lost one. omp's error
   * about one it took still reaches the phone while the guest keeps its
   * connection (a shed guest rejoins on the same one).
   */
  #holdInDoubt(): void {
    const heldReplies = new Set<number>();
    let stopHeld = false;
    for (const { frame } of this.#held) {
      if (frame.t === "ui-response") heldReplies.add(frame.reqId);
      else if (frame.t === "abort") stopHeld = true;
    }
    for (const reply of this.#translator.unsettledReplies())
      if (!heldReplies.has(reply.reqId)) this.#hold(reply, HOLD_REPLY_MS);
    const stopLeft =
      this.#stopAt === undefined
        ? 0
        : this.#stopAt + HOLD_ABORT_MS - this.#now();
    if (stopLeft > 0 && !stopHeld) this.#hold({ t: "abort" }, stopLeft);
  }

  /** A held command waited too long for the guest: drop it, and tell the
   *  phone it never reached the session. */
  #expire(held: HeldCommand): void {
    const index = this.#held.indexOf(held);
    if (index < 0) return;
    this.#held.splice(index, 1);
    const { frame } = held;
    if (frame.t === "agent-cmd") {
      this.#chatFailed(held.clientId, CHAT_UNREACHABLE);
      return;
    }
    if (frame.t === "ui-response") this.#translator.answerLost(frame.reqId);
    const stop = frame.t === "abort";
    this.#registration?.emit({
      t: "controlError",
      sessionId: this.#meta.id,
      action: stop ? "interrupt" : "interactionReply",
      code: "control-failed",
      message: stop
        ? "Stop didn't reach the session: it was unreachable for 10 seconds. If it is still running, press Stop again."
        : "Your answer didn't reach the session: it was unreachable for a minute. Answer again once it is back.",
    });
  }

  /** The host shed this guest, which fell behind (omp 18.18.7+): it drops
   *  what the guest sends, answering each frame with another resync error,
   *  until the guest says `hello` again. */
  #onShed(): void {
    const guest = this.#guest;
    // During a rejoin these answer what went before its hello; a hello that
    // gets no welcome is said again when the wait ends.
    if (!guest || this.#cancelWelcome) return;
    this.#failTranscriptReplies(TRANSCRIPT_LOST);
    this.#holdInDoubt();
    this.#rejoin(guest);
    this.#onLost();
  }

  /** The host moved its active branch onto entries the translator never
   *  had: say `hello` again for the room's snapshot, which shows that
   *  branch whole. Outside the auto-rejoin budget, which is for a guest too
   *  slow for the room: a user who switches branches a few times in a row
   *  must not lose the room, and one move asks for one snapshot at most. */
  #resync(): void {
    const guest = this.#guest;
    if (!guest || !this.#open || this.#cancelWelcome) return;
    this.#holdInDoubt();
    this.#sayHelloAgain(guest);
    this.#onLost();
  }

  /** Say `hello` again within omp's auto-rejoin budget (pi-wire
   *  `takeAutoRejoin`, as omp's own guest does), and wait for the welcome.
   *  Past the budget, leave the room until it has room again: each rejoin
   *  costs the host a whole snapshot, and a guest too slow for the session
   *  is shed again after each. */
  #rejoin(guest: CollabGuest): void {
    const now = this.#now();
    if (takeAutoRejoin(this.#autoRejoins, now)) {
      this.#sayHelloAgain(guest);
      return;
    }
    this.#diagnostic({
      event: "collab_session_resync",
      sessionId: this.#meta.id,
      code: "deferred",
    });
    this.#guest = null;
    guest.stop();
    const oldest = this.#autoRejoins[0] ?? now;
    const delay = Math.max(this.#retryMs, oldest + AUTO_REJOIN_WINDOW_MS - now);
    // The reconnect's hello is a rejoin too: booked for when it is said.
    takeAutoRejoin(this.#autoRejoins, now + delay);
    this.#scheduleReconnect(delay);
  }

  #sayHelloAgain(guest: CollabGuest): void {
    this.#diagnostic({
      event: "collab_session_resync",
      sessionId: this.#meta.id,
      code: "rejoin",
    });
    this.#rejoining = true;
    guest.rejoin();
    this.#awaitWelcome(guest);
  }

  /** The guest said `hello`: say it again if no welcome comes. */
  #awaitWelcome(guest: CollabGuest): void {
    this.#cancelWelcome = this.#scheduler.setTimer(() => {
      this.#cancelWelcome = undefined;
      this.#joinFailed("no-welcome");
      this.#rejoin(guest);
    }, WELCOME_TIMEOUT_MS);
  }

  /** The welcome a `hello` waited for: the host counts the guest as joined. */
  #onWelcome(): void {
    this.#cancelWelcome?.();
    this.#cancelWelcome = undefined;
    this.#retryMs = RETRY_MS;
    this.#open = true;
    this.#joinedBefore = true;
    this.#goodbye = false;
    if (this.#cancelRelink) {
      this.#cancelRelink();
      this.#cancelRelink = undefined;
      this.#registration?.relinking(false);
    }
    if (this.#guest) this.#flushHeld(this.#guest);
    if (!this.#rejoining) return;
    this.#rejoining = false;
    this.#diagnostic({
      event: "collab_session_resync",
      sessionId: this.#meta.id,
      code: "rejoined",
    });
  }

  /** No guest is in the room any more. When none is back soon the phone is
   *  told: the session runs on, and nothing of it shows. Not for a room that
   *  said goodbye, which is over. */
  #onLost(): void {
    this.#open = false;
    if (!this.#joinedBefore || this.#goodbye || this.#cancelRelink) return;
    this.#cancelRelink = this.#scheduler.setTimer(
      () => this.#registration?.relinking(true),
      RELINK_AFTER_MS,
    );
  }

  /** Whether omp's error `message` refuses the `hello` that waits for its
   *  welcome. It is said again once the session it moves to may be there. A
   *  guest of another protocol version is never taken: the phone is told
   *  once, and nothing more is sent. */
  #helloRefused(message: string): boolean {
    const guest = this.#guest;
    if (!guest || !this.#cancelWelcome) return false;
    if (message.startsWith(HELLO_TOO_EARLY)) {
      this.#joinFailed("refused");
      this.#cancelWelcome();
      this.#cancelWelcome = this.#scheduler.setTimer(
        () => this.#sayHelloAgain(guest),
        this.#nextRetry(),
      );
      return true;
    }
    const version = HELLO_MISMATCH.exec(message)?.[1];
    if (version === undefined) return false;
    this.#joinFailed("protocol-mismatch");
    this.#cancelWelcome();
    this.#cancelWelcome = undefined;
    this.#guest = null;
    guest.stop();
    this.#emit(
      this.#translator.hostError(
        "collab-protocol-mismatch",
        Number(version) > COLLAB_PROTO
          ? "This conversation cannot be shown: its omp is newer than omp-remote on this machine. Update omp-remote there."
          : "This conversation cannot be shown: its omp is too old for omp-remote on this machine. Update omp, then start the session again.",
      ),
    );
    return true;
  }

  /** The room did not take the guest's first hello. */
  #joinFailed(code: "no-welcome" | "refused" | "protocol-mismatch"): void {
    if (this.#joinedBefore || this.#joinFailure === code) return;
    this.#joinFailure = code;
    this.#diagnostic({
      event: "collab_join_failed",
      sessionId: this.#meta.id,
      code,
    });
  }

  #onGuestClose(code: CollabCloseCode): void {
    this.#diagnostic({
      event: "collab_session_closed",
      sessionId: this.#meta.id,
      code,
    });
    this.#guest = null;
    this.#snapshot = [];
    this.#cancelWelcome?.();
    this.#cancelWelcome = undefined;
    this.#rejoining = false;
    this.#failTranscriptReplies(TRANSCRIPT_LOST);
    this.#holdInDoubt();
    this.#scheduleReconnect();
    this.#onLost();
  }

  /** Answer a phone's `agentTranscriptFetch`: read what the subagent's
   *  session file gained since the last fetch (a first one, its tail), then
   *  send its newest rows. Fetches of one agent run one after another, so
   *  each reads on from where the last stopped. */
  #fetchAgentTranscript(frame: AgentTranscriptFetchFrame): void {
    const { agentId } = frame;
    const transcript: AgentTranscript = this.#transcripts.get(agentId) ?? {
      translator: new CollabTranslator(this.#meta.id),
      offset: undefined,
      partial: false,
      file: undefined,
      rows: new Map(),
      older: false,
      reading: Promise.resolve(),
    };
    this.#transcripts.delete(agentId);
    this.#transcripts.set(agentId, transcript);
    for (const id of this.#transcripts.keys()) {
      if (this.#transcripts.size <= TRANSCRIPT_AGENTS_MAX) break;
      this.#transcripts.delete(id);
    }
    transcript.reading = transcript.reading
      .then(() => this.#readTranscript(agentId, transcript))
      .then(
        () => this.#answerTranscript(frame, transcript),
        (err: unknown) =>
          this.#answerTranscript(
            frame,
            transcript,
            err instanceof Error ? err.message : TRANSCRIPT_FAILED,
          ),
      );
  }

  /** Page the agent's session file from `transcript.offset` to its end,
   *  taking each whole line into its rows. A line still being written at the
   *  end is left for the next fetch; an entry too large for omp to send is
   *  skipped. A file omp rewrote is read anew from its tail. */
  async #readTranscript(
    agentId: string,
    transcript: AgentTranscript,
  ): Promise<void> {
    for (;;) {
      const from = transcript.offset;
      if (from === undefined) {
        // omp answers a read past the end with the file's size, as for its
        // own subagent viewer.
        const probe = await this.#requestTranscript(
          agentId,
          Number.MAX_SAFE_INTEGER,
        );
        transcript.file = probe.file;
        this.#startAtTail(transcript, probe.newSize);
        continue;
      }
      // A read on from a whole line names the file it came from and says it
      // is at a line's start: omp 19.4.8+ answers `text: ""`, `newSize: 0`
      // when that file was replaced or no line ends there any more. An
      // older omp ignores both.
      const atRecordStart = from > 0 && !transcript.partial;
      const page = await this.#requestTranscript(agentId, from, {
        file: transcript.file,
        atRecordStart,
      });
      if (
        page.text === "" &&
        page.newSize === 0 &&
        page.oversized === undefined &&
        (atRecordStart || (from > 0 && transcript.file !== undefined))
      ) {
        this.#startOver(transcript);
        continue;
      }
      if (page.file) transcript.file = page.file;
      if (page.oversized !== undefined) {
        // No line ends within what omp sends at once: move past that much of
        // the entry, then on to the line after it.
        transcript.offset = from + page.oversized;
        transcript.partial = true;
        continue;
      }
      if (page.newSize < from) {
        // Shorter than what was read: omp rewrote the file (all an omp
        // before 19.4.8 can tell). Read it anew.
        this.#startOver(transcript);
        transcript.file = page.file;
        this.#startAtTail(transcript, page.newSize);
        continue;
      }
      if (!this.#takePage(transcript, from, page)) return;
    }
  }

  /** omp rewrote the agent's file: forget what was read of it, and learn
   *  its size and identity again before reading its tail. */
  #startOver(transcript: AgentTranscript): void {
    transcript.translator = new CollabTranslator(this.#meta.id);
    transcript.rows.clear();
    transcript.offset = undefined;
    transcript.partial = false;
    transcript.file = undefined;
  }

  /** Read the file of `size` bytes from {@link TRANSCRIPT_TAIL_BYTES}
   *  before its end. The read starts a byte early: a line beginning just at
   *  the tail is then kept whole, past the newline before it. */
  #startAtTail(transcript: AgentTranscript, size: number): void {
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES - 1);
    transcript.offset = start;
    transcript.partial = start > 0;
    transcript.older = start > 0;
  }

  /** Take a page's whole lines into the transcript's rows, after the rest
   *  of a line it starts inside, and move the offset past them. False once
   *  the file's end is reached. */
  #takePage(
    transcript: AgentTranscript,
    from: number,
    { text, newSize }: TranscriptPage,
  ): boolean {
    if (text.length === 0) return false;
    const inside = transcript.partial;
    let body = text;
    if (inside) {
      const newline = text.indexOf("\n");
      if (newline < 0) {
        // Still inside that line, at the file's end: omp cuts every other
        // reply at a line's end.
        transcript.offset = newSize;
        return false;
      }
      body = text.slice(newline + 1);
      transcript.partial = false;
    }
    const end = body.lastIndexOf("\n") + 1;
    this.#takeLines(transcript, body.slice(0, end));
    if (end === body.length) {
      transcript.offset = newSize;
      return true;
    }
    // A line still being written at the file's end waits for the next fetch.
    // Counted from the end when the page began inside a line, whose skipped
    // bytes may decode to another length.
    transcript.offset = inside
      ? newSize - Buffer.byteLength(body.slice(end), "utf8")
      : from + Buffer.byteLength(body.slice(0, end), "utf8");
    return false;
  }

  /** Take whole session-file lines into the transcript's rows, keeping the
   *  newest {@link AGENT_TRANSCRIPT_MAX_ROWS}. A line that is not an entry
   *  shows nothing. */
  #takeLines(transcript: AgentTranscript, lines: string): void {
    const entries: CollabSessionEntry[] = [];
    for (const line of lines.split("\n")) {
      if (line.trim().length === 0) continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = CollabSessionEntrySchema.safeParse(json);
      if (entry.success) entries.push(entry.data);
    }
    const { rows } = transcript;
    for (const row of transcript.translator.transcriptRows(entries, true))
      rows.set(transcriptRowKey(row), row);
    for (const key of rows.keys()) {
      if (rows.size <= AGENT_TRANSCRIPT_MAX_ROWS) break;
      rows.delete(key);
      transcript.older = true;
    }
  }

  /** Ask omp for the agent's session file from `fromByte`, on from the
   *  `file` an earlier reply named, at a line's start when `atRecordStart`;
   *  rejects on omp's error, on no reply within {@link TRANSCRIPT_REPLY_MS},
   *  and when the guest is not in the room or leaves it first. */
  #requestTranscript(
    agentId: string,
    fromByte: number,
    on: { file?: TranscriptFileIdentity; atRecordStart?: boolean } = {},
  ): Promise<TranscriptPage> {
    const guest = this.#guest;
    if (!guest || !this.#open)
      return Promise.reject(new Error(TRANSCRIPT_UNREACHABLE));
    const reqId = ++this.#transcriptReqId;
    const { promise, resolve, reject } =
      Promise.withResolvers<TranscriptPage>();
    const cancel = this.#scheduler.setTimer(
      () => settle(new Error(TRANSCRIPT_TIMEOUT)),
      TRANSCRIPT_REPLY_MS,
    );
    const settle = (reply: TranscriptPage | Error): void => {
      cancel();
      this.#transcriptReplies.delete(reqId);
      if (reply instanceof Error) reject(reply);
      else resolve(reply);
    };
    this.#transcriptReplies.set(reqId, settle);
    guest.send({
      t: "fetch-transcript",
      reqId,
      agentId,
      fromByte,
      ...(on.atRecordStart ? { atRecordStart: true } : {}),
      ...(on.file ? { file: on.file } : {}),
    });
    return promise;
  }

  /** The guest left the room: no request it sent will be answered. */
  #failTranscriptReplies(message: string): void {
    for (const settle of [...this.#transcriptReplies.values()])
      settle(new Error(message));
  }

  /** Send the phone the transcript's newest rows within
   *  {@link TRANSCRIPT_PAGE_CHARS} of JSON (the newest always), every call
   *  settled: one without its result yet runs on while its agent does, and
   *  was cut off otherwise. With `error`, no rows. */
  #answerTranscript(
    { sessionId, agentId, reqId }: AgentTranscriptFetchFrame,
    transcript: AgentTranscript,
    error?: string,
  ): void {
    if (error !== undefined) {
      this.#registration?.answer({
        t: "agentTranscript",
        sessionId,
        agentId,
        reqId,
        frames: [],
        older: false,
        error: error || TRANSCRIPT_FAILED,
      });
      return;
    }
    const running = this.#translator.agentStatus(agentId) === "running";
    const status = running ? "running" : TOOL_INTERRUPTED;
    // The error an agent that no longer runs ended on is final.
    for (const row of transcript.translator.transcriptRows([], running))
      transcript.rows.set(transcriptRowKey(row), row);
    const frames = [...transcript.rows.values()].map((row) =>
      row.t === "tool" && row.phase !== "end"
        ? { ...row, phase: "end" as const, status }
        : row,
    );
    let start = frames.length;
    let chars = 0;
    while (start > 0) {
      const size = JSON.stringify(frames[start - 1]).length;
      if (start < frames.length && chars + size > TRANSCRIPT_PAGE_CHARS) break;
      chars += size;
      start--;
    }
    this.#registration?.answer({
      t: "agentTranscript",
      sessionId,
      agentId,
      reqId,
      frames: frames.slice(start),
      older: transcript.older || start > 0,
    });
  }

  async #startGuest(): Promise<void> {
    if (this.#stopped) return;
    const guest = new CollabGuest({
      link: this.#link,
      name: this.#name,
      socketFactory: this.#socketFactory,
      scheduler: this.#scheduler,
    });
    this.#guest = guest;
    guest.onFrame = (raw) => this.#onHostFrame(raw);
    guest.onOpen = () => {
      // A new connection: omp answers a chat on the one it came on.
      this.#forgetChats();
      this.#diagnostic({
        event: "collab_session_opened",
        sessionId: this.#meta.id,
      });
      this.#awaitWelcome(guest);
    };
    guest.onClose = (code) => this.#onGuestClose(code);
    await guest.start();
  }

  /** The wait before the next try; each is twice the last. */
  #nextRetry(): number {
    const delay = this.#retryMs;
    this.#retryMs = Math.min(delay * 2, RETRY_MAX_MS);
    return delay;
  }

  #scheduleReconnect(delay = this.#nextRetry()): void {
    if (this.#stopped || this.#cancelReconnect) return;
    this.#cancelReconnect = this.#scheduler.setTimer(() => {
      this.#cancelReconnect = undefined;
      void this.#startGuest();
    }, delay);
  }
}
