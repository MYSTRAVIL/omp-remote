import {
  type ClientMessage,
  type DownlinkCommand,
  NOTICE_DETAIL_MAX,
  NOTICE_ENVELOPE_MAX,
  NOTICE_TITLE_MAX,
  type NoticeReason,
  type NotifyNotice,
  type Scheduler,
  type SessionMeta,
  clipNoticeText,
  defaultScheduler,
  displayTitle,
  isControlFrame,
  sealNotice,
} from "@omp-remote/protocol";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";
import { hostIdleMs } from "./host-idle";
import type { NotifyPolicySource } from "./notify-policy";
import type {
  NotifierStateStore,
  StoredNeed,
  StoredNotice,
} from "./notify-state";

/** Shortest wait before looking again whether the user has been away long enough. */
const RECHECK_MIN_MS = 1_000;
/** How long a session the previous run left has to be listed again (its
 *  bridge or Collab room reconnecting) before it is taken as gone. */
const RESTORE_GRACE_MS = 120_000;
/** The least the desk must have been idle for a phone command to mean the
 *  user is on the phone: the app also runs in a browser at the desk, where
 *  the click that sends a command is desk input. */
const PHONE_USE_MIN_IDLE_MS = 10_000;

/** What a session waits on until the user answers it. */
interface Need {
  reason: NoticeReason;
  /** The notice's line: the last reply, the question, or the tool. */
  detail: string;
  /** The interaction it came from: that interaction's end, or the phone's
   *  reply to it, answers it. `undefined` for an attention. */
  interactionId: string | undefined;
  /** When its wait began (the frame's `at`), when known: a message stamped
   *  no later came before it (history a rejoin re-sends) and answers nothing. */
  at: number | undefined;
  /** Restored from the previous run with an interaction that omp has not
   *  asked again yet: held back until it is, dropped at the restore grace
   *  (it was answered at the desk while the host-agent was down). */
  awaitingResend: boolean;
  /** The user was away long enough (or their presence is unknown): the phone
   *  shows it until it is answered. */
  released: boolean;
  /** Its wait while the user was present has been reported. */
  deferReported: boolean;
  /** Released, it then had the user's eyes: the phone had its session on
   *  screen (`noticeSeen`), which closed its notice there. The phone is sent
   *  nothing more for it, not even a clear. */
  seen: boolean;
}

/** What the notifier knows of one session. */
interface Tracked {
  title: string;
  project: string;
  /** The latest assistant reply: an idle notice's line. */
  lastReply: string;
  /** Whether its agent loop runs, per its latest state; `undefined` before one. */
  streaming: boolean | undefined;
  /** The tool started last and not ended since: the one a native approval
   *  (an `attention` that names no tool) holds. */
  runningTool: { callId: string; name: string } | undefined;
  need: Need | undefined;
  /** The need whose notice the devices were last sent; `undefined` when they
   *  were sent none, or a clear since, or every device closed it
   *  (`noticeSeen`). */
  shown: Need | undefined;
  /** The devices that closed the `shown` notice themselves (`noticeSeen`):
   *  the clear for it goes to the others only. Kept in memory: after a
   *  restart that clear goes to every device. */
  closedBy: ReadonlySet<string>;
  /** It left the session list (or said `bye`); kept only until the phone has
   *  been told to close its notice. */
  gone: boolean;
  /** Left by the previous run and not listed by this one yet: a list that
   *  omits it does not end it until {@link RESTORE_GRACE_MS} has passed. */
  restored: boolean;
  /** Left by the previous run, no `state` seen for it since: the tool frames
   *  before one are its bridge's backfill, which answers nothing. */
  backfilling: boolean;
  /** The `at` of the latest idle wait seen: a snapshot re-stating it on a
   *  rejoin is the same wait, which may have been answered or seen. */
  idleAt: number | undefined;
}

/** A device the notices go to: its tag, and the key that seals its copy
 *  (`notifyKey(keys.tx)`; the device derives it from its `rx`). */
export interface NoticeTarget {
  device: string;
  key: Uint8Array;
}

/** One device's copy of a notice: a serialized `NotifyEnvelope` sealed with
 *  that device's key. */
export interface NoticePush {
  device: string;
  notice: string;
}

export interface NotifierConfig {
  /** This machine: every envelope names it, and its seal is bound to it. */
  machineId: string;
  /** The devices to push to, read at each delivery: every device the
   *  pairing store trusts. None means nothing to push. */
  targets: () => readonly NoticeTarget[];
  /** Hand each device's copy of one notice to the aggregator as a push;
   *  `false` when the link is down (the notifier sends it again on
   *  `resume`). */
  send: (pushes: readonly NoticePush[]) => boolean;
  /** How long the user must be away before a push. */
  policy: NotifyPolicySource;
  /** Milliseconds since this machine's last keyboard or mouse input, `null`
   *  when unknown; defaults to {@link hostIdleMs}. */
  idleMs?: () => number | null;
  /** Timer source for the presence re-check; injected in tests. */
  scheduler?: Scheduler;
  diagnostic?: AgentDiagnosticSink;
  /** Where what the devices were sent outlives a host-agent restart; without
   *  it the notifier starts empty each run. */
  state?: NotifierStateStore;
}

const NO_DEVICES: ReadonlySet<string> = new Set();

/**
 * Decides when the paired devices get a push, from the same feed the uplink
 * relays. A session needs the user when it settles idle (`attention` idle: the
 * notice shows its last reply), asks a question (`interaction` ask: the first
 * question) or waits on an approval (`interaction` approval or `attention`
 * approval: the tool). Each session holds one need, the latest; a repeat of the
 * same need changes nothing, and neither does settling idle while a question
 * or approval is still open.
 *
 * A need is pushed once the user has been away from this machine for the
 * policy's `awaySec` (no keyboard or mouse input), at once when that is `0` or
 * presence is unknown. While the user is present it waits, and is looked at
 * again when they could first have been away long enough. It ends when it is
 * answered: a user message, the agent loop starting again, the interaction
 * ending or a device replying to it, the agent moving on past a question or
 * approval, or the session going away. A need that ends before it was pushed
 * is dropped; one that was pushed is followed by a `clear` notice for its
 * session, which closes the devices' notification, except on a device that
 * closed it first: it says so (`noticeSeen`) when the user has the session on
 * screen there, and the clear then goes to the other devices only. A clear
 * for a notification already gone would be a push that shows nothing, which
 * Chromium answers, once the site's small budget for those is spent, with a
 * notification of its own that names no session.
 *
 * Every notice goes to every device, each copy sealed under that device's
 * notify key, in the order decided; the aggregator only carries the opaque
 * envelopes. What the link could not carry while down is sent on `resume`.
 *
 * With a `state` store, every session's need and what the devices were sent
 * are saved as they change and taken up again by the next run: a notice pushed
 * before a restart is cleared once answered, and a need still held back is
 * pushed once the user has been away long enough. The next run's feed starts
 * with history (the bridges' backfill, a Collab room's snapshot): a message
 * stamped before the run began answers nothing, and neither do a restored
 * session's tool frames before its first `state`, nor an idle wait a
 * snapshot restores (`restored`) from before the run. A restored session that
 * is not listed again within {@link RESTORE_GRACE_MS} is taken as gone, and a
 * restored question or approval omp does not ask again within it as answered
 * at the desk; until it is asked again it is not pushed.
 *
 * A Collab guest rejoin re-sends the snapshot during a run too: a message
 * stamped no later than the wait it would answer is history, and an idle
 * wait whose `at` is not newer than the last one seen is that same wait.
 *
 * Two things say where the user is better than the away time does. A wait
 * they had in front of them at the desk (`deskSeen`, from the terminal's
 * focus) is never pushed, and its notice is cleared if it was. And a command
 * from a device while the desk is idle means they are on that device: until
 * the desk is used again, every need is pushed at once.
 */
export class Notifier {
  readonly #cfg: NotifierConfig;
  readonly #idleMs: () => number | null;
  readonly #scheduler: Scheduler;
  readonly #diagnostic: AgentDiagnosticSink;
  readonly #sessions = new Map<string, Tracked>();
  /** Sessions whose delivery waits on the chain; each has at most one. */
  readonly #queued = new Set<string>();
  /** Deliveries, run one at a time in the order they were decided. */
  #chain: Promise<void> = Promise.resolve();
  #cancelRecheck: (() => void) | undefined;
  #cancelRestoreGrace: (() => void) | undefined;
  #unsubscribePolicy: (() => void) | undefined;
  /** When this notifier began: a wait named by an earlier time began under a
   *  previous host-agent run, which already decided whether to push it. */
  readonly #startedAt: number;
  /** When the phone last sent a command with the desk idle; `undefined`
   *  before one, and once the desk was used again. */
  #phoneUsedAt: number | undefined;

  constructor(cfg: NotifierConfig) {
    this.#cfg = cfg;
    this.#startedAt = Date.now();
    this.#idleMs = cfg.idleMs ?? hostIdleMs;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
    this.#diagnostic = cfg.diagnostic ?? noAgentDiagnostic;
    for (const stored of cfg.state?.restored ?? []) this.#restore(stored);
  }

  /** Follow the policy: a changed away time re-checks the waiting needs. The
   *  previous run's needs still held back are looked at now, its sessions
   *  not listed again within the grace taken as gone, and its interactions
   *  not asked again within it taken as answered. */
  start(): void {
    this.#unsubscribePolicy ??= this.#cfg.policy.onChange(() =>
      this.#evaluate(),
    );
    let restored = false;
    for (const track of this.#sessions.values())
      if (track.restored || track.need?.awaitingResend) restored = true;
    if (restored && this.#cancelRestoreGrace === undefined)
      this.#cancelRestoreGrace = this.#scheduler.setTimer(() => {
        this.#cancelRestoreGrace = undefined;
        for (const [sessionId, track] of this.#sessions)
          if (track.restored && !track.gone) this.#leave(sessionId, track);
          else if (track.need?.awaitingResend) this.#answer(sessionId, track);
      }, RESTORE_GRACE_MS);
    this.#evaluate();
  }

  /** Stop following the policy and forget every session. */
  stop(): void {
    this.#unsubscribePolicy?.();
    this.#unsubscribePolicy = undefined;
    this.#cancelRecheck?.();
    this.#cancelRecheck = undefined;
    this.#cancelRestoreGrace?.();
    this.#cancelRestoreGrace = undefined;
    this.#sessions.clear();
    this.#queued.clear();
  }

  /** One frame of the live feed (never a replay). */
  observe(msg: ClientMessage): void {
    switch (msg.t) {
      case "sessions":
        this.#list(msg.sessions);
        return;
      case "state": {
        const track = this.#track(msg.sessionId);
        if (msg.title.length > 0) track.title = msg.title;
        const resumed = msg.streaming && track.streaming === false;
        track.streaming = msg.streaming;
        track.backfilling = false;
        // Its loop runs again: someone gave it input.
        if (resumed) this.#answer(msg.sessionId, track);
        return;
      }
      case "msg": {
        const track = this.#track(msg.sessionId);
        // Written before this run began, or before the wait it would answer:
        // history (a backfill, a snapshot), which answers nothing.
        const history =
          msg.at !== undefined &&
          (msg.at < this.#startedAt ||
            (track.need?.at !== undefined && msg.at <= track.need.at));
        if (msg.role === "user") {
          if (!history) this.#answer(msg.sessionId, track);
        } else if (msg.role === "assistant") {
          // A tool-call-only message has no text: the last words stay.
          if (msg.text.length > 0) track.lastReply = msg.text;
          // The agent speaks again: what it asked or waited on was settled.
          if (
            !history &&
            track.need !== undefined &&
            track.need.reason !== "idle"
          )
            this.#answer(msg.sessionId, track);
        }
        return;
      }
      case "tool": {
        const track = this.#track(msg.sessionId);
        if (msg.phase === "start")
          track.runningTool = { callId: msg.callId, name: msg.name };
        else if (
          msg.phase === "end" &&
          track.runningTool?.callId === msg.callId
        )
          track.runningTool = undefined;
        // A native approval never ends of its own: the tools moving on settle
        // it, but not the backfill a restored session's bridge sends first.
        if (
          !track.backfilling &&
          track.need?.reason === "approval" &&
          track.need.interactionId === undefined
        )
          this.#answer(msg.sessionId, track);
        return;
      }
      case "attention": {
        const track = this.#track(msg.sessionId);
        if (msg.reason === "idle") {
          // Settled: the next run of its loop is the user's answer.
          track.streaming = false;
          if (msg.at !== undefined) {
            // A wait a snapshot restored from before this host-agent run:
            // the previous run decided whether to push it.
            const decided = msg.restored === true && msg.at < this.#startedAt;
            // The wait a rejoin's snapshot re-states: raised already, and
            // maybe answered or seen since.
            const known = track.idleAt !== undefined && msg.at <= track.idleAt;
            if (!known) track.idleAt = msg.at;
            if (decided || known) return;
          }
          // A loop can end with its question still open (omp's plan review
          // opens as the loop ends): the user is asked, not told it finished.
          if (
            track.need?.interactionId !== undefined &&
            !track.need.awaitingResend
          )
            return;
          this.#raise(
            msg.sessionId,
            track,
            "idle",
            track.lastReply,
            undefined,
            msg.at,
          );
        } else
          this.#raise(
            msg.sessionId,
            track,
            "approval",
            track.runningTool?.name ?? "",
            undefined,
            msg.at,
          );
        return;
      }
      case "interaction": {
        const track = this.#track(msg.sessionId);
        const { payload } = msg;
        if (payload.kind === "ask")
          this.#raise(
            msg.sessionId,
            track,
            "question",
            payload.questions[0]?.question ?? "",
            msg.id,
            msg.at,
          );
        else
          this.#raise(
            msg.sessionId,
            track,
            "approval",
            payload.reason
              ? `${payload.tool}: ${payload.reason}`
              : payload.tool,
            msg.id,
            msg.at,
          );
        return;
      }
      case "interactionEnd": {
        const track = this.#sessions.get(msg.sessionId);
        if (track !== undefined && track.need?.interactionId === msg.id)
          this.#answer(msg.sessionId, track);
        return;
      }
      case "deskSeen": {
        const track = this.#sessions.get(msg.sessionId);
        if (track !== undefined) this.#seenAtDesk(msg.sessionId, track);
        return;
      }
      case "bye": {
        const track = this.#sessions.get(msg.sessionId);
        if (track !== undefined) this.#leave(msg.sessionId, track);
        return;
      }
      default:
        return;
    }
  }

  /** A command from the device tagged `fromDevice`: a reply answers the
   *  interaction it names, `noticeSeen` says that device closed the session's
   *  notice, and a control says the user is on that device. */
  command(frame: DownlinkCommand, fromDevice: string): void {
    // Only what the user does by hand: the app sends the rest of its own
    // accord (its policy on connect, `noticeSeen` for a session left open).
    if (isControlFrame(frame)) this.#phoneUsed();
    if (frame.t === "noticeSeen") {
      this.#seen(frame.sessionId, fromDevice);
      return;
    }
    if (frame.t !== "interactionReply") return;
    const track = this.#sessions.get(frame.sessionId);
    if (track !== undefined && track.need?.interactionId === frame.id)
      this.#answer(frame.sessionId, track);
  }

  /** The link is up again: send what it could not carry while down. */
  resume(): void {
    for (const [sessionId, track] of this.#sessions)
      this.#sync(sessionId, track);
  }

  /** Resolves once every delivery decided so far has run. */
  async settled(): Promise<void> {
    await this.#chain;
  }

  #track(sessionId: string): Tracked {
    let track = this.#sessions.get(sessionId);
    if (track === undefined) {
      track = {
        title: "",
        project: "",
        lastReply: "",
        streaming: undefined,
        runningTool: undefined,
        need: undefined,
        shown: undefined,
        closedBy: NO_DEVICES,
        gone: false,
        restored: false,
        backfilling: false,
        idleAt: undefined,
      };
      this.#sessions.set(sessionId, track);
    }
    return track;
  }

  /** A new session list: take titles and projects, and let go of every
   *  session no longer on it. */
  #list(sessions: readonly SessionMeta[]): void {
    const listed = new Set<string>();
    for (const meta of sessions) {
      listed.add(meta.id);
      const track = this.#track(meta.id);
      track.gone = false;
      track.restored = false;
      if (meta.title.length > 0) track.title = meta.title;
      track.project = meta.project;
    }
    // A session the previous run left may not have reconnected yet.
    for (const [sessionId, track] of this.#sessions)
      if (!listed.has(sessionId) && !track.gone && !track.restored)
        this.#leave(sessionId, track);
  }

  /** Take up one session as the previous run left it. */
  #restore(stored: StoredNotice): void {
    const need = stored.need === undefined ? undefined : needFrom(stored.need);
    const shown =
      stored.shown === "need"
        ? need
        : stored.shown === undefined
          ? undefined
          : needFrom(stored.shown);
    this.#sessions.set(stored.sessionId, {
      title: stored.title,
      project: stored.project,
      lastReply: "",
      // A session left idle is answered by its loop running again.
      streaming: need?.reason === "idle" ? false : undefined,
      runningTool: undefined,
      need,
      shown,
      closedBy: NO_DEVICES,
      gone: stored.gone,
      restored: !stored.gone,
      backfilling: !stored.gone,
      idleAt: undefined,
    });
  }

  /** Save, for the next run, every session that waits on the user or whose
   *  notice the phone may still show. */
  #persist(): void {
    const state = this.#cfg.state;
    if (state === undefined) return;
    const notices: StoredNotice[] = [];
    for (const [sessionId, track] of this.#sessions) {
      if (track.need === undefined && track.shown === undefined) continue;
      notices.push({
        sessionId,
        title: track.title,
        project: track.project,
        need: track.need && storedNeed(track.need),
        shown:
          track.shown === undefined
            ? undefined
            : track.shown === track.need
              ? "need"
              : storedNeed(track.shown),
        gone: track.gone,
      });
    }
    state.save(notices);
  }

  #raise(
    sessionId: string,
    track: Tracked,
    reason: NoticeReason,
    detail: string,
    interactionId: string | undefined,
    at: number | undefined,
  ): void {
    if (track.gone) return;
    const current = track.need;
    if (
      current !== undefined &&
      current.reason === reason &&
      current.detail === detail &&
      current.interactionId === interactionId
    ) {
      // A restored interaction omp asks again: it still waits on the user.
      if (current.awaitingResend) {
        current.awaitingResend = false;
        current.at = at;
        this.#evaluate();
      }
      return;
    }
    track.need = {
      reason,
      detail,
      interactionId,
      at,
      awaitingResend: false,
      released: false,
      deferReported: false,
      seen: false,
    };
    this.#evaluate();
    // Still held, it replaces a shown need: that stale notice is cleared.
    this.#sync(sessionId, track);
  }

  #answer(sessionId: string, track: Tracked): void {
    if (track.need === undefined) return;
    track.need = undefined;
    this.#sync(sessionId, track);
  }

  #leave(sessionId: string, track: Tracked): void {
    track.gone = true;
    track.need = undefined;
    this.#sync(sessionId, track);
  }

  /**
   * The device tagged `device` had the session on screen, which closed its
   * notice there: no clear is left to push to it, and the need, once
   * released, would only show the user what they saw. The other devices
   * still show the notice, so they are sent the clear; with no other device,
   * nothing is left to send. A need still held is pushed once released: no
   * device was sent anything for it yet.
   */
  #seen(sessionId: string, device: string): void {
    const track = this.#sessions.get(sessionId);
    if (track === undefined) return;
    const wanted = this.#wanted(track);
    if (track.shown === undefined && wanted === undefined) return;
    if (wanted !== undefined) wanted.seen = true;
    if (track.shown !== undefined) {
      const closedBy = new Set(track.closedBy).add(device);
      if (this.#cfg.targets().some((t) => !closedBy.has(t.device)))
        track.closedBy = closedBy;
      else {
        track.shown = undefined;
        track.closedBy = NO_DEVICES;
      }
    }
    this.#diagnostic({ event: "notify_push_seen", sessionId, device });
    this.#sync(sessionId, track);
  }

  /**
   * The user had the session's wait in front of them at the desk: its need
   * is never pushed, and a notice already on the phone is cleared (the phone
   * still shows it, unlike one it closed itself).
   */
  #seenAtDesk(sessionId: string, track: Tracked): void {
    const need = track.need;
    if (need === undefined || need.seen) return;
    need.seen = true;
    this.#diagnostic({
      event: "notify_push_desk_seen",
      sessionId,
      reason: need.reason,
    });
    this.#sync(sessionId, track);
  }

  /** The phone sent a command: with the desk idle, the user is on the phone,
   *  and the needs held for the away time are pushed now. */
  #phoneUsed(): void {
    const idle = this.#idleMs();
    if (idle === null || idle < PHONE_USE_MIN_IDLE_MS) return;
    this.#phoneUsedAt = Date.now();
    this.#evaluate();
  }

  /** Whether the user is on the phone: it sent a command and the desk has
   *  had no input since. */
  #onPhone(idle: number | null): boolean {
    if (this.#phoneUsedAt === undefined || idle === null) return false;
    if (idle > Date.now() - this.#phoneUsedAt) return true;
    this.#phoneUsedAt = undefined;
    return false;
  }

  /**
   * Release the needs held while the user was present, once they have been
   * away long enough (or presence is unknown, or the policy pushes always,
   * or they are on the phone). Otherwise look again when they could first
   * have been: idle time only grows while the user stays away. A need seen
   * at the desk is not held: it is never pushed.
   */
  #evaluate(): void {
    this.#cancelRecheck?.();
    this.#cancelRecheck = undefined;
    // Held back until the user is away; a restored interaction omp has yet
    // to ask again waits for that first.
    let held = false;
    for (const { need } of this.#sessions.values())
      if (
        need !== undefined &&
        !need.released &&
        !need.awaitingResend &&
        !need.seen
      )
        held = true;
    if (!held) return;
    const awaySec = this.#cfg.policy.awaySec;
    const idle = this.#idleMs();
    // How much longer the user must stay away: nothing when presence is
    // unknown or the policy pushes always.
    const remaining =
      idle === null || this.#onPhone(idle) ? 0 : awaySec * 1000 - idle;
    const away = remaining <= 0;
    for (const [sessionId, track] of this.#sessions) {
      const need = track.need;
      if (
        need === undefined ||
        need.released ||
        need.awaitingResend ||
        need.seen
      )
        continue;
      if (away) {
        need.released = true;
        this.#sync(sessionId, track);
      } else if (!need.deferReported) {
        need.deferReported = true;
        this.#diagnostic({
          event: "notify_push_deferred",
          sessionId,
          reason: need.reason,
          code: "user-present",
          awaySec,
        });
      }
    }
    if (away) return;
    this.#cancelRecheck = this.#scheduler.setTimer(
      () => {
        this.#cancelRecheck = undefined;
        this.#evaluate();
      },
      Math.max(remaining, RECHECK_MIN_MS),
    );
  }

  /** What the phone should show for the session: its need once released,
   *  unless the phone has had the session on screen since. */
  #wanted(track: Tracked): Need | undefined {
    return track.need?.released && !track.need.seen ? track.need : undefined;
  }

  /** Queue a delivery when the phone shows something other than what it
   *  should; forget a gone session once it shows nothing. Every change to a
   *  need passes here, so the state is saved here too. */
  #sync(sessionId: string, track: Tracked): void {
    if (this.#wanted(track) !== track.shown) this.#schedule(sessionId);
    else if (track.gone) this.#sessions.delete(sessionId);
    this.#persist();
  }

  #schedule(sessionId: string): void {
    if (this.#queued.has(sessionId)) return;
    this.#queued.add(sessionId);
    this.#chain = this.#chain.then(() => {
      this.#queued.delete(sessionId);
      return this.#deliver(sessionId);
    });
  }

  /** Bring the devices in line with the session: the need to show, else a
   *  clear to every device that did not close the notice itself. */
  async #deliver(sessionId: string): Promise<void> {
    const track = this.#sessions.get(sessionId);
    if (track === undefined) return;
    const wanted = this.#wanted(track);
    const shown = track.shown;
    const closedBy = track.closedBy;
    if (wanted === shown) return;
    const notice: NotifyNotice = wanted
      ? {
          kind: "attention",
          sessionId,
          reason: wanted.reason,
          title: clipNoticeText(displayTitle(track.title), NOTICE_TITLE_MAX),
          project: clipNoticeText(
            displayTitle(track.project),
            NOTICE_TITLE_MAX,
          ),
          detail: clipNoticeText(
            displayTitle(wanted.detail),
            NOTICE_DETAIL_MAX,
          ),
        }
      : { kind: "clear", sessionId };
    // A new notice replaces the old one on every device, a clear goes only
    // where the notice still shows.
    const targets = this.#cfg
      .targets()
      .filter((t) => wanted !== undefined || !closedBy.has(t.device));
    let pushes: NoticePush[] | undefined;
    try {
      pushes = await this.#seal(notice, targets);
    } catch {
      this.#diagnostic({
        event: "notify_push_failed",
        sessionId,
        code: "seal-failed",
      });
      return;
    }
    // It changed while sealing: the change queued a delivery of its own, or
    // left the devices nothing to be sent (they closed the notice themselves).
    if (
      this.#sessions.get(sessionId) !== track ||
      this.#wanted(track) !== wanted ||
      track.shown !== shown ||
      track.closedBy !== closedBy
    )
      return;
    if (pushes === undefined) {
      // Nothing shorter can be sent: give it up rather than retry forever.
      this.#diagnostic({
        event: "notify_push_failed",
        sessionId,
        code: "too-large",
      });
    }
    // With no device to push to there is nothing to send, nor owed later.
    else if (pushes.length > 0) {
      if (!this.#cfg.send(pushes)) return;
      const devices = pushes.map((push) => push.device);
      if (wanted)
        this.#diagnostic({
          event: "notify_push_sent",
          sessionId,
          reason: wanted.reason,
          devices,
        });
      else
        this.#diagnostic({ event: "notify_push_cleared", sessionId, devices });
    }
    track.shown = wanted;
    track.closedBy = NO_DEVICES;
    if (track.gone && wanted === undefined) this.#sessions.delete(sessionId);
    this.#persist();
  }

  /** The notice sealed for each of `targets`, cut down until every device's
   *  envelope fits a push payload; `undefined` when even the barest does not. */
  async #seal(
    notice: NotifyNotice,
    targets: readonly NoticeTarget[],
  ): Promise<NoticePush[] | undefined> {
    const attempts: NotifyNotice[] =
      notice.kind === "attention"
        ? [
            notice,
            { ...notice, detail: "" },
            { ...notice, detail: "", title: "", project: "" },
          ]
        : [notice];
    for (const attempt of attempts) {
      const pushes: NoticePush[] = [];
      for (const { device, key } of targets) {
        const envelope = JSON.stringify(
          await sealNotice(key, this.#cfg.machineId, attempt),
        );
        if (envelope.length > NOTICE_ENVELOPE_MAX) break;
        pushes.push({ device, notice: envelope });
      }
      if (pushes.length === targets.length) return pushes;
    }
    return undefined;
  }
}

function needFrom(stored: StoredNeed): Need {
  return {
    reason: stored.reason,
    detail: stored.detail,
    interactionId: stored.interactionId,
    at: undefined,
    awaitingResend: stored.interactionId !== undefined,
    released: stored.released,
    deferReported: false,
    seen: stored.seen,
  };
}

function storedNeed(need: Need): StoredNeed {
  return {
    reason: need.reason,
    detail: need.detail,
    interactionId: need.interactionId,
    released: need.released,
    seen: need.seen,
  };
}
