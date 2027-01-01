import type {
  BranchLeafFrame,
  CancelJobFrame,
  CatalogModel,
  CatalogRole,
  ControlErrorFrame,
  Frame,
  HeldPrompt,
  InteractionFrame,
  InteractionPayload,
  InteractionResponse,
  JobEnd,
  JobRow,
  MediaChunkFrame,
  MediaInitFrame,
  ModesFrame,
  PromptCache,
  RenameSessionFrame,
  ResourceChunkFrame,
  ResourceInitFrame,
  RewindCancelFrame,
  RewindToFrame,
  SessionBusy,
  SessionCommand,
  SessionMeta,
  SessionTreeFrame,
  SetModeFrame,
  TreeFetchFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import {
  IpcAuthError,
  type IpcAuthFailureCode,
  type IpcConn,
  connectIpc as defaultConnect,
} from "@omp-remote/protocol/ipc";
import {
  type BridgeDiagnosticSink,
  type PromptDispatchRoute,
  type PromptMode,
  noBridgeDiagnostic,
} from "./diagnostics";
import type { TranscriptRow } from "./history";
import type { ResourceErrorCode } from "./resource-assembler";

/** A phone's prompt as the host-agent hands it over. */
export type PhonePrompt = Extract<Frame, { t: "prompt" }>;

export interface SessionBridgeOptions {
  /** Reads the IPC token for each dial: the per-install `ipc-token` file can
   *  be rewritten while the session runs, and a host-agent restarted since
   *  proves only the new one. Proven to (and by) the host-agent; never sent.
   *  A read that fails is retried like a failed connect. */
  token: () => Promise<string>;
  path: string;
  meta: SessionMeta;
  /** The session's title now, for the hello of each (re)connect, so a
   *  rename since the bridge attached is not undone by a reconnect;
   *  `meta.title` while it is empty. Must not throw. */
  title?: () => string;
  /** Connect and mutually authenticate; rejects with `IpcAuthError` when the
   *  endpoint cannot prove the token. */
  connect?: typeof defaultConnect;
  /** Supplemental mode-aware prompt channel used while Collab owns the feed. */
  role?: "prompt-control";
  /** Injectable for tests: a deterministic manual scheduler (no wall-clock timers). */
  scheduler?: ReconnectScheduler;
  /** Clock for how long a connection lasted, epoch ms; injectable for tests. */
  now?: () => number;
  /** Privacy-safe operational diagnostics. */
  diagnostic?: BridgeDiagnosticSink;
  /** Capabilities beyond {@link BRIDGE_CAPABILITIES}, for what this session's
   *  omp offers (`cancelJob` needs `ctx.cancelAsyncJob`, omp 19.3+; `rewind`
   *  needs what `rewindSession` finds). */
  extraCapabilities?: readonly string[];
  /** The phone prompts omp was handed, reported on every (re)connect right
   *  after the hello, ahead of the messages omp made of them
   *  (`PromptsHeldFrame`). Must not throw. */
  held?: () => HeldPrompt[];
  /**
   * Rows sent on every (re)connect right after the hello, before the frames
   * queued while the agent was unreachable: the session's recent transcript,
   * which an agent that restarted (or dropped this connection) no longer
   * holds, so it rebuilds it in order. Must not throw.
   */
  backfill?: () => TranscriptRow[];
  /**
   * Runs on every (re)connect once the hello, the backfill, the queued frames
   * and the pending interactions are sent, to publish the session's current
   * state (catalog, footer, jobs) the agent may have lost. Must not throw.
   */
  onConnected?: () => void;
  /** Runs once the agent took a prompt-control connection and said which
   *  unasked frames it takes: {@link SessionBridge.emitBranchLeaf} works from
   *  here on. Must not throw. */
  onControlReady?: () => void;
}

/**
 * Schedules (and cancels) a delayed reconnect. Injectable so tests drive it
 * deterministically (no wall-clock timers).
 */
interface ReconnectScheduler {
  schedule(delayMs: number, run: () => void): void;
  cancel(): void;
}

/** The default `ReconnectScheduler`: a `setTimeout`, cleared on `cancel`/`stop`. */
class TimerScheduler implements ReconnectScheduler {
  #t: Timer | undefined;

  schedule(delayMs: number, run: () => void): void {
    this.cancel();
    this.#t = setTimeout(run, delayMs);
    this.#t.unref?.();
  }

  cancel(): void {
    clearTimeout(this.#t);
    this.#t = undefined;
  }
}

/** A pending interaction awaiting the client's reply. */
interface InteractionWaiter {
  /** The frame that asked, sent again on every reconnect until settled. */
  frame: InteractionFrame;
  resolve: (response: InteractionResponse | undefined) => void;
  signal?: AbortSignal;
  onAbort: () => void;
}

/** First wait before a reconnect, ms; it doubles up to {@link MAX_RETRY_MS}. */
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 30_000;
/** How long a connection must have lasted for the next wait to start over: one
 *  that opens and drops at once keeps backing off. */
const STABLE_LINK_MS = 10_000;
/** Frames held while the agent is unreachable. */
const MAX_QUEUE = 256;
/**
 * Frame types every reconnect sends afresh: the backfill rebuilds transcript
 * rows, `onConnected` the footer, jobs, catalog, modes, commands and the
 * session's last clear. A full queue sheds these first, since the events
 * behind them (attention, control errors, upload and image frames) have no
 * other way to the agent.
 */
const REBUILT_ON_CONNECT: Partial<Record<UplinkFrame["t"], true>> = {
  msg: true,
  tool: true,
  state: true,
  jobs: true,
  modelCatalog: true,
  modes: true,
  commands: true,
  transcriptCleared: true,
  transcriptRewound: true,
};
/** Downlink frame types (and prompt features) this bridge handles beyond the
 *  original set, declared in its hello so the host-agent only sends frames the
 *  bridge can decode: `files` is a non-image, non-video attachment, `commands`
 *  a `PromptFrame.command`, `longCommands` one with `args` past
 *  `SHORT_COMMAND_ARGS_MAX`, `interactionReply` the answer to a question this
 *  bridge asked itself in a Collab session, and `serviceTier` the fast mode
 *  switch there (older bridges ignore both in a Collab session). */
const BRIDGE_CAPABILITIES = [
  "closeSession",
  "setMode",
  "renameSession",
  "files",
  "commands",
  "longCommands",
  "interactionReply",
  "serviceTier",
] as const;

/** A session's model catalog as the bridge publishes it (`modelCatalog`). */
export interface PublishedCatalog {
  models: CatalogModel[];
  roles: CatalogRole[];
  currentId?: string;
  currentEffort?: string;
  /** Whether fast mode is on; undefined when the model has none. */
  currentFast?: boolean;
  configured: boolean;
}

export class SessionBridge {
  #opts: SessionBridgeOptions;
  #connect: typeof defaultConnect;
  #scheduler: ReconnectScheduler;
  #conn: IpcConn | undefined;
  /** The unasked frames the connected agent takes (`promptControlReady`). */
  #accepts: ReadonlySet<string> = new Set();
  #queue: UplinkFrame[] = [];
  #promptCbs: ((prompt: PhonePrompt) => void)[] = [];
  #interruptCbs: (() => void)[] = [];
  #serviceTierCbs: ((enabled: boolean, clientId?: string) => void)[] = [];
  #setModelCbs: ((model: string, clientId?: string) => void)[] = [];
  #setThinkingLevelCbs: ((level: string, clientId?: string) => void)[] = [];
  #compactCbs: ((instructions?: string, clientId?: string) => void)[] = [];
  #closeSessionCbs: ((clientId?: string) => void)[] = [];
  #setModeCbs: ((frame: SetModeFrame) => void)[] = [];
  #renameSessionCbs: ((frame: RenameSessionFrame) => void)[] = [];
  #cancelJobCbs: ((frame: CancelJobFrame) => void)[] = [];
  #rewindToCbs: ((frame: RewindToFrame) => void)[] = [];
  #rewindCancelCbs: ((frame: RewindCancelFrame) => void)[] = [];
  #treeFetchCbs: ((frame: TreeFetchFrame) => void)[] = [];
  #resourceInitCbs: ((frame: ResourceInitFrame) => void)[] = [];
  #resourceChunkCbs: ((frame: ResourceChunkFrame) => void)[] = [];
  #resourceAbortCbs: ((transferId: string) => void)[] = [];
  #interactionWaiters = new Map<string, InteractionWaiter>();
  /** Every interaction ever raised, answered or not. */
  #raised = 0;
  #stopped = false;
  #retryMs = FIRST_RETRY_MS;
  #lastReportedRetryMs: number | undefined;
  readonly #now: () => number;
  /** Last handshake failure reported, so a persistent one logs once. */
  #lastAuthFailure: IpcAuthFailureCode | undefined;
  readonly #diagnostic: BridgeDiagnosticSink;

  constructor(opts: SessionBridgeOptions) {
    this.#opts = opts;
    this.#connect = opts.connect ?? defaultConnect;
    this.#scheduler = opts.scheduler ?? new TimerScheduler();
    this.#now = opts.now ?? Date.now;
    this.#diagnostic = opts.diagnostic ?? noBridgeDiagnostic;
  }

  async start(): Promise<void> {
    if (this.#stopped) return;
    try {
      const token = await this.#opts.token();
      const conn = await this.#connect(this.#opts.path, token);
      // stop() may land in the connect gap: never adopt a conn after stop.
      if (this.#stopped) {
        conn.close();
        return;
      }
      this.#conn = conn;
      const openedAt = this.#now();
      this.#lastAuthFailure = undefined;
      this.#diagnostic({
        event: "ipc_connected",
        sessionId: this.#opts.meta.id,
        role: this.#opts.role ?? "feed",
      });
      conn.onRejected((rejection) =>
        this.#diagnostic({
          event: "ipc_frame_skipped",
          sessionId: this.#opts.meta.id,
          role: this.#opts.role ?? "feed",
          ...rejection,
        }),
      );
      conn.onFrame((f) => this.#route(f));
      conn.onClose(() => {
        this.#conn = undefined;
        this.#accepts = new Set();
        if (this.#now() - openedAt >= STABLE_LINK_MS) {
          this.#retryMs = FIRST_RETRY_MS;
          this.#lastReportedRetryMs = undefined;
        }
        this.#scheduleReconnect("connection-closed");
      });
      conn.send(this.#hello());
      this.reportHeld();
      // Marked as one piece, and sent in one go: no live row gets between.
      const rows = this.#opts.backfill?.() ?? [];
      for (const [i, row] of rows.entries())
        conn.send({
          ...row,
          backfill: i === rows.length - 1 ? "last" : "more",
        });
      for (const f of this.#queue.splice(0)) conn.send(f);
      // The agent forgets a session's questions when its connection drops;
      // ask again whatever still waits on an answer.
      for (const { frame } of this.#interactionWaiters.values())
        conn.send(frame);
      this.#opts.onConnected?.();
    } catch (err) {
      if (!(err instanceof IpcAuthError)) {
        this.#scheduleReconnect("connect-failed");
        return;
      }
      // Refused: the endpoint did not prove the token (an older host-agent, a
      // different token, or another process holding the endpoint). Nothing but
      // nonces and our own proof was sent; keep retrying for a real agent.
      if (err.code !== this.#lastAuthFailure) {
        this.#lastAuthFailure = err.code;
        this.#diagnostic({
          event: "ipc_auth_failed",
          sessionId: this.#opts.meta.id,
          role: this.#opts.role ?? "feed",
          code: err.code,
        });
      }
      this.#scheduleReconnect("auth-failed");
    }
  }

  /** The handshake proved the token both ways; it never goes on the wire. */
  #hello(): Frame {
    const { meta, title, extraCapabilities, role } = this.#opts;
    return {
      t: "hello",
      session: { ...meta, title: title?.() || meta.title },
      capabilities: [...BRIDGE_CAPABILITIES, ...(extraCapabilities ?? [])],
      ...(role === undefined ? {} : { role }),
    };
  }

  /** The session goes on elsewhere under its id (omp's `/move`): announce it
   *  there, now and on every reconnect. A host-agent from before 2026-12-23
   *  ignores the second hello of a connection. */
  relocate(meta: SessionMeta): void {
    this.#opts = { ...this.#opts, meta };
    this.#conn?.send(this.#hello());
  }

  /** Tell the host-agent which phone prompts omp was handed. Not queued: each
   *  (re)connect reports them. */
  reportHeld(): void {
    const prompts = this.#opts.held?.() ?? [];
    if (prompts.length > 0)
      this.#conn?.send({
        t: "promptsHeld",
        sessionId: this.#opts.meta.id,
        prompts,
      });
  }

  #scheduleReconnect(
    code: "connect-failed" | "connection-closed" | "auth-failed",
  ): void {
    if (this.#stopped) return;
    const delay = this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
    if (delay !== this.#lastReportedRetryMs) {
      this.#lastReportedRetryMs = delay;
      this.#diagnostic({
        event: "ipc_reconnect_scheduled",
        sessionId: this.#opts.meta.id,
        role: this.#opts.role ?? "feed",
        retryDelayMs: delay,
        code,
      });
    }
    this.#scheduler.schedule(delay, () => {
      void this.start();
    });
  }

  #send(frame: UplinkFrame): void {
    if (this.#conn) {
      this.#conn.send(frame);
      return;
    }
    this.#queue.push(frame);
    if (this.#queue.length <= MAX_QUEUE) return;
    // The oldest frame a reconnect rebuilds, else the oldest of all.
    const rebuilt = this.#queue.findIndex((f) => REBUILT_ON_CONNECT[f.t]);
    this.#queue.splice(Math.max(rebuilt, 0), 1);
  }

  emitState(s: {
    model: string;
    modelId?: string;
    modelName?: string;
    thinkingLevel?: string;
    contextPct?: number;
    contextTokens?: number;
    contextWindow?: number;
    streaming: boolean;
    title: string;
    fastMode?: boolean;
    busy?: SessionBusy;
    busyReason?: string;
    busyUntil?: number;
    deskWait?: string;
    promptCache?: PromptCache;
  }): void {
    this.#send({ t: "state", sessionId: this.#opts.meta.id, ...s });
  }
  emitMsg(p: {
    phase: "start" | "update" | "end";
    msgId: string;
    role: string;
    text: string;
    kind?: string;
    outcome?: "failed" | "cancelled";
  }): void {
    this.#send({ t: "msg", sessionId: this.#opts.meta.id, ...p });
  }
  emitTool(p: {
    phase: "start" | "update" | "end";
    callId: string;
    name: string;
    status: string;
    title: string;
    preview: string;
  }): void {
    this.#send({ t: "tool", sessionId: this.#opts.meta.id, ...p });
  }
  emitJobs(p: { running: JobRow[]; recent: number; ended?: JobEnd[] }): void {
    this.#send({
      t: "jobs",
      sessionId: this.#opts.meta.id,
      running: p.running,
      recent: p.recent,
      ended: p.ended,
    });
  }
  emitCatalog(p: PublishedCatalog): void {
    this.#send({
      t: "modelCatalog",
      sessionId: this.#opts.meta.id,
      models: p.models,
      roles: p.roles,
      currentId: p.currentId,
      currentEffort: p.currentEffort,
      currentFast: p.currentFast,
      configured: p.configured,
    });
  }
  emitResourceProgress(transferId: string, received: number): void {
    this.#send({
      t: "resourceProgress",
      sessionId: this.#opts.meta.id,
      transferId,
      received,
    });
  }
  emitResourceReady(transferId: string, resourceId: string): void {
    this.#send({
      t: "resourceReady",
      sessionId: this.#opts.meta.id,
      transferId,
      resourceId,
    });
  }
  emitResourceError(transferId: string, code: ResourceErrorCode): void {
    this.#send({
      t: "resourceError",
      sessionId: this.#opts.meta.id,
      transferId,
      code,
    });
  }
  emitMediaInit(p: Omit<MediaInitFrame, "t" | "sessionId">): void {
    this.#send({ t: "mediaInit", sessionId: this.#opts.meta.id, ...p });
  }
  emitMediaChunk(p: Omit<MediaChunkFrame, "t" | "sessionId">): void {
    this.#send({ t: "mediaChunk", sessionId: this.#opts.meta.id, ...p });
  }
  emitMediaError(mediaId: string, code: "too-large" | "internal"): void {
    this.#send({
      t: "mediaError",
      sessionId: this.#opts.meta.id,
      mediaId,
      code,
    });
  }
  /** The session's built-in omp modes; sent again on every (re)connect. */
  emitModes(p: Omit<ModesFrame, "t" | "sessionId">): void {
    this.#send({ t: "modes", sessionId: this.#opts.meta.id, ...p });
  }
  /** The commands a `PromptFrame.command` may name; sent again on every
   *  (re)connect. */
  emitCommands(commands: SessionCommand[]): void {
    this.#send({ t: "commands", sessionId: this.#opts.meta.id, commands });
  }
  emitAttention(reason: "idle" | "approval"): void {
    this.#send({ t: "attention", sessionId: this.#opts.meta.id, reason });
  }
  /** omp's `/clear` emptied the conversation at `at` (host epoch ms); sent
   *  again on every (re)connect while the branch holds that clear. */
  emitTranscriptCleared(at: number): void {
    this.#send({ t: "transcriptCleared", sessionId: this.#opts.meta.id, at });
  }
  /** omp moved the active branch in place: the rows keyed `dropped` are on
   *  no branch it shows now (`TranscriptRewoundFrame`). */
  emitTranscriptRewound(dropped: string[]): void {
    this.#send({
      t: "transcriptRewound",
      sessionId: this.#opts.meta.id,
      dropped,
    });
  }
  /** Where the active branch ends, for the agent's copy of a Collab room
   *  (`BranchLeafFrame`). Not queued: said again on every connect. */
  emitBranchLeaf(at: Pick<BranchLeafFrame, "newest" | "leaf">): void {
    if (this.#accepts.has("branchLeaf"))
      this.#conn?.send({
        t: "branchLeaf",
        sessionId: this.#opts.meta.id,
        ...at,
      });
  }
  /** The desk-only dialog omp waits in, or none (undefined), for the footer
   *  of a Collab session (`DeskWaitFrame`). Not queued: said again on every
   *  connect. */
  emitDeskWait(text: string | undefined): void {
    if (this.#accepts.has("deskWait"))
      this.#conn?.send({
        t: "deskWait",
        sessionId: this.#opts.meta.id,
        ...(text === undefined ? {} : { text }),
      });
  }
  /** The prompt cache of a Collab session (`PromptCacheFrame`). Not queued:
   *  said again on every connect. */
  emitPromptCache(cache: PromptCache | undefined): void {
    if (this.#accepts.has("promptCache"))
      this.#conn?.send({
        t: "promptCache",
        sessionId: this.#opts.meta.id,
        ...(cache === undefined ? {} : { cache }),
      });
  }
  /** The phone's `rewindTo` named by `clientId` is done; `draft` is the text
   *  of the user message moved to. */
  emitRewound(clientId: string | undefined, draft: string | undefined): void {
    this.#send({
      t: "rewound",
      sessionId: this.#opts.meta.id,
      ...(clientId === undefined ? {} : { clientId }),
      ...(draft === undefined ? {} : { draft }),
    });
  }
  /** The answer to the `treeFetch` named by `clientId`. */
  emitSessionTree(
    clientId: string | undefined,
    tree: Pick<SessionTreeFrame, "nodes" | "leaf" | "truncated">,
  ): void {
    this.#send({
      t: "sessionTree",
      sessionId: this.#opts.meta.id,
      ...(clientId === undefined ? {} : { clientId }),
      ...tree,
    });
  }
  /** Transcript rows built whole (`historyFrames`), as their live frames
   *  would have sent them. */
  emitRows(rows: readonly UplinkFrame[]): void {
    for (const row of rows) this.#send(row);
  }
  /** Whether the session's terminal has the keyboard focus. Not queued: the
   *  current state is sent again on every (re)connect. */
  emitFocus(focused: boolean): void {
    this.#conn?.send({ t: "focus", sessionId: this.#opts.meta.id, focused });
  }
  /** The text a phone prompt command (`PromptFrame.command`) sent as
   *  `clientId` expanded to, before omp gets it: the host-agent names omp's
   *  user message by it. Not queued: a reconnect reports the prompt with the
   *  text it expanded to (`reportHeld`). */
  emitPromptExpanded(clientId: string, text: string): void {
    this.#conn?.send({
      t: "promptExpanded",
      sessionId: this.#opts.meta.id,
      clientId,
      text,
    });
  }
  /** A phone control reached omp but the operation itself failed; a refused
   *  prompt names its `clientId` so the phone marks that send. */
  emitControlFailed(
    action: ControlErrorFrame["action"],
    message: string,
    clientId?: string,
  ): void {
    this.#send({
      t: "controlError",
      sessionId: this.#opts.meta.id,
      action,
      code: "control-failed",
      message,
      ...(clientId === undefined ? {} : { clientId }),
    });
  }
  onPrompt(cb: (prompt: PhonePrompt) => void): void {
    this.#promptCbs.push(cb);
  }
  onInterrupt(cb: () => void): void {
    this.#interruptCbs.push(cb);
  }
  onServiceTier(cb: (enabled: boolean, clientId?: string) => void): void {
    this.#serviceTierCbs.push(cb);
  }
  onSetModel(cb: (model: string, clientId?: string) => void): void {
    this.#setModelCbs.push(cb);
  }
  onSetThinkingLevel(cb: (level: string, clientId?: string) => void): void {
    this.#setThinkingLevelCbs.push(cb);
  }
  onCompact(cb: (instructions?: string, clientId?: string) => void): void {
    this.#compactCbs.push(cb);
  }
  onCloseSession(cb: (clientId?: string) => void): void {
    this.#closeSessionCbs.push(cb);
  }
  onSetMode(cb: (frame: SetModeFrame) => void): void {
    this.#setModeCbs.push(cb);
  }
  onRenameSession(cb: (frame: RenameSessionFrame) => void): void {
    this.#renameSessionCbs.push(cb);
  }
  onCancelJob(cb: (frame: CancelJobFrame) => void): void {
    this.#cancelJobCbs.push(cb);
  }
  onRewindTo(cb: (frame: RewindToFrame) => void): void {
    this.#rewindToCbs.push(cb);
  }
  onRewindCancel(cb: (frame: RewindCancelFrame) => void): void {
    this.#rewindCancelCbs.push(cb);
  }
  onTreeFetch(cb: (frame: TreeFetchFrame) => void): void {
    this.#treeFetchCbs.push(cb);
  }
  onResourceInit(cb: (frame: ResourceInitFrame) => void): void {
    this.#resourceInitCbs.push(cb);
  }
  onResourceChunk(cb: (frame: ResourceChunkFrame) => void): void {
    this.#resourceChunkCbs.push(cb);
  }
  onResourceAbort(cb: (transferId: string) => void): void {
    this.#resourceAbortCbs.push(cb);
  }
  /**
   * Hand an inbound frame to its callbacks. Exhaustive over every frame type,
   * so a new one fails to compile until it is routed or named as never sent
   * here. Interrupts reach only the IPC feed: under Collab, omp's room carries
   * them, and the answers to the room's questions; a reply that comes here
   * answers one this bridge asked.
   */
  #route(f: Frame): void {
    const feed = this.#opts.role !== "prompt-control";
    switch (f.t) {
      case "prompt":
        this.#diagnostic({
          event: "prompt_received",
          sessionId: this.#opts.meta.id,
          mode: f.mode,
          role: this.#opts.role ?? "feed",
        });
        for (const cb of this.#promptCbs) cb(f);
        return;
      case "setModel":
        for (const cb of this.#setModelCbs) cb(f.model, f.clientId);
        return;
      case "setThinkingLevel":
        for (const cb of this.#setThinkingLevelCbs) cb(f.level, f.clientId);
        return;
      case "compact":
        for (const cb of this.#compactCbs) cb(f.instructions, f.clientId);
        return;
      case "closeSession":
        for (const cb of this.#closeSessionCbs) cb(f.clientId);
        return;
      case "setMode":
        for (const cb of this.#setModeCbs) cb(f);
        return;
      case "renameSession":
        for (const cb of this.#renameSessionCbs) cb(f);
        return;
      case "cancelJob":
        for (const cb of this.#cancelJobCbs) cb(f);
        return;
      case "rewindTo":
        for (const cb of this.#rewindToCbs) cb(f);
        return;
      case "rewindCancel":
        for (const cb of this.#rewindCancelCbs) cb(f);
        return;
      case "treeFetch":
        for (const cb of this.#treeFetchCbs) cb(f);
        return;
      case "promptControlReady":
        this.#accepts = new Set(f.accepts);
        this.#opts.onControlReady?.();
        return;
      case "resourceInit":
        for (const cb of this.#resourceInitCbs) cb(f);
        return;
      case "resourceChunk":
        for (const cb of this.#resourceChunkCbs) cb(f);
        return;
      case "resourceAbort":
        for (const cb of this.#resourceAbortCbs) cb(f.transferId);
        return;
      case "interrupt":
        if (feed) for (const cb of this.#interruptCbs) cb();
        return;
      case "interactionReply":
        this.#settleInteraction(f.id, f.response, false);
        return;
      case "serviceTier":
        for (const cb of this.#serviceTierCbs) cb(f.enabled, f.clientId);
        return;
      // The host-agent answers these itself; it never sends them to a bridge.
      case "spawn":
      case "sync":
      case "mediaFetch":
      case "notifyPolicy":
      case "noticeSeen":
      case "historyRequest":
      case "toolOutputFetch":
      case "embedFetch":
      case "embedSetFetch":
      case "transcriptFetch":
      case "agentTranscriptFetch":
      case "agentChat":
      case "focus":
      case "promptExpanded":
      case "promptsHeld":
      // Uplink: the bridge sends these, never receives them.
      case "hello":
      case "state":
      case "msg":
      case "tool":
      case "jobs":
      case "bye":
      case "attention":
      case "interaction":
      case "interactionEnd":
      case "controlError":
      case "modelCatalog":
      case "resourceProgress":
      case "resourceReady":
      case "resourceError":
      case "mediaInit":
      case "mediaChunk":
      case "mediaError":
      case "modes":
      case "commands":
      case "agents":
      case "todos":
      case "transcriptCleared":
      case "transcriptRewound":
      case "branchLeaf":
      case "deskWait":
      case "promptCache":
      case "rewound":
      case "sessionTree":
        return;
      default:
        f satisfies never;
    }
  }
  reportPromptDispatch(mode: PromptMode, route: PromptDispatchRoute): void {
    this.#diagnostic({
      event: "prompt_dispatch_accepted",
      sessionId: this.#opts.meta.id,
      mode,
      route,
      execution: "unconfirmed",
    });
  }

  /** omp then rejected that send: it dropped the prompt before a turn began
   *  (an abort, the cost cap). Metadata only, like the accept it follows. */
  reportPromptDropped(mode: PromptMode, route: PromptDispatchRoute): void {
    this.#diagnostic({
      event: "prompt_dispatch_dropped",
      sessionId: this.#opts.meta.id,
      mode,
      route,
    });
  }

  reportModelExecutionStarted(): void {
    this.#diagnostic({
      event: "model_execution_started",
      sessionId: this.#opts.meta.id,
    });
  }

  /**
   * Raise an interaction (a question or a tool approval) to the connected client and
   * await the reply. Resolves the client's response, or `undefined` if the request is
   * aborted via `signal` before a reply arrives — in which case the client is told to
   * dismiss it (`interactionEnd`). First reply wins; a later reply for the same `id`
   * finds no waiter and is ignored. Asked while the agent is unreachable, it is sent
   * on the next connect, which asks every still-pending interaction again.
   */
  raiseInteraction(
    id: string,
    payload: InteractionPayload,
    signal?: AbortSignal,
  ): Promise<InteractionResponse | undefined> {
    const { promise, resolve } = Promise.withResolvers<
      InteractionResponse | undefined
    >();
    if (this.#stopped || signal?.aborted) {
      resolve(undefined);
      return promise;
    }
    const onAbort = () => this.#settleInteraction(id, undefined, true);
    const frame: InteractionFrame = {
      t: "interaction",
      sessionId: this.#opts.meta.id,
      id,
      payload,
    };
    this.#raised++;
    this.#interactionWaiters.set(id, { frame, resolve, signal, onAbort });
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#conn?.send(frame);
    return promise;
  }

  /** The questions this bridge asked the phone: how many wait for an answer,
   *  and how many there were in all. */
  get asked(): { open: number; raised: number } {
    return { open: this.#interactionWaiters.size, raised: this.#raised };
  }

  /**
   * Settle a pending interaction exactly once. `cancel` tells the client to dismiss its
   * prompt (the interaction was aborted or answered locally); a real reply passes
   * `cancel: false`. No-op if the id is already settled (first-answer-wins).
   */
  #settleInteraction(
    id: string,
    response: InteractionResponse | undefined,
    cancel: boolean,
  ): void {
    const waiter = this.#interactionWaiters.get(id);
    if (!waiter) return;
    this.#interactionWaiters.delete(id);
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    if (cancel)
      this.#send({
        t: "interactionEnd",
        sessionId: this.#opts.meta.id,
        id,
        reason: "cancelled",
      });
    waiter.resolve(response);
  }

  stop(): void {
    this.#stopped = true;
    this.#scheduler.cancel();
    for (const [id, waiter] of this.#interactionWaiters) {
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(undefined);
      this.#interactionWaiters.delete(id);
    }
    if (this.#opts.role !== "prompt-control")
      this.#conn?.send({ t: "bye", sessionId: this.#opts.meta.id });
    this.#conn?.close();
    this.#conn = undefined;
  }
}
