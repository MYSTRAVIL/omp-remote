import { timingSafeEqual } from "node:crypto";
import {
  type AgentChatFrame,
  type AgentTranscriptFetchFrame,
  type AgentTranscriptFrame,
  type AttentionFrame,
  type BranchLeafFrame,
  type ByeFrame,
  type CancelJobFrame,
  type ClientMessage,
  type CloseSessionFrame,
  DEV_CLIENT_PROTOCOL,
  type DownlinkCommand,
  DownlinkFrame,
  type EmbedFetchFrame,
  type EmbedSetFetchFrame,
  type Frame,
  type HeldPrompt,
  type HistoryRequestFrame,
  type InteractionEndFrame,
  type InteractionFrame,
  type InteractionReplyFrame,
  type MediaChunkFrame,
  type MediaErrorFrame,
  type MediaFetchFrame,
  type MediaInitFrame,
  type MsgFrame,
  type PromptCache,
  type RenameSessionFrame,
  type RewindCancelFrame,
  type RewindToFrame,
  SHORT_COMMAND_ARGS_MAX,
  type Scheduler,
  type ServiceTierFrame,
  type SessionMeta,
  type SessionsFrame,
  type SetModeFrame,
  type SpawnFrame,
  type SpawnTarget,
  type StateFrame,
  TRANSCRIPT_PAGE_CHARS,
  type ToolFrame,
  type ToolOutputFetchFrame,
  type TranscriptClearedFrame,
  type TranscriptFetchFrame,
  type TranscriptPageFrame,
  type TranscriptRewoundFrame,
  type TreeFetchFrame,
  type UplinkFrame,
  type UsageFrame,
  attentionSettledBy,
  chunkToolOutput,
  defaultScheduler,
  devClientSecretOffered,
  embedsFrame,
  transcriptRowKey,
} from "@omp-remote/protocol";
import { type IpcConn, IpcServer } from "@omp-remote/protocol/ipc";
import { PromptTracker } from "@omp-remote/protocol/prompt-tracker";
import type { Server, ServerWebSocket } from "bun";
import { processAlive } from "./agent-status";
import type { AgentBuild } from "./build";
import { ControlIds } from "./control-ids";
import { DeskSeen, type DeskWait } from "./desk-seen";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";
import { EmbedFiles } from "./embeds";
import {
  findStoredSession,
  hidePromptPatterns,
  listStoredSessions,
  ompAgentDir,
} from "./history";
import { ModelNames } from "./model-names";
import { NotifyPolicy } from "./notify-policy";
import type { ProjectIcons } from "./project-icons";
import { Registry } from "./registry";
import {
  SpawnFailure,
  type SpawnFallback,
  type SpawnOptions,
  type SpawnResult,
  type SpawnRoute,
  resumeHeld,
  spawnSession,
} from "./spawn";
import { ToolOutputs } from "./tool-outputs";
import { readLaunchHandler } from "./vscode-launch";

/** Commands delivered over the session's mode-aware IPC prompt control. */
type PromptControlCommand = Extract<
  DownlinkCommand,
  {
    t:
      | "prompt"
      | "setModel"
      | "setThinkingLevel"
      | "compact"
      | "resourceInit"
      | "resourceChunk"
      | "resourceAbort";
  }
>;
/** Commands Collab owns when present, else the session's IPC feed. */
type SessionCommand = Extract<
  DownlinkCommand,
  { t: "interrupt" | "interactionReply" }
>;
/** Commands a bridge takes only when its hello lists their capability
 *  ({@link CAPABLE}); an older bridge's decoder would drop the socket on
 *  them. An older bridge knows `serviceTier`, but acts on it only as the IPC
 *  feed. */
type CapableCommand =
  | CloseSessionFrame
  | SetModeFrame
  | RenameSessionFrame
  | CancelJobFrame
  | ServiceTierFrame
  | RewindToFrame
  | RewindCancelFrame
  | TreeFetchFrame;
/** What a phone spawn asks the new session to start in (`SpawnFrame.start`). */
type SpawnStart = NonNullable<SpawnFrame["start"]>;
/** How a phone `spawn` ended, as its `session_spawned` diagnostic says. */
interface SpawnOutcome {
  outcome: "launched" | "failed" | "refused";
  code?: string;
  route?: SpawnRoute;
  fallback?: SpawnFallback;
}

const PROMPT_CONTROL_UNAVAILABLE =
  "Queue and Steer are unavailable for this session. Restart OMP to load the updated remote bridge, then try again.";
const PROMPT_CONTROL_RECONNECTING =
  "This session's remote bridge is reconnecting. Try again in a moment.";
/** How long after the host-agent starts a Collab session without prompt
 *  control is taken to have a bridge still reconnecting: bridges retry on a
 *  backoff of up to 30 s. */
const BRIDGE_RECONNECT_GRACE_MS = 30_000;
const CLOSE_UNSUPPORTED =
  "This session's remote bridge is too old to end it from the phone. Restart OMP once to enable End session.";
/** What a bridge without the `rewind` capability is refused with. */
const REWIND_UNSUPPORTED = {
  capability: "rewind",
  code: "unsupported",
  message:
    "This session can't rewind from the phone. It needs OMP 19.4.9 or newer, and one OMP restart to load the updated bridge.",
} as const;
/** The capability each {@link CapableCommand} needs, and why a session whose
 *  bridge lacks it refuses the command. */
const CAPABLE: Record<
  CapableCommand["t"],
  {
    capability: string;
    code: "close-unsupported" | "unsupported";
    message: string;
  }
> = {
  closeSession: {
    capability: "closeSession",
    code: "close-unsupported",
    message: CLOSE_UNSUPPORTED,
  },
  rewindTo: REWIND_UNSUPPORTED,
  rewindCancel: REWIND_UNSUPPORTED,
  treeFetch: REWIND_UNSUPPORTED,
  setMode: {
    capability: "setMode",
    code: "unsupported",
    message:
      "This session's remote bridge can't switch plan or goal mode. Restart OMP once to enable it.",
  },
  renameSession: {
    capability: "renameSession",
    code: "unsupported",
    message:
      "This session's remote bridge can't rename the session. Restart OMP once to enable it.",
  },
  cancelJob: {
    capability: "cancelJob",
    code: "unsupported",
    message:
      "This session can't cancel jobs from the phone. It needs OMP 19.3 or newer, and one OMP restart to load the updated bridge.",
  },
  serviceTier: {
    capability: "serviceTier",
    code: "unsupported",
    message:
      "This session's remote bridge can't switch fast mode. Restart OMP once to enable it.",
  },
};
const COMMANDS_UNSUPPORTED =
  "This session's remote bridge can't run commands. Restart OMP once to enable them.";
const LONG_COMMAND_UNSUPPORTED = `This session's remote bridge takes at most ${SHORT_COMMAND_ARGS_MAX} characters after a command. Restart OMP once to send longer ones.`;
const SESSION_NOT_RUNNING = "This session is no longer running.";
const PROMPT_LOST =
  "omp closed before it took this message in, so it did not run.";
const AGENT_TRANSCRIPTS_UNAVAILABLE =
  "This session's subagent transcripts are not available.";
const AGENT_CHAT_UNSUPPORTED =
  "This session's subagents cannot take messages from the phone.";
/** How long a phone spawn's `start` waits for the new session's bridge: past
 *  the phone's own wait (60 s), for an omp slow to come up. */
const SPAWN_START_HOLD_MS = 120_000;
/** Most spawns whose `start` ran out of time that are remembered, for the
 *  word their session's bridge gets the phone when it comes up after all. */
const LATE_STARTS_MAX = 32;
/** The most of a goal's objective the word about one that was not set names. */
const OBJECTIVE_SHOWN = 200;
/** How long a feed session that was working when its bridge's connection
 *  closed without a `bye` stays listed while its omp still runs: the bridge
 *  dials again after 0.5 s, and a dying process closes its connection a moment
 *  before it is gone. */
const FEED_RETURN_MS = 2_000;
/** How long a session's bridge has after its hello to send the session's
 *  model catalog. A bridge sends one at once on every (re)connect, an empty
 *  one when its omp cannot list the models (bridges since 2026-12-06), so one
 *  that has sent none by then never will (a bridge from before catalogs). The
 *  phones, which wait for it, are told the session has none. */
const CATALOG_GRACE_MS = 5_000;
/** How long the session list waits for the session sources found at start
 *  (`AgentConfig.sessionsListed`): omp's Collab registry is read in 0.1 to
 *  0.2 s, and the read of a wedged host gives up after 1.5 s. */
const LIST_HOLD_MS = 5_000;
/** What this agent supports beyond the original protocol (`replayStart`):
 *  `agentChat` is a phone's message to one subagent of a Collab session,
 *  `rewind` the phone's `rewindTo`, `rewindCancel` and `treeFetch`. */
const FEATURES = [
  "spawnStart",
  "agents",
  "todos",
  "agentChat",
  "rewind",
  "windows",
  "embeds",
  "embedNotes",
];
/** The unasked bridge frames this agent takes (`promptControlReady`). */
const ACCEPTS = ["branchLeaf", "deskWait", "promptCache"];

/** The loopback dev client: a WebSocket on 127.0.0.1 for local tools and the
 *  localhost web build, carrying the same unsealed feed and controls. */
export interface DevClientConfig {
  /** TCP port on 127.0.0.1; `0` picks a free port (read back via `boundPort`). */
  port: number;
  /** Per-install secret a client offers as the `omp-remote-dev.<secret>` subprotocol. */
  secret: string;
  /** Browser origins allowed to connect. A request without an `Origin` header
   *  (a local non-browser tool) needs only the secret. */
  allowedOrigins: readonly string[];
}

export interface AgentConfig {
  /** The IPC token: bridges prove it in the IPC handshake; bridges that predate
   *  the handshake present it in their `hello`. */
  token: string;
  /** Reads the `ipc-token` file again when a bridge's proof does not match
   *  `token`: bridges read the file for every dial, so one rewritten while
   *  the agent runs is admitted too (`IpcServerOptions.reloadToken`). */
  reloadToken?: () => Promise<string | undefined>;
  ipcPath: string;
  /** Opt-in loopback dev client; without it the agent listens on no TCP port. */
  devClient?: DevClientConfig;
  /** Launch a new omp session on a `spawn` control frame. Injected for tests;
   * defaults to the real `spawnSession`. */
  spawn?: (opts: SpawnOptions) => SpawnResult | Promise<SpawnResult>;
  /** Whether another live omp holds a stored session, asked before a resume
   *  spawn; false when that cannot be told. Injected for tests; defaults to
   *  the real `resumeHeld` (`omp session lease`). */
  resumeHeld?: (sessionId: string) => Promise<boolean>;
  /** Privacy-safe operational diagnostics; omitted by tests and embedders. */
  diagnostic?: AgentDiagnosticSink;
  /** Timer source (the unreachable-session grace); injected in tests. */
  scheduler?: Scheduler;
  /** Where a phone's `notifyPolicy` is kept (the uplink's notifier reads it);
   *  defaults to one held in memory only. */
  notifyPolicy?: NotifyPolicy;
  /** omp's agent directory, whose session store answers a `historyRequest`
   *  and vouches for a resume spawn, and where omp-manager registers its VS
   *  Code launch handler; defaults to omp's own. Tests pass one. */
  agentDir?: string;
  /** Regular expressions (`agent.hidePrompts`): a stored session whose first
   *  prompt one matches is left out of a `history` answer. One that is not a
   *  regular expression is skipped. None by default. */
  hidePrompts?: readonly string[];
  /** Where a phone spawn opens omp when the phone does not say
   *  (`agent.spawnIn`); the terminal by default. */
  spawnIn?: SpawnTarget;
  /** The omp a phone spawn launches in the terminal and asks `omp session
   *  lease` before a resume (`agent.ompBin`); `omp` on PATH by default. A VS
   *  Code spawn runs the omp that omp-manager is set to use. */
  ompBin?: string;
  /** The code this agent runs, told to every phone in `replayStart` so
   *  Settings can flag an agent older than the app; omitted by tests. */
  build?: AgentBuild;
  /** Reads the icon of each project the session list names, sent to every
   *  device as `projectIcons`; omitted by tests, which then send none. */
  projectIcons?: ProjectIcons;
  /** Milliseconds since this machine's last keyboard or mouse input, `null`
   *  when unknown (the desk-seen rule reads it); defaults to the Win32 probe. */
  hostIdleMs?: () => number | null;
  /** Whether the omp process with this pid runs, asked when a feed bridge's
   *  connection closed without a `bye`; injected in tests. */
  ompAlive?: (pid: number) => boolean;
  /** The display names of the models this machine's sessions named, which
   *  the session list names each session's model by; defaults to names held
   *  in memory only. main.ts persists them (`model-names.json`). */
  modelNames?: ModelNames;
  /** Whether an idle wait from before this run still waits on the user, by
   *  what the previous run left (`NotifyState.leftWaiting`): a Collab room
   *  states the wait of every idle session again when it is joined. Without
   *  it each one is taken as waiting. */
  leftWaiting?: (sessionId: string, at: number) => boolean;
  /**
   * Settles once the session sources this agent finds at start have listed
   * their sessions: the Collab controller's first discovery pass
   * (`CollabController.start()`). Until then, for at most
   * {@link LIST_HOLD_MS}, no session list goes out and replays wait
   * (`whenListed`): a restarted agent would otherwise tell the phones it runs
   * no sessions while it still looks for its Collab rooms. An IPC feed lists
   * its session with its hello. Without it the list is confirmed at once.
   */
  sessionsListed?: Promise<void>;
}

/** Compare a presented credential in constant time (lengths are not secret). */
function credentialMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** How long a running session may lack a transcript source (Collab room or IPC
 *  feed) before the phone lists it as unreachable. Covers normal Collab
 *  discovery, so a freshly started session does not flash as unreachable. */
const UNREACHABLE_GRACE_MS = 20_000;

/** How long a session's history, and its bridge's word on the phone prompts
 *  its omp holds, may take after it came up: past that the phones get what is
 *  known, so none waits for good on a room or a bridge that never comes. */
const WINDOW_WAIT_MS = 60_000;

/** Handle returned to a Collab guest adapter registered as a non-IPC session source. */
export interface CollabRegistration {
  /** Relay a translated uplink frame from the Collab session to connected clients. */
  emit(frame: UplinkFrame): void;
  /** The session's whole history, as the frames its room's snapshot became,
   *  once the snapshot is complete: the clients get one window of it
   *  (`TranscriptWindowFrame`), then what else it told. */
  snapshot(frames: readonly UplinkFrame[]): void;
  /** Answer a phone's `agentTranscriptFetch`: fanned out like every answer,
   *  kept nowhere. */
  answer(frame: AgentTranscriptFrame): void;
  /** Deregister the session when its room closes or the adapter stops. */
  close(): void;
  /** Keep a finished call's whole output for a phone's `toolOutputFetch`;
   *  false when it is too large to keep (see `ToolOutputs`). */
  retainToolOutput(callId: string, text: string): boolean;
  /** Whether the session's room is still discovered while its omp runs; the
   *  phone lists it unreachable while it is not. */
  reachable(reachable: boolean): void;
  /** Whether the link to the session's room is lost and dialled again; the
   *  phone is told so while it is (`SessionMeta.relinking`). */
  relinking(on: boolean): void;
}

/** Cap on retained transcript entries (`m:`/`t:` keys) per session
 *  (drop-oldest); bounds the memory a long-running session's backfill buffer
 *  can consume. The {@link SINGLETON_KEYS} never count against it. */
const HISTORY_MAX = 1000;
/** A session's retained frames, keyed `m:<msgId>` / `t:<callId>` or by the
 *  type of a {@link SINGLETON_KEYS} frame, coalesced to the latest per key
 *  with insertion order kept for replay. */
type SessionHistory = Map<string, UplinkFrame>;
/** History keys holding a session's one latest frame of that type. They are
 *  never evicted: `modelCatalog` in particular is only re-sent when it
 *  changes or the bridge reconnects, so a phone's reconnect backfill is its
 *  only source of the model picker. */
const SINGLETON_KEYS: ReadonlySet<string> = new Set([
  "state",
  "jobs",
  "modelCatalog",
  "modes",
  "commands",
  "agents",
  "todos",
]);
/** The singletons a Collab session's prompt-control bridge sends (Collab
 *  carries the rest): they come and go with that bridge. */
const CONTROL_KEYS = ["modelCatalog", "jobs", "modes", "commands"] as const;

/**
 * True when `frame` streams new text into a retained reply that a later user
 * message overtook: omp took that message in while the reply still streamed,
 * so the text arriving now answers it. The phone moves such a reply below the
 * user message (`reduceTranscript`); moving its retained frame to the end
 * keeps a replay in the same order.
 */
function overtaken(
  history: SessionHistory,
  key: string,
  frame: MsgFrame,
): boolean {
  if (frame.phase === "end" || frame.role === "user") return false;
  const retained = history.get(key);
  if (retained?.t !== "msg" || retained.text === frame.text) return false;
  let later = false;
  for (const [k, f] of history) {
    if (later && f.t === "msg" && f.role === "user") return true;
    if (k === key) later = true;
  }
  return false;
}
/** A replay sends each session's newest retained rows only, and a
 *  `transcriptFetch` answers with one more batch: at most this many rows, and
 *  no more than {@link TRANSCRIPT_PAGE_CHARS} of their JSON (a tool card
 *  counts with its preview and diff). The newest row of a batch always goes,
 *  however large. */
const PAGE_ROWS = 100;
/** A session's retained row keys (`m:`/`t:`), oldest first. */
function rowKeys(history: SessionHistory): string[] {
  const keys: string[] = [];
  for (const key of history.keys())
    if (!SINGLETON_KEYS.has(key)) keys.push(key);
  return keys;
}
/** Where a batch of the rows before `keys[end]` starts: counted back from
 *  `end` within {@link PAGE_ROWS} and {@link TRANSCRIPT_PAGE_CHARS}. */
function pageStart(
  history: SessionHistory,
  keys: readonly string[],
  end: number,
): number {
  let start = end;
  let chars = 0;
  while (start > 0 && end - start < PAGE_ROWS) {
    const key = keys[start - 1];
    const size =
      key === undefined ? 0 : JSON.stringify(history.get(key)).length;
    if (start < end && chars + size > TRANSCRIPT_PAGE_CHARS) break;
    chars += size;
    start--;
  }
  return start;
}
/**
 * The order of a session's rows once its history was read again: `rows` as
 * that has them, and each row only the host `held` (a live notice, the reply
 * that streams now) after the row it followed. `whole`: the history was read
 * from its start (a Collab snapshot); a bridge's backfill holds the newest
 * rows only. Held rows from before those stay when the two connect, and go
 * otherwise: what lies between is not known, and no phone would be told.
 */
function mergedOrder(
  held: SessionHistory,
  rows: ReadonlyMap<string, MsgFrame | ToolFrame>,
  whole: boolean,
): string[] {
  const [first] = rows;
  if (first === undefined) return rowKeys(held);
  const connects = whole || held.has(first[0]);
  const from = first[1].at;
  /** The held rows ahead of the first one both have, and that one. */
  const lead: string[] = [];
  let common: string | undefined;
  /** The held rows that follow a row both have. */
  const after = new Map<string, string[]>();
  let last: string[] = lead;
  for (const key of rowKeys(held)) {
    if (rows.has(key)) {
      common ??= key;
      last = [];
      after.set(key, last);
      continue;
    }
    const frame = held.get(key);
    const at = frame?.t === "msg" || frame?.t === "tool" ? frame.at : undefined;
    if (
      common !== undefined ||
      connects ||
      (from !== undefined && at !== undefined && at >= from)
    )
      last.push(key);
  }
  const order: string[] = [];
  for (const key of rows.keys()) {
    if (key === common) order.push(...lead);
    order.push(key, ...(after.get(key) ?? []));
  }
  if (common === undefined) order.push(...lead);
  return order;
}
/** The row a retained image belongs to. */
function anchorKey(init: MediaInitFrame): string {
  return init.anchor.kind === "tool"
    ? transcriptRowKey({ t: "tool", callId: init.anchor.callId })
    : transcriptRowKey({ t: "msg", msgId: init.anchor.msgId });
}
/** Per-session budget (base64 chars) for retained downlink media. Enough for a
 *  handful of screenshots; oldest images evict first so a reconnecting phone
 *  can still fetch recent images without unbounded host memory. */
const MEDIA_RETAIN_BYTES = 16 * 1024 * 1024;
/** Most row keys a session's replay names as dropped by moves of its active
 *  branch (`TranscriptRewoundFrame` allows 20,000): the newest are kept. */
const REWOUND_KEYS_MAX = 10_000;
/** One retained image: its live `mediaInit` and the ordered `mediaChunk`s so far. */
interface RetainedMedia {
  init: MediaInitFrame;
  chunks: MediaChunkFrame[];
  bytes: number;
}

/** A bridge of a second live omp on a session, waiting while another process
 *  holds it, with what it says of its own omp meanwhile (footer, catalog,
 *  jobs, modes, commands, its open questions), relayed when it takes over:
 *  the latest of each, by frame type or question. */
interface ParkedBridge {
  sessionId: string;
  role: "feed" | "prompt-control";
  meta: SessionMeta;
  latest: Map<string, UplinkFrame>;
}
/** The frames a bridge tells the state of its own omp with: relayed from the
 *  bridge that holds the session only. */
const OWN_STATE: Partial<Record<UplinkFrame["t"], true>> = {
  state: true,
  jobs: true,
  modelCatalog: true,
  modes: true,
  commands: true,
  transcriptCleared: true,
  transcriptRewound: true,
  attention: true,
  interaction: true,
  interactionEnd: true,
};
/** Keep `frame`, one of {@link OWN_STATE}, for when its parked bridge takes
 *  the session over. */
function keepParked({ latest }: ParkedBridge, frame: UplinkFrame): void {
  if (frame.t === "interactionEnd") {
    latest.delete(`interaction:${frame.id}`);
    return;
  }
  const wait = latest.get("attention");
  const last = latest.get("state");
  if (
    wait?.t === "attention" &&
    attentionSettledBy(
      wait.reason,
      frame,
      last?.t === "state" ? last.streaming : undefined,
    )
  )
    latest.delete("attention");
  latest.set(
    frame.t === "interaction" ? `interaction:${frame.id}` : frame.t,
    frame,
  );
}

/** Where a session runs, as its meta says: its folder, project and, in a
 *  linked worktree, repo. */
function folderOf({
  cwd,
  project,
  repo,
  worktree,
}: SessionMeta): Pick<SessionMeta, "cwd" | "project" | "repo" | "worktree"> {
  return {
    cwd,
    project,
    ...(repo === undefined ? {} : { repo }),
    ...(worktree === undefined ? {} : { worktree }),
  };
}

export class AgentService {
  #cfg: AgentConfig;
  #registry = new Registry();
  #ipc: IpcServer;
  #conns = new Map<string, IpcConn>();
  #promptControls = new Map<string, IpcConn>();
  #collab = new Map<string, (frame: DownlinkFrame) => void>();
  /** Where each Collab session's active branch ends, as its bridge last said,
   *  and who follows it: the session's room, which can attach later. */
  #branchLeaves = new Map<string, BranchLeafFrame>();
  #branchFollowers = new Map<
    string,
    (frame: BranchLeafFrame | TranscriptClearedFrame) => void
  >();
  /** spawnId echoed by a bridge hello, keyed by session. Collab sessions take
   *  their snapshot meta from the collab controller (which has no spawnId), so
   *  the snapshot is enriched from here to preserve the phone's spawn match. */
  #spawnIds = new Map<string, string>();
  /** The `start` of each phone spawn whose session's bridge has not come up
   *  yet, by spawnId, with the cancel of its hold. */
  #spawnStarts = new Map<string, { start: SpawnStart; cancel: () => void }>();
  /** The `start` of each spawn whose bridge did not come up in time, by
   *  spawnId, oldest first ({@link LATE_STARTS_MAX}). */
  #lateStarts = new Map<string, SpawnStart>();
  /** Bridges of a second live omp on a session another process's bridge
   *  holds, oldest first; one takes over when the holder closes. */
  #parked = new Map<IpcConn, ParkedBridge>();
  /** Collab sessions whose omp runs but whose room left discovery. */
  #roomless = new Set<string>();
  /** Collab sessions whose room link is lost and dialled again. */
  #relinking = new Set<string>();
  /** The dialog each prompt-control bridge says its omp waits in at the desk
   *  (`DeskWaitFrame`). The bridge does not hear what the room asks: `asked`
   *  says the phone had a question open while the dialog was, so it is that
   *  one's, also in the moment between the phone's answer and its close. */
  #deskDialogs = new Map<string, { text: string; asked: boolean }>();
  /** The prompt cache each prompt-control bridge tells of (`PromptCacheFrame`). */
  #promptCaches = new Map<string, PromptCache>();
  /** Feed sessions whose bridge dropped mid-run, with the cancel of the wait
   *  for it to return ({@link FEED_RETURN_MS}). */
  #feedReturns = new Map<string, () => void>();
  /** Sessions a prompt-control bridge served during this run: one without
   *  it now has a bridge reconnecting, not one too old to have it. */
  #hadPromptControl = new Set<string>();
  /** When `start()` ran: until the grace passes, bridges may still be
   *  reconnecting to the new host-agent. */
  #startedAt = Number.NEGATIVE_INFINITY;
  /** Hello meta of each live prompt-control bridge: the host-agent knows these
   *  omp sessions are running even when no Collab room or feed carries them. */
  #promptControlMeta = new Map<string, SessionMeta>();
  /** Prompt-control sessions past the grace period, with their grace timers. */
  #graceExpired = new Set<string>();
  #graceTimers = new Map<string, () => void>();
  /** Downlink capabilities each live bridge conn declared in its hello; a
   *  frame type absent here is never sent to that conn (its decoder would drop
   *  the socket). Removed when the conn closes. */
  #capabilities = new Map<IpcConn, ReadonlySet<string>>();
  /** Per bridge conn its session's controls reach, the cancel of its wait
   *  for the session's catalog ({@link CATALOG_GRACE_MS}). */
  #catalogWaits = new Map<IpcConn, () => void>();
  readonly #scheduler: Scheduler;
  /** Per-session retained transcript, for backfilling a (re)connecting client. */
  #history = new Map<string, SessionHistory>();
  /** The sessions whose history this agent has read: from a room's snapshot,
   *  or a bridge's backfill. */
  #read = new Set<string>();
  /** The sessions whose phone prompts this agent knows, as far as omp holds
   *  or took them in: their bridge reported since this run began. */
  #promptsKnown = new Set<string>();
  /** The sessions whose history did not come in time. */
  #unread = new Set<string>();
  /** Per session whose history or prompts are not known yet, the cancel of
   *  the wait for them ({@link WINDOW_WAIT_MS}). */
  #windowWaits = new Map<string, () => void>();
  /** Per feed bridge that has not sent anything after its backfill yet, the
   *  rows of that so far. */
  #backfills = new Map<IpcConn, (MsgFrame | ToolFrame)[]>();
  /** Per session, when omp's last `/clear` emptied its conversation (the
   *  bridge's `transcriptCleared`), and the row keys that clear dropped:
   *  rows from then or before are never retained or relayed again, which a
   *  Collab snapshot (the whole session file) would otherwise bring back. */
  #cleared = new Map<string, number>();
  #clearedRows = new Map<string, Set<string>>();
  /** Per session, the rows moves of its active branch dropped
   *  (`transcriptRewound`) that no later frame brought back, oldest first:
   *  each replay names them, so a phone that missed a move drops them too. */
  #rewound = new Map<string, Set<string>>();
  /** Per-session interactions still awaiting an answer, keyed by id, replayed so
   *  a (re)connecting client is asked again. Settled by `interactionEnd` or by a
   *  forwarded phone answer. */
  #pending = new Map<string, Map<string, InteractionFrame>>();
  /** Per session, the ids of the {@link #pending} questions its prompt-control
   *  bridge asked itself (omp's plan review). Their answers go to that bridge,
   *  not to the Collab room, and they live as long as it does, whatever
   *  becomes of the room. */
  #bridgeAsks = new Map<string, Set<string>>();
  /** Per session, the latest `attention` no frame has settled yet (see
   *  `attentionSettledBy`), replayed so a (re)connecting client still sees
   *  what the session waits on the user for. */
  #waits = new Map<string, AttentionFrame>();
  /** Per session, the wait its `state` tells of, and since when: a dialog only
   *  the desk shows, or a failed request held until a set time. The desk rule
   *  covers it like an attention. */
  #stateWaits = new Map<string, { key: string; since: number }>();
  /** Per session, the last `at` an attention was stamped with. */
  #waitStamps = new Map<string, number>();
  /** Decides when the user saw a session's wait at the desk. */
  readonly #desk: DeskSeen;
  /** The bridge conn whose terminal focus each session's desk rule follows. */
  #focusConns = new Map<string, IpcConn>();
  /** Per session, the `at` of the attention the user saw at the desk,
   *  replayed with it so a (re)connecting phone does not flag that wait. */
  #deskSeenAt = new Map<string, number>();
  /** Per-session retained images (init + chunks). A (re)connecting client's
   *  replay only announces them (`deferred`); `mediaFetch` sends one in full.
   *  Bounded per session by MEDIA_RETAIN_BYTES. */
  #media = new Map<string, Map<string, RetainedMedia>>();
  /** Per-session whole output of the calls whose card shows only its head;
   *  `toolOutputFetch` sends one. */
  readonly #toolOutputs = new ToolOutputs();
  /** The local files replies embed; `embedFetch` sends one. */
  readonly #embeds = new EmbedFiles();
  /** Phone prompts delivered to each session's omp and not yet taken in. */
  readonly #prompts = new PromptTracker();
  /** Control frames other than prompts already acted on, by `clientId`. */
  readonly #controlIds = new ControlIds();
  #clients = new Set<ServerWebSocket<undefined>>();
  #sinks = new Set<(msg: ClientMessage) => void>();
  /** The latest plan-usage reading, replayed so a (re)connecting phone has it. */
  #usage: UsageFrame | undefined;
  #http: Server<undefined> | undefined;
  readonly #spawn: (opts: SpawnOptions) => SpawnResult | Promise<SpawnResult>;
  readonly #agentDir: string;
  readonly #hidePrompts: readonly RegExp[];
  readonly #spawnIn: SpawnTarget;
  readonly #resumeHeld: (sessionId: string) => Promise<boolean>;
  readonly #diagnostic: AgentDiagnosticSink;
  readonly #notifyPolicy: NotifyPolicy;
  readonly #modelNames: ModelNames;
  /** What waits for the session list to be confirmed (`whenListed`), in
   *  order; undefined once it is. */
  #unlisted: (() => void)[] | undefined;
  #cancelListHold: (() => void) | undefined;

  constructor(cfg: AgentConfig) {
    this.#cfg = cfg;
    this.#spawn = cfg.spawn ?? spawnSession;
    this.#agentDir = cfg.agentDir ?? ompAgentDir();
    this.#hidePrompts = hidePromptPatterns(cfg.hidePrompts ?? []);
    this.#spawnIn = cfg.spawnIn ?? "terminal";
    this.#resumeHeld =
      cfg.resumeHeld ??
      ((sessionId) => resumeHeld(sessionId, { ompBin: cfg.ompBin }));
    this.#diagnostic = cfg.diagnostic ?? noAgentDiagnostic;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
    this.#notifyPolicy = cfg.notifyPolicy ?? new NotifyPolicy();
    this.#modelNames = cfg.modelNames ?? new ModelNames();
    if (cfg.sessionsListed) {
      this.#unlisted = [];
      const confirm = () => this.#confirmList();
      this.#cancelListHold = this.#scheduler.setTimer(confirm, LIST_HOLD_MS);
      cfg.sessionsListed.then(confirm, confirm);
    }
    this.#desk = new DeskSeen({
      wait: (sessionId) => this.#deskWait(sessionId),
      seen: (sessionId, wait) => this.#seenAtDesk(sessionId, wait),
      idleMs: cfg.hostIdleMs,
      scheduler: this.#scheduler,
    });
    this.#ipc = new IpcServer({
      token: cfg.token,
      reloadToken: cfg.reloadToken,
      onTokenReloaded: () => this.#diagnostic({ event: "ipc_token_reloaded" }),
      onAuthFailure: (code) =>
        this.#diagnostic({
          event: "ipc_session_rejected",
          code:
            code === "token-mismatch"
              ? "authentication-failed"
              : "handshake-invalid",
        }),
    });
  }

  /** The dev client's TCP port (resolves `port: 0`); throws unless it is enabled and started. */
  get boundPort(): number {
    const port = this.#http?.port;
    if (port === undefined) throw new Error("dev client not listening");
    return port;
  }

  async start(): Promise<void> {
    this.#startedAt = Date.now();
    this.#registry.onChange(() => this.#broadcastSnapshot());

    this.#ipc.onConnection((conn) => this.#onSession(conn));
    await this.#ipc.listen(this.#cfg.ipcPath);

    const dev = this.#cfg.devClient;
    if (!dev) return;
    const self = this;
    this.#http = Bun.serve({
      hostname: "127.0.0.1",
      port: dev.port,
      // Authenticate before upgrading: a rejected request is never upgraded, so
      // it never reaches `open` and never receives the replay.
      fetch(req, server) {
        const origin = req.headers.get("origin");
        if (origin !== null && !dev.allowedOrigins.includes(origin))
          return new Response("Forbidden", { status: 403 });
        const secret = devClientSecretOffered(
          req.headers.get("sec-websocket-protocol"),
        );
        if (secret === undefined || !credentialMatches(secret, dev.secret))
          return new Response("Unauthorized", { status: 401 });
        // Select one offered protocol: a browser fails the handshake unless the
        // response names one it offered. Never echo the secret-bearing entry.
        const upgraded = server.upgrade(req, {
          headers: { "Sec-WebSocket-Protocol": DEV_CLIENT_PROTOCOL },
        });
        if (upgraded) return undefined;
        return new Response("Upgrade Required", {
          status: 426,
          headers: { Upgrade: "websocket" },
        });
      },
      websocket: {
        open(ws) {
          self.#clients.add(ws);
          self.#diagnostic({ event: "client_connected" });
          self.whenListed(() => {
            if (!self.#clients.has(ws)) return;
            for (const msg of self.replay()) ws.send(JSON.stringify(msg));
          });
        },
        message(_ws, raw) {
          self.#onClientMessage(raw);
        },
        close(ws) {
          self.#clients.delete(ws);
          self.#diagnostic({ event: "client_disconnected" });
        },
      },
    });
  }

  async stop(): Promise<void> {
    this.#http?.stop(true);
    this.#cancelListHold?.();
    this.#cancelListHold = undefined;
    this.#unlisted = undefined;
    for (const cancel of this.#graceTimers.values()) cancel();
    this.#graceTimers.clear();
    for (const cancel of this.#catalogWaits.values()) cancel();
    this.#catalogWaits.clear();
    for (const { cancel } of this.#spawnStarts.values()) cancel();
    this.#spawnStarts.clear();
    for (const cancel of this.#feedReturns.values()) cancel();
    this.#feedReturns.clear();
    for (const cancel of this.#windowWaits.values()) cancel();
    this.#windowWaits.clear();
    this.#desk.stop();
    await this.#ipc.close();
  }

  #onSession(conn: IpcConn): void {
    let sessionId: string | undefined;
    let role: "feed" | "prompt-control" = "feed";
    conn.onRejected((rejection) =>
      this.#diagnostic({
        event: "ipc_frame_skipped",
        ...(sessionId === undefined ? {} : { sessionId }),
        ...rejection,
      }),
    );
    conn.onFrame((f) => {
      if (f.t === "hello") {
        if (sessionId) {
          if (f.session.id === sessionId)
            this.#relocate(conn, role, sessionId, f.session);
          return;
        }
        // A handshake-authenticated bridge already proved the token; one that
        // predates the handshake must present it in its hello.
        const presented = f.token;
        const current =
          conn.authenticated ||
          (presented !== undefined &&
            credentialMatches(presented, this.#cfg.token));
        if (!current) {
          this.#diagnostic({
            event: "ipc_session_rejected",
            code: "authentication-failed",
          });
          conn.close();
          return;
        }
        sessionId = f.session.id;
        this.#capabilities.set(conn, new Set(f.capabilities));
        void this.#modelNames.learn([[f.session.modelId, f.session.modelName]]);
        if (f.role === "prompt-control") {
          role = "prompt-control";
          const previous = this.#promptControls.get(sessionId);
          // Two live omp processes on one id (a desk resume of a session
          // still open elsewhere): the holder keeps it. Closing either would
          // make its bridge reconnect and take the session back, and the two
          // would trade it twice a second. The newcomer waits, connected and
          // unused, and takes over when the holder goes. Only a new bridge of
          // the holder's own process replaces it.
          if (
            previous !== undefined &&
            previous !== conn &&
            this.#promptControlMeta.get(sessionId)?.pid !== f.session.pid
          ) {
            this.#parked.set(conn, {
              sessionId,
              role,
              meta: f.session,
              latest: new Map(),
            });
            this.#diagnostic({ event: "ipc_session_parked", sessionId, role });
            return;
          }
          this.#takePromptControl(conn, sessionId, f.session);
          if (previous && previous !== conn) previous.close();
          return;
        }
        const replaced = this.#conns.get(sessionId);
        this.#conns.set(sessionId, conn);
        this.#backfills.set(conn, []);
        this.#awaitWindow(sessionId);
        this.#cancelFeedReturn(sessionId);
        // A resumed omp keeps the session id, so its bridge can say hello
        // before the old process's bridge is gone. The replaced conn stays
        // open: closed, its bridge would reconnect and take the session back,
        // and two live bridges would trade it on every retry. The ownership
        // checks on `bye` and close keep it from deregistering the session.
        // One of another process waits: it takes the session back when this
        // one goes first (two live omps on one id).
        if (replaced && replaced !== conn) {
          const held = this.#registry.get(sessionId);
          if (held && held.pid !== f.session.pid)
            this.#parkFeed(replaced, sessionId, held);
          this.#forgetProcess(sessionId);
        }
        this.#registry.upsert(f.session);
        this.#awaitCatalog(conn, sessionId);
        this.#sendSpawnStart(sessionId, f.session.spawnId);
        this.#diagnostic({
          event: "ipc_session_connected",
          sessionId,
          role,
        });
        return;
      }
      if (!sessionId) return;
      if (f.t === "promptsHeld") {
        if (f.sessionId === sessionId) this.#takeHeld(sessionId, f.prompts);
        if (this.#promptControls.get(sessionId) === conn)
          this.#knowPrompts(sessionId);
        return;
      }
      // Sent right after the hello, when omp holds any.
      if (this.#promptControls.get(sessionId) === conn)
        this.#knowPrompts(sessionId);
      if (this.#backfills.has(conn) && this.#takeBackfill(conn, sessionId, f))
        return;
      if (f.t === "focus") {
        // A parked bridge is another omp's terminal on a session it does not
        // hold: what it shows is not what the phone is told about.
        if (f.sessionId !== sessionId || this.#parked.has(conn)) return;
        this.#focusConns.set(sessionId, conn);
        this.#desk.focus(sessionId, f.focused);
        return;
      }
      if (f.t === "promptExpanded") {
        // A parked bridge was handed no prompt.
        if (f.sessionId === sessionId && !this.#parked.has(conn))
          this.#prompts.expanded(sessionId, f.clientId, f.text);
        return;
      }
      if (f.t === "branchLeaf") {
        if (
          f.sessionId !== sessionId ||
          this.#promptControls.get(sessionId) !== conn
        )
          return;
        this.#branchLeaves.set(sessionId, f);
        this.#branchFollowers.get(sessionId)?.(f);
        return;
      }
      if (f.t === "deskWait") {
        if (
          f.sessionId !== sessionId ||
          this.#promptControls.get(sessionId) !== conn
        )
          return;
        if (f.text === undefined) this.#deskDialogs.delete(sessionId);
        else
          this.#deskDialogs.set(sessionId, {
            text: f.text,
            asked: (this.#pending.get(sessionId)?.size ?? 0) > 0,
          });
        this.#restateState(sessionId);
        return;
      }
      if (f.t === "promptCache") {
        if (
          f.sessionId !== sessionId ||
          this.#promptControls.get(sessionId) !== conn
        )
          return;
        if (f.cache === undefined) this.#promptCaches.delete(sessionId);
        else this.#promptCaches.set(sessionId, f.cache);
        this.#restateState(sessionId);
        return;
      }
      // Prompt-control conns emit a whitelist (the singletons a Collab session
      // lacks, resource results, control errors); they carry no feed frames.
      if (role === "prompt-control") {
        // Inbound, a prompt-control conn drives prompt + model/resource controls;
        // outbound it may relay ONLY the catalog, the async-job snapshot, the
        // session's modes and commands, its `/clear`s, resource results,
        // control errors, and the questions it asks itself (omp's plan
        // review) — never the feed frames (state/msg/tool/bye) Collab
        // already owns.
        const parked = this.#parked.get(conn);
        if (f.t === "interaction" || f.t === "interactionEnd") {
          // A bridge from before 2026-12-23 ignores the answer: the phone
          // would lose the question to it, so only the desk is asked.
          if (!this.#capabilities.get(conn)?.has("interactionReply")) return;
          if (parked) keepParked(parked, f);
          else if (this.#promptControls.get(sessionId) === conn)
            this.#relayBridgeAsk(f);
          return;
        }
        if (parked) {
          // Kept for when it takes over; its controls answer nothing yet.
          if (
            f.t === "modelCatalog" ||
            f.t === "jobs" ||
            f.t === "modes" ||
            f.t === "commands" ||
            f.t === "transcriptCleared"
          )
            keepParked(parked, f);
          return;
        }
        if (
          f.t === "modelCatalog" ||
          f.t === "jobs" ||
          f.t === "modes" ||
          f.t === "commands" ||
          f.t === "transcriptCleared" ||
          f.t === "transcriptRewound" ||
          f.t === "rewound" ||
          f.t === "sessionTree" ||
          f.t === "resourceProgress" ||
          f.t === "resourceReady" ||
          f.t === "resourceError" ||
          f.t === "controlError"
        ) {
          this.#relayToClients(f);
        }
        return;
      }
      if (f.t === "bye") {
        // Only the session's current conn may deregister it: a replaced
        // bridge's shutdown `bye` can land after its replacement's hello.
        if (f.sessionId !== sessionId || this.#conns.get(sessionId) !== conn)
          return;
        this.#leaveFeed(sessionId, f);
        return;
      }
      if (
        f.t === "state" ||
        f.t === "attention" ||
        f.t === "msg" ||
        f.t === "tool" ||
        f.t === "jobs" ||
        f.t === "interaction" ||
        f.t === "interactionEnd" ||
        f.t === "modelCatalog" ||
        f.t === "modes" ||
        f.t === "commands" ||
        f.t === "resourceProgress" ||
        f.t === "resourceReady" ||
        f.t === "resourceError" ||
        f.t === "mediaInit" ||
        f.t === "mediaChunk" ||
        f.t === "mediaError" ||
        f.t === "controlError" ||
        f.t === "transcriptCleared" ||
        f.t === "transcriptRewound" ||
        f.t === "rewound" ||
        f.t === "sessionTree"
      ) {
        // A parked omp's rows still belong to the conversation both show.
        const parked = this.#parked.get(conn);
        if (parked && OWN_STATE[f.t]) keepParked(parked, f);
        else this.#relayToClients(f);
      }
    });
    conn.onClose(() => {
      if (!sessionId) return;
      this.#capabilities.delete(conn);
      this.#backfills.delete(conn);
      this.#catalogWaits.get(conn)?.();
      this.#catalogWaits.delete(conn);
      if (this.#focusConns.get(sessionId) === conn) {
        this.#focusConns.delete(sessionId);
        this.#desk.forget(sessionId);
      }
      this.#diagnostic({
        event: "ipc_session_disconnected",
        sessionId,
        role,
      });
      if (this.#parked.delete(conn)) return;
      if (role === "prompt-control") {
        if (this.#promptControls.get(sessionId) !== conn) return;
        this.#promptControls.delete(sessionId);
        this.#spawnIds.delete(sessionId);
        this.#promptControlMeta.delete(sessionId);
        this.#branchLeaves.delete(sessionId);
        this.#deskDialogs.delete(sessionId);
        this.#promptCaches.delete(sessionId);
        this.#graceTimers.get(sessionId)?.();
        this.#graceTimers.delete(sessionId);
        this.#graceExpired.delete(sessionId);
        // The prompts this bridge was handed and omp had not taken in are
        // gone with it, also when another omp's bridge takes over. (One whose
        // omp lives on names them again when it reconnects.)
        this.#failPrompts(sessionId);
        this.#withdrawBridgeAsks(sessionId);
        const next = this.#nextParked(sessionId, "prompt-control");
        if (next) {
          this.#takePromptControl(next.conn, sessionId, next.meta);
          for (const frame of next.latest.values())
            if (frame.t === "interaction") this.#relayBridgeAsk(frame);
            else this.#relayToClients(frame);
          return;
        }
        // The catalog, jobs, modes and commands came from this bridge; with
        // it gone nothing keeps them current, and a roomless run (`omp -p`)
        // would hold them for the agent's lifetime.
        this.#dropControlFrames(sessionId);
        if (!this.#collab.has(sessionId)) {
          this.#hadPromptControl.delete(sessionId);
          this.#forgetClear(sessionId);
          if (!this.#conns.has(sessionId)) this.#forgetWindow(sessionId);
        }
        // The session's controls left with the bridge.
        this.#broadcastSnapshot();
        return;
      }
      // No `bye` came: the bridge may only have lost its link and be back.
      if (this.#conns.get(sessionId) === conn) this.#loseFeed(sessionId);
    });
  }

  /**
   * The connection of `sessionId`'s feed bridge closed without a `bye`. One
   * whose omp was working is not let go unexplained: when that process is gone
   * the phones hear that it died, and while it runs its bridge gets
   * {@link FEED_RETURN_MS} to come back. Any other leaves the list at once.
   */
  #loseFeed(sessionId: string): void {
    const pid = this.#registry.get(sessionId)?.pid;
    const last = this.#history.get(sessionId)?.get("state");
    const working =
      last?.t === "state" && (last.streaming || last.busy !== undefined);
    const parked = [...this.#parked.values()].some(
      (other) => other.sessionId === sessionId && other.role === "feed",
    );
    if (!working || pid === undefined || parked) {
      this.#leaveFeed(sessionId);
      return;
    }
    const alive = this.#cfg.ompAlive ?? processAlive;
    const leave = (): void =>
      this.#leaveFeed(
        sessionId,
        alive(pid) ? undefined : { t: "bye", sessionId, unexpected: true },
      );
    if (!alive(pid)) {
      leave();
      return;
    }
    this.#conns.delete(sessionId);
    // A bridge that returns names its prompts and asks its questions again.
    this.#forgetProcess(sessionId);
    this.#feedReturns.set(
      sessionId,
      this.#scheduler.setTimer(() => {
        this.#feedReturns.delete(sessionId);
        leave();
      }, FEED_RETURN_MS),
    );
    this.#broadcastSnapshot();
  }

  #cancelFeedReturn(sessionId: string): void {
    this.#feedReturns.get(sessionId)?.();
    this.#feedReturns.delete(sessionId);
  }

  /** The feed bridge holding `sessionId` left: the bridge of another live omp
   *  on it takes it back, with the transcript both share, else the session
   *  leaves the list. When its omp ended, `bye` tells the phones so first: an
   *  open one then says it ended instead of closing. */
  #leaveFeed(sessionId: string, bye?: ByeFrame): void {
    this.#conns.delete(sessionId);
    const next = this.#nextParked(sessionId, "feed");
    if (!next) {
      // Ahead of the list without it, while the phone still shows it.
      if (bye && !this.#movedOn(sessionId)) this.#relayToClients(bye);
      this.#dropRetained(sessionId);
      this.#forgetClear(sessionId);
      this.#spawnIds.delete(sessionId);
      this.#registry.remove(sessionId);
      return;
    }
    this.#forgetProcess(sessionId);
    this.#conns.set(sessionId, next.conn);
    this.#registry.upsert(next.meta);
    this.#awaitCatalog(next.conn, sessionId);
    this.#diagnostic({
      event: "ipc_session_connected",
      sessionId,
      role: "feed",
    });
    for (const frame of next.latest.values()) this.#relayToClients(frame);
  }

  /** Whether omp moved the listed `sessionId` to a new id in the same process
   *  (`SessionMeta.movedFrom`): the phones follow it there. The new id's
   *  bridge says hello before the old one says `bye`. */
  #movedOn(sessionId: string): boolean {
    const pid = this.#registry.get(sessionId)?.pid;
    return this.#registry
      .list()
      .some(({ meta }) => meta.movedFrom === sessionId && meta.pid === pid);
  }

  /** `conn` loses the session it held to the bridge of a newer omp: keep it
   *  waiting, with what it told of its omp so far. */
  #parkFeed(conn: IpcConn, sessionId: string, meta: SessionMeta): void {
    const latest = new Map<string, UplinkFrame>();
    const history = this.#history.get(sessionId);
    for (const key of SINGLETON_KEYS) {
      const frame = history?.get(key);
      if (frame) latest.set(key, frame);
    }
    const wait = this.#waits.get(sessionId);
    if (wait) latest.set("attention", wait);
    for (const [id, asked] of this.#pending.get(sessionId) ?? [])
      latest.set(`interaction:${id}`, asked);
    this.#parked.set(conn, { sessionId, role: "feed", meta, latest });
    this.#diagnostic({ event: "ipc_session_parked", sessionId, role: "feed" });
  }

  /** A connected bridge said hello again: its session moved to another folder
   *  (omp's `/move`) under the same id. List it there. */
  #relocate(
    conn: IpcConn,
    role: "feed" | "prompt-control",
    sessionId: string,
    meta: SessionMeta,
  ): void {
    const parked = this.#parked.get(conn);
    if (parked) parked.meta = meta;
    else if (role === "prompt-control") {
      if (this.#promptControls.get(sessionId) !== conn) return;
      this.#promptControlMeta.set(sessionId, meta);
      this.#broadcastSnapshot();
    } else if (this.#conns.get(sessionId) === conn) this.#registry.upsert(meta);
  }

  /**
   * A frame of a feed bridge whose backfill is not over yet. Its rows are
   * marked and wait here until the last; that one may be missing (a row too
   * long for the link is skipped), so the bridge's next frame ends them too.
   * A bridge from before the marks sends its rows as live ones. True when `f`
   * was taken.
   */
  #takeBackfill(conn: IpcConn, sessionId: string, f: Frame): boolean {
    const rows = this.#backfills.get(conn) ?? [];
    const row = f.t === "msg" || f.t === "tool" ? f : undefined;
    if (row?.backfill !== undefined) {
      const { backfill, ...bare } = row;
      rows.push(bare);
      if (backfill === "more") return true;
    }
    this.#backfills.delete(conn);
    // The bridge named the prompts its omp holds ahead of its rows.
    this.#promptsKnown.add(sessionId);
    if (rows.length > 0 || (row === undefined && !this.#read.has(sessionId)))
      this.#takeHistory(sessionId, rows, false);
    return row?.backfill !== undefined;
  }

  /** `sessionId` came up: its history and its bridge's word on its prompts
   *  are due. When they do not come, the phones get a window without. */
  #awaitWindow(sessionId: string): void {
    if (
      this.#windowWaits.has(sessionId) ||
      (this.#read.has(sessionId) && this.#promptsKnown.has(sessionId))
    )
      return;
    this.#windowWaits.set(
      sessionId,
      this.#scheduler.setTimer(() => {
        this.#windowWaits.delete(sessionId);
        this.#promptsKnown.add(sessionId);
        if (!this.#read.has(sessionId)) {
          this.#unread.add(sessionId);
          const clientIds = this.#unshown(sessionId);
          if (clientIds.length > 0)
            this.#emit({ t: "promptsQueued", sessionId, clientIds });
        }
        this.#emitWindow(sessionId);
      }, WINDOW_WAIT_MS),
    );
  }

  /** The session's history is read: nothing more is due once its prompts are
   *  known too. */
  #historyRead(sessionId: string): void {
    this.#read.add(sessionId);
    this.#unread.delete(sessionId);
    if (this.#promptsKnown.has(sessionId)) this.#endWindowWait(sessionId);
  }

  /** The session's bridge reported the prompts its omp holds, or that it
   *  holds none. A window sent before that could settle none. */
  #knowPrompts(sessionId: string): void {
    if (this.#promptsKnown.has(sessionId)) return;
    this.#promptsKnown.add(sessionId);
    if (!this.#read.has(sessionId)) return;
    this.#endWindowWait(sessionId);
    this.#emitWindow(sessionId);
  }

  /** The prompts of a session whose history is not read that no row here
   *  names: also those omp took in, whose rows may still come. */
  #unshown(sessionId: string): string[] {
    const history = this.#history.get(sessionId);
    return this.#prompts
      .held(sessionId)
      .map(({ clientId }) => clientId)
      .filter((clientId) => {
        const known = this.#prompts.repeat(sessionId, clientId);
        return !(
          known?.kind === "taken" &&
          known.echo !== undefined &&
          history?.has(transcriptRowKey(known.echo))
        );
      });
  }

  #endWindowWait(sessionId: string): void {
    this.#windowWaits.get(sessionId)?.();
    this.#windowWaits.delete(sessionId);
  }

  /** The session is gone: nothing about its history is known or due. */
  #forgetWindow(sessionId: string): void {
    this.#read.delete(sessionId);
    this.#unread.delete(sessionId);
    this.#promptsKnown.delete(sessionId);
    this.#endWindowWait(sessionId);
  }

  /** Send every client the session's window ({@link #window}). */
  #emitWindow(sessionId: string): void {
    const { frames, images } = this.#window(sessionId);
    for (const frame of frames) this.#emit(frame);
    for (const frame of images) this.#emit(frame);
  }

  /** `sessionId`'s bridge names the phone prompts its omp was handed, which a
   *  restarted host-agent forgot: record them again, name the ones omp took
   *  in on their messages, and tell the phones which ones still wait. */
  #takeHeld(sessionId: string, held: readonly HeldPrompt[]): void {
    const known = new Set(this.#prompts.waiting(sessionId));
    this.#prompts.restore(sessionId, held);
    // A Collab snapshot can bring the messages before the bridge is back.
    const history = this.#history.get(sessionId);
    for (const [key, frame] of history ?? []) {
      if (
        frame.t !== "msg" ||
        frame.role !== "user" ||
        frame.kind !== undefined ||
        frame.clientId !== undefined
      )
        continue;
      const clientId = this.#prompts.claimRestored(
        sessionId,
        frame.text,
        frame.at,
      );
      if (clientId === undefined) continue;
      const named = { ...frame, clientId };
      history?.set(key, named);
      this.#prompts.echoed(named);
      this.#emit(named);
    }
    const clientIds = this.#prompts
      .waiting(sessionId)
      .filter((clientId) => !known.has(clientId));
    if (clientIds.length > 0)
      this.#emit({ t: "promptsQueued", sessionId, clientIds });
  }

  /** The omp holding `sessionId`'s waiting prompts is gone: forget them, so a
   *  resend goes through, and tell the phones they were not delivered. While
   *  the session's prompt-control bridge is connected, its omp lives on and
   *  keeps them, whatever became of its Collab room. */
  #failPrompts(sessionId: string): void {
    if (this.#promptControls.has(sessionId)) return;
    for (const clientId of this.#prompts.drop(sessionId))
      this.#emit({
        t: "controlError",
        sessionId,
        action: "prompt",
        code: "control-failed",
        message: PROMPT_LOST,
        clientId,
      });
  }

  /** Make `conn` the session's prompt control: prompts, model and resource
   *  controls go to it, its hello meta lists the session, and the session
   *  list offers its controls. */
  #takePromptControl(
    conn: IpcConn,
    sessionId: string,
    meta: SessionMeta,
  ): void {
    // Those of the bridge it replaces, which asks them again if they wait,
    // and says again which desk dialog does, and its prompt cache.
    this.#withdrawBridgeAsks(sessionId);
    this.#deskDialogs.delete(sessionId);
    this.#promptCaches.delete(sessionId);
    this.#restateState(sessionId);
    this.#promptControls.set(sessionId, conn);
    this.#awaitWindow(sessionId);
    this.#hadPromptControl.add(sessionId);
    this.#promptControlMeta.set(sessionId, meta);
    this.#startGrace(sessionId);
    if (meta.spawnId) this.#spawnIds.set(sessionId, meta.spawnId);
    this.#broadcastSnapshot();
    this.#awaitCatalog(conn, sessionId);
    conn.send({ t: "promptControlReady", sessionId, accepts: ACCEPTS });
    this.#sendSpawnStart(sessionId, meta.spawnId);
    this.#diagnostic({
      event: "ipc_session_connected",
      sessionId,
      role: "prompt-control",
    });
  }

  /** Wait for the session's catalog from `conn`, the bridge its controls
   *  reach: past {@link CATALOG_GRACE_MS} without one, the phones are told the
   *  session has none (an empty catalog), so none waits for it. */
  #awaitCatalog(conn: IpcConn, sessionId: string): void {
    this.#catalogWaits.get(conn)?.();
    this.#catalogWaits.set(
      conn,
      this.#scheduler.setTimer(() => {
        this.#catalogWaits.delete(conn);
        const target =
          this.#promptControls.get(sessionId) ?? this.#conns.get(sessionId);
        if (
          target !== conn ||
          this.#history.get(sessionId)?.has("modelCatalog")
        )
          return;
        this.#relayToClients({
          t: "modelCatalog",
          sessionId,
          models: [],
          roles: [],
        });
      }, CATALOG_GRACE_MS),
    );
  }

  /** Hold a phone spawn's `start` for its `spawnId` until the new session's
   *  bridge can take it, for at most {@link SPAWN_START_HOLD_MS}. */
  #holdSpawnStart(spawnId: string, start: SpawnStart): void {
    this.#dropSpawnStart(spawnId);
    const cancel = this.#scheduler.setTimer(() => {
      this.#spawnStarts.delete(spawnId);
      this.#lateStarts.set(spawnId, start);
      for (const oldest of this.#lateStarts.keys()) {
        if (this.#lateStarts.size <= LATE_STARTS_MAX) break;
        this.#lateStarts.delete(oldest);
      }
    }, SPAWN_START_HOLD_MS);
    this.#spawnStarts.set(spawnId, { start, cancel });
  }

  #dropSpawnStart(spawnId: string): void {
    this.#spawnStarts.get(spawnId)?.cancel();
    this.#spawnStarts.delete(spawnId);
    this.#lateStarts.delete(spawnId);
  }

  /** A bridge of the session a phone spawned is ready for its controls: put
   *  the session in the mode the spawn asked for, once. A bridge without
   *  `setMode` cannot, and one that came up too late no longer does: the user
   *  may have gone on without it. The phone is told either way. */
  #sendSpawnStart(sessionId: string, spawnId: string | undefined): void {
    if (spawnId === undefined) return;
    const late = this.#lateStarts.get(spawnId);
    if (late) {
      this.#lateStarts.delete(spawnId);
      const slow = "omp took too long to start, so";
      const goal = late.mode === "goal" ? late.objective : "";
      this.#emit({
        t: "controlError",
        sessionId,
        action: "setMode",
        code: "control-failed",
        message:
          late.mode === "plan"
            ? `${slow} plan mode was not turned on.`
            : `${slow} this goal was not set: ${
                goal.length <= OBJECTIVE_SHOWN
                  ? goal
                  : `${goal.slice(0, OBJECTIVE_SHOWN - 1)}…`
              }`,
      });
      return;
    }
    const held = this.#spawnStarts.get(spawnId);
    if (!held) return;
    this.#dropSpawnStart(spawnId);
    const { start } = held;
    this.#deliverCapable({
      t: "setMode",
      sessionId,
      request:
        start.mode === "plan"
          ? { mode: "plan", action: "enter" }
          : { mode: "goal", action: "enter", objective: start.objective },
    });
  }

  /** The oldest bridge parked behind the session's holder of `role`, removed
   *  from the parked set. */
  #nextParked(
    sessionId: string,
    role: ParkedBridge["role"],
  ): (ParkedBridge & { conn: IpcConn }) | undefined {
    for (const [conn, parked] of this.#parked) {
      if (parked.sessionId !== sessionId || parked.role !== role) continue;
      this.#parked.delete(conn);
      return { ...parked, conn };
    }
    return undefined;
  }

  /** Relay a question the session's prompt-control bridge asks itself, or
   *  its end, and note whose it is: its answer goes back to that bridge. */
  #relayBridgeAsk(frame: InteractionFrame | InteractionEndFrame): void {
    const { sessionId, id } = frame;
    if (frame.t === "interactionEnd") {
      if (!this.#takeBridgeAsk(sessionId, id)) return;
    } else {
      let asks = this.#bridgeAsks.get(sessionId);
      if (!asks) {
        asks = new Set();
        this.#bridgeAsks.set(sessionId, asks);
      }
      asks.add(id);
    }
    this.#relayToClients(frame);
  }

  /** Whether `id` is an open question the session's prompt-control bridge
   *  asked; it then no longer is. */
  #takeBridgeAsk(sessionId: string, id: string): boolean {
    const asks = this.#bridgeAsks.get(sessionId);
    if (!asks?.delete(id)) return false;
    if (asks.size === 0) this.#bridgeAsks.delete(sessionId);
    return true;
  }

  /** The bridge that asked them is gone: nobody takes the answers. */
  #withdrawBridgeAsks(sessionId: string): void {
    for (const id of this.#bridgeAsks.get(sessionId) ?? [])
      this.#relayBridgeAsk({
        t: "interactionEnd",
        sessionId,
        id,
        reason: "cancelled",
      });
  }

  /** Forget what the session's room or feed was asking; the questions of its
   *  prompt-control bridge stay with that bridge. */
  #dropPending(sessionId: string): void {
    const asks = this.#bridgeAsks.get(sessionId);
    const pending = this.#pending.get(sessionId);
    if (!asks || !pending) {
      this.#pending.delete(sessionId);
      return;
    }
    for (const id of pending.keys()) if (!asks.has(id)) pending.delete(id);
  }

  /** Forget the singletons a session's prompt-control bridge sent. An IPC
   *  feed sends its own, so a session with one keeps them. */
  #dropControlFrames(sessionId: string): void {
    if (this.#conns.has(sessionId)) return;
    const history = this.#history.get(sessionId);
    if (!history) return;
    for (const key of CONTROL_KEYS) history.delete(key);
    if (history.size === 0) this.#history.delete(sessionId);
    // Nothing switches fast mode or tells of a desk dialog now.
    this.#restateState(sessionId);
  }

  /** A Collab session's `state` with what only its bridge knows: the desk-only
   *  dialog omp waits in, its prompt cache, and the fast mode it last told in
   *  the catalog. That one is left out while the two name different models,
   *  until the one behind has caught up. */
  #withBridgeState(frame: StateFrame): StateFrame {
    const { sessionId, modelId } = frame;
    if (this.#conns.has(sessionId)) return frame;
    const catalog = this.#history.get(sessionId)?.get("modelCatalog");
    const fast =
      catalog?.t === "modelCatalog" &&
      (modelId === undefined || modelId === catalog.currentId)
        ? catalog.currentFast
        : undefined;
    const dialog = this.#deskDialogs.get(sessionId);
    const promptCache = this.#promptCaches.get(sessionId);
    const {
      fastMode: _fastMode,
      deskWait: _deskWait,
      promptCache: _promptCache,
      ...state
    } = frame;
    return {
      ...state,
      ...(promptCache === undefined ? {} : { promptCache }),
      ...(fast === undefined ? {} : { fastMode: fast }),
      ...(dialog === undefined || dialog.asked
        ? {}
        : { deskWait: dialog.text }),
    };
  }

  /** What a Collab session's bridge knows of it changed, or the bridge went:
   *  send its last `state` again when that changes what it shows. */
  #restateState(sessionId: string): void {
    const history = this.#history.get(sessionId);
    const last = history?.get("state");
    if (last?.t !== "state") return;
    const state = this.#withBridgeState(last);
    if (
      state.fastMode === last.fastMode &&
      state.deskWait === last.deskWait &&
      state.promptCache === last.promptCache
    )
      return;
    history?.set("state", state);
    this.#noteStateWait(state);
    this.#emit(state);
    this.#desk.changed(sessionId);
  }

  /** Note the wait a session's `state` tells of; the same one keeps its start. */
  #noteStateWait({ sessionId, deskWait, busy, busyUntil }: StateFrame): void {
    const key =
      deskWait !== undefined
        ? `desk:${deskWait}`
        : busy === "retrying" && busyUntil !== undefined
          ? "retry"
          : undefined;
    if (key === undefined) this.#stateWaits.delete(sessionId);
    else if (this.#stateWaits.get(sessionId)?.key !== key)
      this.#stateWaits.set(sessionId, { key, since: Date.now() });
  }

  #onClientMessage(raw: string | Buffer): void {
    let json: unknown;
    try {
      json = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      this.#diagnostic({
        event: "client_frame_rejected",
        code: "invalid-json",
      });
      return;
    }
    const parsed = DownlinkFrame.safeParse(json);
    if (!parsed.success) {
      this.#diagnostic({
        event: "client_frame_rejected",
        code: "invalid-frame",
      });
      return;
    }
    // A loopback client is replayed on open; `sync` is a sealed-transport request.
    if (parsed.data.t === "sync") return;
    this.deliverDownlink(parsed.data);
  }

  /** The current machine-local session list snapshot as an object. A session
   *  whose bridge is connected lists that bridge's capabilities as its
   *  `controls`. */
  snapshot(): SessionsFrame {
    const listed = new Set<string>();
    const sessions = this.#registry.list().map((e) => {
      listed.add(e.meta.id);
      // A collab session's registry meta lacks what only the bridge knows: the
      // phone's spawn nonce and the id omp moved the session off. Restore them
      // from the bridge hello so the PWA can match the session it started and
      // follow one that moved. Its folder is the bridge's too: `/move` changes
      // it while the room, and so its meta, stays.
      const bridge = this.#promptControlMeta.get(e.meta.id);
      const spawnId = e.meta.spawnId ?? this.#spawnIds.get(e.meta.id);
      const movedFrom = e.meta.movedFrom ?? bridge?.movedFrom;
      const controls = this.#controls(e.meta.id);
      const { repo: _repo, worktree: _worktree, ...meta } = e.meta;
      return {
        ...meta,
        ...folderOf(bridge ?? e.meta),
        ...this.#modelNameOf(e.meta),
        ...(spawnId ? { spawnId } : {}),
        ...(movedFrom ? { movedFrom } : {}),
        ...(controls ? { controls } : {}),
        ...(this.#relinking.has(e.meta.id) ? { relinking: true as const } : {}),
        ...(this.#roomless.has(e.meta.id) ? { reachable: false as const } : {}),
      };
    });
    // Running sessions with no transcript source (their Collab host stopped or
    // wedged): list them as unreachable rather than let them vanish.
    for (const id of this.#graceExpired) {
      const meta = this.#promptControlMeta.get(id);
      const controls = this.#controls(id);
      if (meta && !listed.has(id))
        sessions.push({
          ...meta,
          ...this.#modelNameOf(meta),
          ...(controls ? { controls } : {}),
          reachable: false,
        });
    }
    return { t: "sessions", sessions, historyAllProjects: true };
  }

  /** The display name of a listed session's model its meta lacks, as this
   *  machine's sessions named it (`ModelNames`); nothing when unknown. */
  #modelNameOf(meta: SessionMeta): { modelName?: string } {
    if (meta.modelName !== undefined || meta.modelId === undefined) return {};
    const modelName = this.#modelNames.nameOf(meta.modelId);
    return modelName === undefined ? {} : { modelName };
  }

  /** The capabilities the hello of the bridge a session's controls reach
   *  declared; undefined while it has none connected. */
  #controls(sessionId: string): string[] | undefined {
    const target =
      this.#promptControls.get(sessionId) ?? this.#conns.get(sessionId);
    return target ? [...(this.#capabilities.get(target) ?? [])] : undefined;
  }

  /** (Re)start the unreachable grace for a prompt-control session. */
  #startGrace(sessionId: string): void {
    this.#graceTimers.get(sessionId)?.();
    this.#graceTimers.set(
      sessionId,
      this.#scheduler.setTimer(() => {
        this.#graceTimers.delete(sessionId);
        this.#graceExpired.add(sessionId);
        this.#broadcastSnapshot();
      }, UNREACHABLE_GRACE_MS),
    );
  }

  /** A (re)connecting client's backfill, bracketed by `replayStart` and
   *  `replayEnd` so a client can retire what it shows that the replay no
   *  longer carries: the session list, then per live session its last
   *  `/clear` (a phone that missed it drops the rows from before it), the
   *  window of its transcript ({@link #window}), its latest state and the
   *  other frames kept one of each, the interactions
   *  still awaiting an answer, a `deferred` announcement of each retained
   *  image of a row sent — never its chunks, which the phone pulls with
   *  `mediaFetch` when it shows the image — and last the attention still
   *  unsettled. The phone triggers this by sending `sync` on
   *  connect/reconnect; the uplink also sends it on every (re)open, and the
   *  loopback dev client gets it on connect. `replayStart` says this agent
   *  acks control frames (`controlAck`), what it supports beyond the original
   *  protocol (`features`) and where it can open a phone spawn
   *  (`vscode` while omp-manager's launch handler file is valid; read on
   *  every replay, it is under 1 KB). `replayEnd` names the `sync` it
   *  answers and lists the phone prompts omp has yet to take in, so that
   *  phone can tell which of its sends never arrived. Those of a session
   *  whose history is not read yet are all listed: the rows that show them
   *  taken in come with its window. */
  replay(syncId?: string): ClientMessage[] {
    const vscode = "handler" in readLaunchHandler(this.#agentDir);
    const out: ClientMessage[] = [
      {
        t: "replayStart",
        ...this.#cfg.build,
        controlAcks: true,
        features: FEATURES,
        spawnTargets: {
          default: this.#spawnIn,
          available: vscode ? ["terminal", "vscode"] : ["terminal"],
        },
      },
      this.snapshot(),
    ];
    if (this.#usage) out.push(this.#usage);
    const icons = this.#cfg.projectIcons?.frame;
    if (icons) out.push(icons);
    // The machine's away time, which every device shows (the agent owns it).
    out.push({ t: "awayPolicy", awaySec: this.#notifyPolicy.awaySec });
    const queued = new Set(this.#prompts.queued());
    const recorded = (sessionId: string): void => {
      if (this.#read.has(sessionId)) return;
      for (const clientId of this.#unshown(sessionId)) queued.add(clientId);
    };
    for (const { meta } of this.#registry.list()) {
      const cleared = this.#cleared.get(meta.id);
      if (cleared !== undefined)
        out.push({ t: "transcriptCleared", sessionId: meta.id, at: cleared });
      const rewound = this.#rewound.get(meta.id);
      if (rewound !== undefined && rewound.size > 0)
        out.push({
          t: "transcriptRewound",
          sessionId: meta.id,
          dropped: [...rewound],
        });
      recorded(meta.id);
      const { frames, images } = this.#window(meta.id);
      out.push(...frames);
      const history = this.#history.get(meta.id);
      if (history)
        for (const [key, frame] of history)
          if (SINGLETON_KEYS.has(key)) out.push(frame);
      const pending = this.#pending.get(meta.id);
      if (pending) for (const frame of pending.values()) out.push(frame);
      out.push(...images);
      const wait = this.#waits.get(meta.id);
      if (wait) {
        // Ahead of the wait it names, so the phone never flags it.
        if (wait.at !== undefined && this.#deskSeenAt.get(meta.id) === wait.at)
          out.push({ t: "deskSeen", sessionId: meta.id, at: wait.at });
        out.push(wait);
      }
    }
    // The ones listed without a room: no history of theirs came.
    for (const id of this.#graceExpired) {
      if (this.#registry.get(id) !== undefined) continue;
      recorded(id);
      out.push(...this.#window(id).frames);
    }
    out.push({
      t: "replayEnd",
      ...(syncId === undefined ? {} : { syncId }),
      ...(queued.size === 0 ? {} : { queued: [...queued] }),
    });
    return out;
  }

  /**
   * The window of a session's transcript a phone gets, on a replay or once
   * its history was read again (`TranscriptWindowFrame`): the newest retained
   * rows, back to the echo of every phone prompt the host still records
   * (coalesced; a `transcriptTrimmed` first when older ones stay behind for a
   * `transcriptFetch`), and a `deferred` announcement of each retained image
   * of a row sent. Empty when the history is, or did not come in time; no
   * bracket while it is still to come.
   */
  #window(sessionId: string): {
    frames: ClientMessage[];
    images: MediaInitFrame[];
  } {
    const history = this.#history.get(sessionId);
    const keys = history ? rowKeys(history) : [];
    const oldest = keys[0];
    const withheld = new Set<string>();
    const frames: ClientMessage[] = [];
    const known = this.#read.has(sessionId) || this.#unread.has(sessionId);
    if (known)
      frames.push({ t: "transcriptWindow", sessionId, phase: "start" });
    if (history && oldest !== undefined) {
      let start = pageStart(history, keys, keys.length);
      // A phone confirms a prompt omp took in by its echo, the user row that
      // names it, and fails one the replay neither echoes nor lists as
      // queued. The window reaches back to every echo the host still
      // records, so it stays contiguous for paging.
      const echo = keys.slice(0, start).findIndex((key) => {
        const frame = history.get(key);
        return (
          frame?.t === "msg" &&
          frame.clientId !== undefined &&
          this.#prompts.repeat(sessionId, frame.clientId) !== undefined
        );
      });
      if (echo >= 0) start = echo;
      if (start > 0) {
        for (const key of keys.slice(0, start)) withheld.add(key);
        frames.push({
          t: "transcriptTrimmed",
          sessionId,
          older: start,
          oldest,
        });
      }
      for (const key of keys.slice(start)) {
        const frame = history.get(key);
        if (frame)
          frames.push(
            frame.t === "tool" ? this.#offered(sessionId, frame) : frame,
          );
      }
    }
    if (known)
      frames.push({
        t: "transcriptWindow",
        sessionId,
        phase: "end",
        ...(this.#promptsKnown.has(sessionId) ? { settles: true } : {}),
      });
    // An image of a row left out goes with that row's `transcriptPage`.
    const images: MediaInitFrame[] = [];
    for (const { init } of this.#media.get(sessionId)?.values() ?? [])
      if (!withheld.has(anchorKey(init)))
        images.push({ ...init, deferred: true });
    return { frames, images };
  }

  /**
   * A session's history, read again as one piece: a Collab room's snapshot
   * (`whole`), or the newest rows a feed bridge sends on each connect. The
   * retained rows take its order ({@link mergedOrder}), and the clients get
   * one window of them, then whatever else `frames` tell.
   */
  #takeHistory(
    sessionId: string,
    frames: readonly UplinkFrame[],
    whole: boolean,
  ): void {
    const rows = new Map<string, MsgFrame | ToolFrame>();
    const rest: UplinkFrame[] = [];
    for (const frame of frames) {
      if (frame.t === "transcriptRewound") {
        this.#relayToClients(frame);
        for (const key of frame.dropped) rows.delete(key);
      } else if (frame.t !== "msg" && frame.t !== "tool") rest.push(frame);
      else if (!this.#clearedAway(frame)) {
        const key = transcriptRowKey(frame);
        // A card's end may lack the time its start had.
        const at = frame.at ?? rows.get(key)?.at;
        rows.set(key, at === frame.at ? frame : { ...frame, at });
      }
    }
    const held: SessionHistory = this.#history.get(sessionId) ?? new Map();
    const order = mergedOrder(held, rows, whole).slice(-HISTORY_MAX);
    const next: SessionHistory = new Map();
    for (const [key, frame] of held)
      if (SINGLETON_KEYS.has(key)) next.set(key, frame);
    // A prompt omp took in before the rows were dropped is named again on
    // the message it became.
    const echoes = new Map<string, string>();
    for (const { clientId } of this.#prompts.held(sessionId)) {
      const known = this.#prompts.repeat(sessionId, clientId);
      if (known?.kind === "taken" && known.echo)
        echoes.set(known.echo.msgId, clientId);
    }
    const rewound = this.#rewound.get(sessionId);
    for (const key of order) {
      const frame = rows.get(key);
      const kept = held.get(key);
      if (frame === undefined) {
        if (kept) next.set(key, kept);
        continue;
      }
      // A move back onto its branch shows the row again.
      rewound?.delete(key);
      const out =
        frame.t === "msg"
          ? this.#stampMsg(frame, echoes.get(frame.msgId))
          : // The history knows an open call by its start only.
            frame.phase === "start" && kept?.t === "tool"
            ? kept
            : this.#stampTool(frame);
      this.#settleWait(out);
      next.set(key, out);
    }
    this.#history.set(sessionId, next);
    this.#historyRead(sessionId);
    this.#emitWindow(sessionId);
    for (const frame of rest) this.#relayToClients(frame);
    this.#desk.changed(sessionId);
  }

  /** A retained tool card as a replay or page offers it: a card whose output
   *  is no longer kept offers no fetch. */
  #offered(sessionId: string, frame: ToolFrame): ToolFrame {
    if (
      !frame.truncated ||
      this.#toolOutputs.get(sessionId, frame.callId) !== undefined
    )
      return frame;
    const { truncated: _truncated, ...kept } = frame;
    return kept;
  }

  /** Send a new plan-usage reading to every client and keep it for replays. */
  publishUsage(frame: UsageFrame): void {
    this.#usage = frame;
    this.#emit(frame);
  }

  /**
   * Register an outbound sink (e.g. the uplink) fed the same stream the loopback
   * WS clients get: an immediate snapshot on subscribe (while the session list
   * is not confirmed, the list that confirms it instead; see `whenListed`),
   * then live snapshots and relayed uplink frames. Returns an unsubscribe
   * function.
   */
  subscribe(sink: (msg: ClientMessage) => void): () => void {
    this.#sinks.add(sink);
    if (this.#unlisted === undefined) sink(this.snapshot());
    return () => {
      this.#sinks.delete(sink);
    };
  }

  /**
   * Run `run` once this agent's session list is confirmed: at once, or once
   * the session sources it found at start have listed their sessions
   * (`AgentConfig.sessionsListed`, at most {@link LIST_HOLD_MS}). A replay
   * asked for before goes then, so no phone is told the machine runs no
   * sessions while it still looks for its Collab rooms.
   */
  whenListed(run: () => void): void {
    if (this.#unlisted === undefined) run();
    else this.#unlisted.push(run);
  }

  /** The session list is confirmed: the list held back goes out once, live
   *  (to every subscriber, the notifier included), then what waited for it. */
  #confirmList(): void {
    const waiting = this.#unlisted;
    if (waiting === undefined) return;
    this.#unlisted = undefined;
    this.#cancelListHold?.();
    this.#cancelListHold = undefined;
    this.#broadcastSnapshot();
    for (const run of waiting) run();
  }

  /**
   * The single router for phone commands, shared by the sealed uplink and the
   * loopback dev client. Prompt delivery prefers the mode-aware IPC control
   * connection; Collab remains authoritative for interrupt and the replies to
   * the room's questions (one the bridge asked itself is answered there), and
   * alone carries an `agentChat` to a subagent. A Collab session
   * without prompt control reports a visible error
   * instead of silently collapsing Queue into Steer. A `mediaFetch` is answered
   * here, from the retained media, a `toolOutputFetch` from the kept tool
   * output, a `transcriptFetch` from the retained rows, an
   * `agentTranscriptFetch` by the session's Collab adapter, a `historyRequest`
   * from omp's session store,
   * and a `notifyPolicy` is kept (and saved) for the notifier, and a change
   * is sent to every device as an `awayPolicy`; the notifier alone
   * reads a `noticeSeen` (see the uplink). A control frame that carries a
   * `clientId` is answered with a `controlAck` once handled, so the phone
   * stops keeping it. A repeat of an id other than a prompt's is acked again
   * and not acted on; a repeated prompt goes through the `PromptTracker`,
   * which holds back what omp already has (a refused prompt sent again under
   * its id goes through, so Resend works). A frame for a session that is not
   * running is answered with a `controlError` ahead of its ack.
   */
  deliverDownlink(frame: DownlinkCommand): void {
    if (!("clientId" in frame) || frame.clientId === undefined) {
      this.#route(frame);
      return;
    }
    const { clientId } = frame;
    if (frame.t === "prompt" || this.#controlIds.first(clientId))
      this.#route(frame);
    else if (frame.t !== "spawn")
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        route: "none",
        outcome: "duplicate",
        execution: "unconfirmed",
      });
    this.#emit({ t: "controlAck", clientId });
  }

  /** Route one phone command. The switch is exhaustive: a new
   *  `DownlinkFrame` variant fails to compile until it is routed here. */
  #route(frame: DownlinkCommand): void {
    switch (frame.t) {
      case "spawn":
        this.#deliverSpawn(frame);
        return;
      case "prompt":
      case "setModel":
      case "setThinkingLevel":
      case "compact":
      case "resourceInit":
      case "resourceChunk":
      case "resourceAbort":
        this.#deliverToPromptControl(frame);
        return;
      case "closeSession":
      case "setMode":
      case "renameSession":
      case "cancelJob":
      case "serviceTier":
      case "rewindTo":
      case "rewindCancel":
      case "treeFetch":
        this.#deliverCapable(frame);
        return;
      case "agentTranscriptFetch":
        this.#fetchAgentTranscript(frame);
        return;
      case "agentChat":
        this.#deliverAgentChat(frame);
        return;
      case "interrupt":
        this.#deliverToSession(frame);
        return;
      case "interactionReply":
        // First answer wins, and an IPC bridge settles a phone answer without
        // sending `interactionEnd`: stop replaying it, or every later sync would
        // ask the phone a question it already answered. Dropped before the
        // delivery, which may ask the same question again at once (a Collab
        // reply omp cannot take).
        this.#pending.get(frame.sessionId)?.delete(frame.id);
        if (this.#takeBridgeAsk(frame.sessionId, frame.id))
          this.#answerBridge(frame);
        else this.#deliverToSession(frame);
        this.#desk.changed(frame.sessionId);
        return;
      case "mediaFetch":
        this.#fetchMedia(frame);
        return;
      case "toolOutputFetch":
        this.#fetchToolOutput(frame);
        return;
      case "embedFetch":
        void this.#fetchEmbed(frame);
        return;
      case "embedSetFetch":
        this.#listEmbed(frame);
        return;
      case "transcriptFetch":
        this.#fetchTranscript(frame);
        return;
      case "historyRequest":
        this.#deliverHistory(frame);
        return;
      case "notifyPolicy": {
        // Where the user is told, never what a session does: no session, no
        // control outcome. Saving never rejects; a failure is reported. A
        // change reaches every device at once, the sender included.
        const before = this.#notifyPolicy.awaySec;
        void this.#notifyPolicy.set(frame.awaySec);
        if (this.#notifyPolicy.awaySec !== before)
          this.#emit({ t: "awayPolicy", awaySec: this.#notifyPolicy.awaySec });
        return;
      }
      case "noticeSeen":
        // The uplink's notifier reads it. The wait it names was on screen in
        // the app: seen there, it is seen at the desk and on other devices.
        if (
          frame.at !== undefined &&
          this.#waits.get(frame.sessionId)?.at === frame.at
        )
          this.#desk.seenElsewhere(frame.sessionId);
        return;
      default:
        frame satisfies never;
    }
  }

  #deliverSpawn(frame: Extract<DownlinkCommand, { t: "spawn" }>): void {
    const { machineId } = frame;
    // Held before omp starts, so its bridge can never come up first.
    if (frame.start) this.#holdSpawnStart(frame.spawnId, frame.start);
    // Sync throws and async launch errors both land in the catch; a failed
    // spawn is logged, never allowed to take the host-agent down.
    void (async (): Promise<SpawnOutcome> => {
      // A resume reopens only a session the store holds for this very cwd.
      if (frame.resume !== undefined) {
        const stored = await findStoredSession(frame.cwd, frame.resume, {
          agentDir: this.#agentDir,
        });
        if (!stored) {
          this.#emit({
            t: "spawnError",
            spawnId: frame.spawnId,
            code: "resume-not-found",
          });
          return { outcome: "failed", code: "resume-not-found" };
        }
        // omp forks a session another live omp holds to a new id; never do
        // that unasked. One this host lists runs the bridge: the phone opens
        // it, whatever omp's lease says (since omp 19.5.0 the lease asks the
        // omp daemon, which does not know an omp started before the daemon
        // client, and reads such a session as free). Any other held session
        // waits for the user to ask for the fork. A lease check that fails
        // resumes, as before the check existed.
        const listed = this.#listed(frame.resume);
        const held =
          frame.fork !== true &&
          (listed || (await this.#resumeHeld(frame.resume).catch(() => false)));
        if (held) {
          const code = listed ? "resume-live" : "resume-held";
          this.#emit({ t: "spawnError", spawnId: frame.spawnId, code });
          return { outcome: "refused", code };
        }
      }
      const spawned = await this.#spawn({
        cwd: frame.cwd,
        model: frame.model,
        thinkingLevel: frame.thinkingLevel,
        approvalMode: frame.approvalMode,
        spawnId: frame.spawnId,
        resume: frame.resume,
        openIn: frame.openIn ?? this.#spawnIn,
        agentDir: this.#agentDir,
        ompBin: this.#cfg.ompBin,
      });
      return { outcome: "launched", ...spawned };
    })()
      .catch((err: unknown): SpawnOutcome => {
        // The phone hears every failure at once instead of timing out; the
        // diagnostic keeps only the code (the detail may name a path).
        const code = err instanceof SpawnFailure ? err.code : "spawn-failed";
        const detail = err instanceof Error ? err.message.slice(0, 300) : "";
        this.#emit({
          t: "spawnError",
          spawnId: frame.spawnId,
          code,
          ...(detail.length > 0 ? { detail } : {}),
        });
        return { outcome: "failed", code };
      })
      .then((outcome) => {
        if (outcome.outcome !== "launched") this.#dropSpawnStart(frame.spawnId);
        this.#diagnostic({ event: "session_spawned", machineId, ...outcome });
      });
  }

  /** Whether this host's session list (what the phone shows) names `sessionId`. */
  #listed(sessionId: string): boolean {
    if (this.#registry.get(sessionId) !== undefined) return true;
    return (
      this.#graceExpired.has(sessionId) &&
      this.#promptControlMeta.has(sessionId)
    );
  }

  /** Answer a `historyRequest` with the cwd's stored sessions (every
   *  project's when it names none), leaving out every session running now
   *  and those `hidePrompts` hides. The answer echoes the request's `cwd`.
   *  Never rejects: a failed listing answers empty so the phone stops
   *  waiting, and is reported. */
  #deliverHistory({ cwd }: HistoryRequestFrame): void {
    const running = new Set(this.#promptControlMeta.keys());
    for (const { meta } of this.#registry.list()) running.add(meta.id);
    const echo = cwd === undefined ? {} : { cwd };
    void listStoredSessions(cwd, {
      agentDir: this.#agentDir,
      exclude: running,
      hidePrompts: this.#hidePrompts,
    }).then(
      (entries) => this.#emit({ t: "history", ...echo, entries }),
      () => {
        this.#diagnostic({ event: "history_failed", code: "list-failed" });
        this.#emit({ t: "history", ...echo, entries: [] });
      },
    );
  }

  #deliverToPromptControl(frame: PromptControlCommand): void {
    if (frame.t === "prompt" && frame.clientId !== undefined) {
      const repeat = this.#prompts.repeat(frame.sessionId, frame.clientId);
      if (repeat !== undefined) {
        // A resend of a prompt omp already has is never handed over twice:
        // one taken in gets its echo again, which settles the phone; one
        // still queued gets nothing, its own echo will settle it.
        if (repeat.kind === "taken" && repeat.echo) this.#emit(repeat.echo);
        this.#diagnostic({
          event: "control_outcome",
          action: frame.t,
          sessionId: frame.sessionId,
          mode: frame.mode,
          route: "none",
          outcome: "duplicate",
          execution: "unconfirmed",
        });
        return;
      }
    }
    const promptControl = this.#promptControls.get(frame.sessionId);
    const feed = this.#conns.get(frame.sessionId);
    const target = promptControl ?? feed;
    const route = promptControl ? "ipc-prompt-control" : "ipc-feed";
    const refusal =
      target && frame.t === "prompt"
        ? this.#commandRefusal(target, frame)
        : undefined;
    if (refusal !== undefined && frame.t === "prompt") {
      this.#emit({
        t: "controlError",
        sessionId: frame.sessionId,
        action: "prompt",
        code: "unsupported",
        message: refusal,
        ...(frame.clientId === undefined ? {} : { clientId: frame.clientId }),
      });
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        mode: frame.mode,
        route,
        outcome: "rejected",
        execution: "unconfirmed",
        code: "unsupported",
      });
      return;
    }
    if (target) {
      target.send(frame);
      if (frame.t === "prompt" && frame.clientId !== undefined)
        this.#prompts.delivered(
          frame.sessionId,
          frame.clientId,
          frame.text,
          frame.command !== undefined,
        );
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        ...(frame.t === "prompt" ? { mode: frame.mode } : {}),
        route,
        outcome: "forwarded",
        execution: "unconfirmed",
      });
    } else if (this.#collab.has(frame.sessionId)) {
      this.#emit({
        t: "controlError",
        sessionId: frame.sessionId,
        action: frame.t,
        code: "prompt-control-unavailable",
        message: this.#bridgeReconnecting(frame.sessionId)
          ? PROMPT_CONTROL_RECONNECTING
          : PROMPT_CONTROL_UNAVAILABLE,
        ...(frame.t === "prompt" && frame.clientId !== undefined
          ? { clientId: frame.clientId }
          : {}),
      });
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        ...(frame.t === "prompt" ? { mode: frame.mode } : {}),
        route: "none",
        outcome: "rejected",
        execution: "unconfirmed",
        code: "prompt-control-unavailable",
      });
    } else {
      this.#refuseUnknownSession(frame);
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        ...(frame.t === "prompt" ? { mode: frame.mode } : {}),
        route: "none",
        outcome: "rejected",
        execution: "unconfirmed",
        code: "session-not-found",
      });
    }
  }

  /** Whether a Collab session without a connected bridge has one that is
   *  coming back, not one too old for the controls: it had one during this
   *  run, or this host-agent has just started. */
  #bridgeReconnecting(sessionId: string): boolean {
    return (
      this.#hadPromptControl.has(sessionId) ||
      Date.now() - this.#startedAt < BRIDGE_RECONNECT_GRACE_MS
    );
  }

  /** Why the bridge on `target` cannot run `prompt`'s command: one from before
   *  commands strips it and sends the typed `/name args` to the model as plain
   *  text, one from before `longCommands` drops the link on long arguments.
   *  Undefined when it can, or the prompt has none. */
  #commandRefusal(
    target: IpcConn,
    { command }: Extract<PromptControlCommand, { t: "prompt" }>,
  ): string | undefined {
    if (command === undefined) return undefined;
    const capabilities = this.#capabilities.get(target);
    if (!capabilities?.has("commands")) return COMMANDS_UNSUPPORTED;
    return command.args.length > SHORT_COMMAND_ARGS_MAX &&
      !capabilities.has("longCommands")
      ? LONG_COMMAND_UNSUPPORTED
      : undefined;
  }

  /** Tell the phones that `frame` reached no session: the one it names does
   *  not run here (any more). */
  #refuseUnknownSession(
    frame: PromptControlCommand | SessionCommand | CapableCommand,
  ): void {
    this.#emit({
      t: "controlError",
      sessionId: frame.sessionId,
      // A cancel is refused with the move it is about.
      action: frame.t === "rewindCancel" ? "rewindTo" : frame.t,
      code: "control-failed",
      message: SESSION_NOT_RUNNING,
      ...("clientId" in frame && frame.clientId !== undefined
        ? { clientId: frame.clientId }
        : {}),
    });
  }

  /** Hand a {@link CapableCommand} to the conn prompts reach, iff that
   *  bridge's hello declared its capability; an older bridge would drop the
   *  socket on the unknown frame, so the phone is told to restart omp once
   *  instead. Without a bridge the reason is another one: a Collab session's
   *  may be reconnecting, and a session with no room either is not running. */
  #deliverCapable(frame: CapableCommand): void {
    const promptControl = this.#promptControls.get(frame.sessionId);
    const target = promptControl ?? this.#conns.get(frame.sessionId);
    const route = promptControl
      ? "ipc-prompt-control"
      : target
        ? "ipc-feed"
        : "none";
    // Every feed bridge takes the fast mode switch, listed or not.
    const takes =
      target !== undefined &&
      (this.#capabilities.get(target)?.has(CAPABLE[frame.t].capability) ===
        true ||
        (frame.t === "serviceTier" && route === "ipc-feed"));
    if (takes) {
      target.send(frame);
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        route,
        outcome: "forwarded",
        execution: "unconfirmed",
      });
      return;
    }
    if (!target && !this.#collab.has(frame.sessionId)) {
      this.#refuseUnknownSession(frame);
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId: frame.sessionId,
        route,
        outcome: "rejected",
        execution: "unconfirmed",
        code: "session-not-found",
      });
      return;
    }
    const { code, message } =
      !target && this.#bridgeReconnecting(frame.sessionId)
        ? {
            code: "prompt-control-unavailable" as const,
            message: PROMPT_CONTROL_RECONNECTING,
          }
        : CAPABLE[frame.t];
    this.#emit({
      t: "controlError",
      sessionId: frame.sessionId,
      // A cancel is refused with the move it is about.
      action: frame.t === "rewindCancel" ? "rewindTo" : frame.t,
      code,
      message,
      ...(frame.clientId === undefined ? {} : { clientId: frame.clientId }),
    });
    this.#diagnostic({
      event: "control_outcome",
      action: frame.t,
      sessionId: frame.sessionId,
      route,
      outcome: "rejected",
      execution: "unconfirmed",
      code,
    });
  }

  /** Hand a phone's `agentTranscriptFetch` to the Collab session that reads
   *  its subagents' transcripts; any other session has none to read, and the
   *  phone is answered so at once. */
  #fetchAgentTranscript(frame: AgentTranscriptFetchFrame): void {
    const collab = this.#collab.get(frame.sessionId);
    if (collab) {
      collab(frame);
      return;
    }
    const { sessionId, agentId, reqId } = frame;
    this.#emit({
      t: "agentTranscript",
      sessionId,
      agentId,
      reqId,
      frames: [],
      older: false,
      error: AGENT_TRANSCRIPTS_UNAVAILABLE,
    });
  }

  /** Hand a phone's `agentChat` to the Collab session that runs its
   *  subagents; omp answers only a failure, which the adapter reports. Any
   *  other session's subagents cannot take one, and the phone is told so. */
  #deliverAgentChat(frame: AgentChatFrame): void {
    const { sessionId, clientId } = frame;
    const collab = this.#collab.get(sessionId);
    if (collab) {
      collab(frame);
      this.#diagnostic({
        event: "control_outcome",
        action: frame.t,
        sessionId,
        route: "collab",
        outcome: "forwarded",
        execution: "unconfirmed",
      });
      return;
    }
    this.#emit({
      t: "controlError",
      sessionId,
      action: "agentChat",
      code: "unsupported",
      message: AGENT_CHAT_UNSUPPORTED,
      ...(clientId === undefined ? {} : { clientId }),
    });
    this.#diagnostic({
      event: "control_outcome",
      action: frame.t,
      sessionId,
      route: "none",
      outcome: "rejected",
      execution: "unconfirmed",
      code: "unsupported",
    });
  }

  /** Hand the answer to a question the session's prompt-control bridge asked
   *  to that bridge, and end the question on every device: the bridge says
   *  nothing of one it took, as omp's room would. */
  #answerBridge(frame: InteractionReplyFrame): void {
    const { sessionId, id } = frame;
    // The question goes with its bridge, so an open one has it connected.
    this.#promptControls.get(sessionId)?.send(frame);
    this.#emit({ t: "interactionEnd", sessionId, id, reason: "resolved" });
    this.#diagnostic({
      event: "control_outcome",
      action: frame.t,
      sessionId,
      route: "ipc-prompt-control",
      outcome: "forwarded",
      execution: "unconfirmed",
    });
  }

  #deliverToSession(frame: SessionCommand): void {
    const action = frame.t;
    const collab = this.#collab.get(frame.sessionId);
    if (collab) {
      collab(frame);
      this.#diagnostic({
        event: "control_outcome",
        action,
        sessionId: frame.sessionId,
        route: "collab",
        outcome: "forwarded",
        execution: "unconfirmed",
      });
      return;
    }
    const target = this.#conns.get(frame.sessionId);
    if (target) {
      target.send(frame);
      this.#diagnostic({
        event: "control_outcome",
        action,
        sessionId: frame.sessionId,
        route: "ipc-feed",
        outcome: "forwarded",
        execution: "unconfirmed",
      });
      return;
    }
    this.#refuseUnknownSession(frame);
    this.#diagnostic({
      event: "control_outcome",
      action,
      sessionId: frame.sessionId,
      route: "none",
      outcome: "rejected",
      execution: "unconfirmed",
      code: "session-not-found",
    });
  }

  /** Answer a `mediaFetch` for an image a replay announced `deferred`: its live
   *  `mediaInit` then its chunks, fanned out on the same path as live media, or
   *  `mediaError{expired}` once the host no longer retains it. */
  #fetchMedia({ sessionId, mediaId }: MediaFetchFrame): void {
    const rec = this.#media.get(sessionId)?.get(mediaId);
    if (!rec) {
      this.#emit({ t: "mediaError", sessionId, mediaId, code: "expired" });
      return;
    }
    // Chunks follow this init, so it must never read as a deferred announcement.
    const { deferred: _deferred, ...init } = rec.init;
    this.#emit(init);
    for (const chunk of rec.chunks) this.#emit(chunk);
  }

  /** Answer a `toolOutputFetch`: the call's kept output as ordered `toolOutput`
   *  chunks, or `toolOutputError{expired}` once it is no longer kept. Fanned out
   *  like every relayed frame; a phone that did not ask ignores it. */
  #fetchToolOutput({ sessionId, callId }: ToolOutputFetchFrame): void {
    const text = this.#toolOutputs.get(sessionId, callId);
    if (text === undefined) {
      this.#emit({ t: "toolOutputError", sessionId, callId, code: "expired" });
      return;
    }
    const chunks = chunkToolOutput(text);
    chunks.forEach((chunk, index) =>
      this.#emit({
        t: "toolOutput",
        sessionId,
        callId,
        index,
        count: chunks.length,
        text: chunk,
      }),
    );
  }

  /** The folder of the session whose kept message `msgId` embeds `src`: only
   *  such a message opens a file. */
  #embedFolder({
    sessionId,
    msgId,
    src,
  }: EmbedSetFetchFrame | EmbedFetchFrame): string | undefined {
    const row = this.#history
      .get(sessionId)
      ?.get(transcriptRowKey({ t: "msg", msgId }));
    return row?.t === "msg" && embedsFrame(row.text, src)
      ? this.#registry.get(sessionId)?.cwd
      : undefined;
  }

  /** Answer an `embedSetFetch`: the names of the pictures the message's
   *  `<iframe>` stands for. */
  #listEmbed(frame: EmbedSetFetchFrame): void {
    const { sessionId, msgId, src } = frame;
    const cwd = this.#embedFolder(frame);
    const files =
      cwd === undefined ? [] : this.#embeds.set(cwd, src).map((f) => f.name);
    const echo = { sessionId, msgId, src };
    this.#emit(
      files.length > 0
        ? { t: "embedSet", ...echo, files }
        : { t: "embedError", ...echo, part: 0, code: "missing" },
    );
  }

  /** Answer an `embedFetch`: a window of the file the message's `<iframe>`
   *  shows, or why there is none. Fanned out like every relayed frame; a phone
   *  that did not ask ignores it. */
  async #fetchEmbed(frame: EmbedFetchFrame): Promise<void> {
    const { t: _t, offset, ...echo } = frame;
    const { src, part, file, small } = echo;
    const cwd = this.#embedFolder(frame);
    if (cwd === undefined) {
      this.#emit({ t: "embedError", ...echo, code: "missing" });
      return;
    }
    const answer = await this.#embeds.answer({
      cwd,
      src,
      part,
      offset,
      file,
      small,
    });
    if (!answer.ok) {
      this.#emit({ t: "embedError", ...echo, code: answer.code });
      return;
    }
    const { mimeType, size, note, original, chunks } = answer;
    for (const chunk of chunks)
      this.#emit({
        t: "embedData",
        ...echo,
        mimeType,
        size,
        ...(note ? { note } : {}),
        ...(original ? { original } : {}),
        ...chunk,
      });
  }

  /** Answer a `transcriptFetch`: the batch of retained rows just before
   *  `before`, oldest first, with a `deferred` announcement of their images,
   *  and how many rows remain before them. A row no longer kept answers an
   *  empty page. Fanned out like every relayed frame; a phone that did not
   *  ask ignores it. */
  #fetchTranscript({ sessionId, before }: TranscriptFetchFrame): void {
    const history = this.#history.get(sessionId);
    const keys = history ? rowKeys(history) : [];
    const end = keys.indexOf(before);
    const frames: TranscriptPageFrame["frames"] = [];
    const start = history && end > 0 ? pageStart(history, keys, end) : 0;
    const taken = new Set(keys.slice(start, Math.max(end, 0)));
    for (const key of taken) {
      const frame = history?.get(key);
      if (frame?.t === "msg") frames.push(frame);
      else if (frame?.t === "tool")
        frames.push(this.#offered(sessionId, frame));
    }
    for (const { init } of this.#media.get(sessionId)?.values() ?? [])
      if (taken.has(anchorKey(init))) frames.push({ ...init, deferred: true });
    this.#emit({
      t: "transcriptPage",
      sessionId,
      before,
      frames,
      older: start,
    });
  }

  /**
   * Register a non-IPC session source (a Collab guest adapter). The session
   * enters the registry so it shows in snapshots; the returned `emit` relays its
   * translated uplink frames to clients, and downlink control for its id routes
   * to `onDownlink` rather than an IPC connection. `close` deregisters it.
   */
  registerCollabSession(
    meta: SessionMeta,
    onDownlink: (frame: DownlinkFrame) => void,
    onBranch: (
      frame: BranchLeafFrame | TranscriptClearedFrame,
    ) => void = () => {},
  ): CollabRegistration {
    const unlisted = this.#registry.get(meta.id) === undefined;
    this.#cancelFeedReturn(meta.id);
    this.#relinking.delete(meta.id);
    this.#registry.upsert(meta);
    this.#awaitWindow(meta.id);
    // A restarted omp re-registers the same id before the old adapter closes,
    // and that close then returns early: the dead process's questions and
    // waits would otherwise be replayed forever, and the prompts it held never
    // come back. History and media stay valid.
    if (this.#collab.has(meta.id)) this.#forgetProcess(meta.id);
    this.#collab.set(meta.id, onDownlink);
    this.#branchFollowers.set(meta.id, onBranch);
    const leaf = this.#branchLeaves.get(meta.id);
    if (leaf) onBranch(leaf);
    const at = this.#cleared.get(meta.id);
    if (at !== undefined)
      onBranch({ t: "transcriptCleared", sessionId: meta.id, at });
    this.#roomless.delete(meta.id);
    this.#diagnostic({
      event: "collab_session_registered",
      sessionId: meta.id,
    });
    // The session's prompt-control bridge sent its catalog, jobs, modes and
    // commands while no list carried the session: a phone that reconnected
    // meanwhile had them not replayed (a replay covers listed sessions), and
    // a phone drops a session's catalog when the session leaves the list (a
    // room that closed and came back), then waits for one. The bridge sends
    // each again only when it changes, so they go again after the listing
    // that names the session. A phone can have no mode switch waiting on a
    // session no list carried, so the repeated `modes` answers none. The
    // questions that bridge asked itself went with the listing, too.
    if (unlisted && this.#promptControls.has(meta.id)) {
      const history = this.#history.get(meta.id);
      for (const key of CONTROL_KEYS) {
        const frame = history?.get(key);
        if (frame) this.#emit(frame);
      }
      for (const id of this.#bridgeAsks.get(meta.id) ?? []) {
        const asked = this.#pending.get(meta.id)?.get(id);
        if (asked) this.#emit(asked);
      }
    }
    return {
      emit: (frame) => {
        this.#relayToClients(frame);
      },
      snapshot: (frames) => {
        if (this.#collab.get(meta.id) !== onDownlink) return;
        this.#takeHistory(meta.id, frames, true);
      },
      answer: (frame) => {
        this.#emit(frame);
      },
      close: () => {
        // A restarted process re-registers the same session id before the old
        // adapter is reaped; only the current registration may deregister it.
        if (this.#collab.get(meta.id) !== onDownlink) return;
        this.#collab.delete(meta.id);
        this.#branchFollowers.delete(meta.id);
        this.#roomless.delete(meta.id);
        this.#relinking.delete(meta.id);
        this.#failPrompts(meta.id);
        this.#registry.remove(meta.id);
        if (!this.#promptControls.has(meta.id)) {
          this.#hadPromptControl.delete(meta.id);
          this.#forgetClear(meta.id);
        }
        // The catalog, jobs, modes and commands belong to the prompt-control
        // bridge: a restarted omp's bridge may already have sent its own
        // before the old room is reaped, and re-sends them only when they
        // change.
        const history = this.#history.get(meta.id);
        const controlFrames = this.#promptControls.has(meta.id)
          ? CONTROL_KEYS.map((key) => history?.get(key))
          : [];
        this.#dropRetained(meta.id);
        for (const frame of controlFrames) if (frame) this.#retain(frame);
        this.#diagnostic({
          event: "collab_session_deregistered",
          sessionId: meta.id,
        });
      },
      retainToolOutput: (callId, text) =>
        this.#toolOutputs.keep(meta.id, callId, text),
      reachable: (reachable) => {
        if (this.#collab.get(meta.id) !== onDownlink) return;
        if (reachable === !this.#roomless.has(meta.id)) return;
        if (reachable) this.#roomless.delete(meta.id);
        else this.#roomless.add(meta.id);
        this.#broadcastSnapshot();
      },
      relinking: (on) => {
        if (this.#collab.get(meta.id) !== onDownlink) return;
        if (on === this.#relinking.has(meta.id)) return;
        if (on) this.#relinking.add(meta.id);
        else this.#relinking.delete(meta.id);
        this.#broadcastSnapshot();
      },
    };
  }

  /** True when a session id is served by a live IPC bridge (the Collab controller skips those). */
  hasIpcSession(sessionId: string): boolean {
    return this.#conns.has(sessionId);
  }

  /** True when the Collab session has a mode-aware supplemental prompt channel. */
  hasPromptControl(sessionId: string): boolean {
    return this.#promptControls.has(sessionId);
  }

  /** Send every client the session list, unless it is not confirmed yet:
   *  `#confirmList` sends it then. */
  #broadcastSnapshot(): void {
    if (this.#unlisted !== undefined) return;
    const snapshot = this.snapshot();
    this.#emit(snapshot);
    // Only when the list names other project roots than it did.
    const icons = this.#cfg.projectIcons?.observe(snapshot.sessions);
    if (icons) this.#emit(icons);
  }
  #relayToClients(frame: UplinkFrame): void {
    if (frame.t === "transcriptCleared") {
      if (!this.#takeClear(frame)) return;
      this.#emit(frame);
      this.#branchFollowers.get(frame.sessionId)?.(frame);
      return;
    }
    if (frame.t === "transcriptRewound") {
      this.#takeRewound(frame);
      this.#emit(frame);
      return;
    }
    // Before any stamp: a user row from before a clear claims no prompt.
    if ((frame.t === "msg" || frame.t === "tool") && this.#clearedAway(frame))
      return;
    if (
      frame.t === "attention" &&
      (this.#endedWithItsProcess(frame) || this.#decidedBefore(frame))
    )
      return;
    if (frame.t === "state") {
      this.#syncTitle(frame.sessionId, frame.title);
      void this.#modelNames.learn([[frame.modelId, frame.modelName]]);
    }
    // Every model a catalog names: a later listing names a session's model
    // by it, also after this agent restarts.
    if (frame.t === "modelCatalog")
      void this.#modelNames.learn([
        ...frame.models.map((m) => [m.id, m.name] as const),
        ...frame.roles.map((r) => [r.modelId, r.modelName] as const),
      ]);
    if (frame.t === "controlError" && frame.clientId !== undefined)
      this.#prompts.refused(frame.sessionId, frame.clientId);
    const out =
      frame.t === "msg"
        ? this.#stampMsg(frame)
        : frame.t === "tool"
          ? this.#stampTool(frame)
          : frame.t === "interaction"
            ? this.#stampInteractionAt(frame)
            : frame.t === "attention"
              ? this.#stampAttentionAt(frame)
              : frame.t === "state"
                ? this.#withBridgeState(frame)
                : frame;
    this.#settleWait(out);
    this.#retain(out);
    if (out.t === "state") this.#noteStateWait(out);
    this.#emit(out);
    if (out.t === "modelCatalog") this.#restateState(out.sessionId);
    if ("sessionId" in out) this.#desk.changed(out.sessionId);
  }

  /** Take omp's `/clear` of a session at `at`: forget every row it keeps
   *  from then or before (a row with no time is one of them), the images
   *  anchored to them and their kept outputs, and remember the clear for
   *  the rows still to come. False for a clear no newer than the last one,
   *  which a bridge names again on each (re)connect. */
  #takeClear({ sessionId, at }: TranscriptClearedFrame): boolean {
    const last = this.#cleared.get(sessionId);
    if (last !== undefined && at <= last) return false;
    this.#cleared.set(sessionId, at);
    let dropped = this.#clearedRows.get(sessionId);
    if (!dropped) {
      dropped = new Set();
      this.#clearedRows.set(sessionId, dropped);
    }
    const history = this.#history.get(sessionId);
    if (history)
      for (const [key, frame] of history) {
        if (frame.t !== "msg" && frame.t !== "tool") continue;
        if (frame.at !== undefined && frame.at > at) continue;
        history.delete(key);
        dropped.add(key);
        if (frame.t === "tool")
          this.#toolOutputs.forget(sessionId, frame.callId);
      }
    const media = this.#media.get(sessionId);
    if (media)
      for (const [mediaId, { init }] of media)
        if (!history?.has(anchorKey(init))) media.delete(mediaId);
    return true;
  }

  /** Take a move of the session's active branch: forget the rows it dropped
   *  (`TranscriptRewoundFrame`), their kept outputs and the images anchored
   *  to them, and remember them for each replay. */
  #takeRewound({ sessionId, dropped }: TranscriptRewoundFrame): void {
    let rewound = this.#rewound.get(sessionId);
    if (!rewound) {
      rewound = new Set();
      this.#rewound.set(sessionId, rewound);
    }
    const history = this.#history.get(sessionId);
    for (const key of dropped) {
      history?.delete(key);
      rewound.delete(key);
      rewound.add(key);
      if (key.startsWith("t:"))
        this.#toolOutputs.forget(sessionId, key.slice(2));
    }
    for (const key of rewound) {
      if (rewound.size <= REWOUND_KEYS_MAX) break;
      rewound.delete(key);
    }
    const media = this.#media.get(sessionId);
    if (media)
      for (const [mediaId, { init }] of media)
        if (rewound.has(anchorKey(init))) media.delete(mediaId);
  }

  /** Whether a row frame belongs to the conversation the session's last
   *  clear emptied: a row that clear dropped (a backgrounded call's late
   *  update, the end a snapshot's open call gets), or one whose own time is
   *  that clear's or earlier (a Collab snapshot re-sends the whole session).
   *  Such a row stays dropped, whatever its later frames carry. */
  #clearedAway(frame: MsgFrame | ToolFrame): boolean {
    const at = this.#cleared.get(frame.sessionId);
    if (at === undefined) return false;
    const key = transcriptRowKey(frame);
    const dropped = this.#clearedRows.get(frame.sessionId);
    if (dropped?.has(key)) return true;
    if (frame.at === undefined || frame.at > at) return false;
    dropped?.add(key);
    // A snapshot's translator kept the output before the card got here.
    if (frame.t === "tool")
      this.#toolOutputs.forget(frame.sessionId, frame.callId);
    return true;
  }

  /** Forget a session's clear once no bridge or room of it is left: a
   *  bridge that reconnects names it again. */
  #forgetClear(sessionId: string): void {
    this.#cleared.delete(sessionId);
    this.#clearedRows.delete(sessionId);
    this.#rewound.delete(sessionId);
  }

  /** Whether `frame` is a wait a Collab snapshot re-states from before omp
   *  opened the session in its current process (its prompt-control bridge's
   *  `startedAt`): a reopened editor window or a resume. The process the wait
   *  began in has ended, and that ended the wait, as its `bye` did. Without a
   *  bridge yet, the wait is kept. */
  #endedWithItsProcess(frame: AttentionFrame): boolean {
    const opened = this.#promptControlMeta.get(frame.sessionId)?.startedAt;
    return (
      frame.restored === true &&
      frame.at !== undefined &&
      opened !== undefined &&
      frame.at < opened
    );
  }

  /** Whether `frame` is a wait a Collab snapshot re-states from before this
   *  host-agent run, which the user answered or saw then, or nothing is known
   *  of: relayed, it would show a session they already read as waiting. One
   *  this run relayed itself (a reply that began before it) is its own. */
  #decidedBefore({ sessionId, at, restored }: AttentionFrame): boolean {
    return (
      restored === true &&
      at !== undefined &&
      at < this.#startedAt &&
      this.#waitStamps.get(sessionId) !== at &&
      this.#cfg.leftWaiting?.(sessionId, at) === false
    );
  }

  /** What the session waits on the user for now: its unsettled attention, its
   *  pending interactions and the wait its state tells of, and when the latest
   *  of them began. */
  #deskWait(sessionId: string): DeskWait | undefined {
    const at = this.#waits.get(sessionId)?.at;
    const pending = this.#pending.get(sessionId);
    const told = this.#stateWaits.get(sessionId);
    if (!this.#waits.has(sessionId) && !pending?.size && !told)
      return undefined;
    let since = at;
    if (told && (since === undefined || told.since > since)) since = told.since;
    for (const asked of pending?.values() ?? [])
      if (asked.at !== undefined && (since === undefined || asked.at > since))
        since = asked.at;
    return {
      key: [at, ...(told ? [told.key] : []), ...(pending?.keys() ?? [])].join(
        "|",
      ),
      at,
      // Unstamped, it is taken as beginning now: no input shows it seen.
      since: since ?? Date.now(),
    };
  }

  /** The user had the session's wait in front of them at the desk: tell the
   *  phone, and through the feed the notifier. */
  #seenAtDesk(sessionId: string, wait: DeskWait): void {
    if (wait.at === undefined) this.#emit({ t: "deskSeen", sessionId });
    else {
      this.#deskSeenAt.set(sessionId, wait.at);
      this.#emit({ t: "deskSeen", sessionId, at: wait.at });
    }
  }

  /** Give a msg frame its `at` (the time its message was written) and, on a
   *  user message, the phone prompt it is. A frame that carries an `at`
   *  (Collab source time) keeps it; otherwise (the IPC feed) it takes the host
   *  time its message was first seen — the retained frame for the same msgId,
   *  so updates and a reconnecting client's replay agree. A user message seen
   *  for the first time is omp taking a prompt in: it claims the oldest
   *  delivered prompt with its text. One seen before keeps what it was named
   *  then, so a re-sent message never claims a second prompt. A labelled one
   *  (a `/btw` request, `BTW_INJECT_KIND`) is no phone prompt and claims none.
   *  `named`: the prompt it is known to be, when its row was forgotten. */
  #stampMsg(frame: MsgFrame, named?: string): MsgFrame {
    const seen = this.#history.get(frame.sessionId)?.get(`m:${frame.msgId}`);
    const known = seen?.t === "msg" ? seen : undefined;
    const at = frame.at ?? known?.at ?? Date.now();
    const clientId =
      frame.role !== "user" ||
      frame.clientId !== undefined ||
      frame.kind !== undefined
        ? frame.clientId
        : known
          ? known.clientId
          : (named ??
            this.#prompts.claim(frame.sessionId, frame.text, frame.at));
    const out = {
      ...frame,
      at,
      ...(clientId === undefined ? {} : { clientId }),
    };
    if (out.role === "user") this.#prompts.echoed(out);
    return out;
  }

  /** Give a tool frame its `at`: one that carries it (Collab history, the
   *  time of the message that made the call) keeps it; otherwise it takes
   *  the host time its call was first seen, so a clear tells its card from
   *  the ones after it and a reconnecting client's replay agrees. */
  #stampTool(frame: ToolFrame): ToolFrame {
    if (frame.at !== undefined) return frame;
    const seen = this.#history
      .get(frame.sessionId)
      ?.get(transcriptRowKey(frame));
    return {
      ...frame,
      at: (seen?.t === "tool" ? seen.at : undefined) ?? Date.now(),
    };
  }

  /** Give an interaction its `at`, the host time it was first seen. One that
   *  carries it keeps it; a re-sent id still pending keeps its first stamp, so
   *  the live frame and a reconnecting client's replay agree. */
  #stampInteractionAt(frame: InteractionFrame): InteractionFrame {
    if (frame.at !== undefined) return frame;
    const seen = this.#pending.get(frame.sessionId)?.get(frame.id)?.at;
    return { ...frame, at: seen ?? Date.now() };
  }

  /** Give an attention its `at`, the host time its wait began, which names the
   *  wait. One that carries it keeps it; otherwise each gets a later one than
   *  the session's last, even within one millisecond, so a new wait never
   *  takes an earlier one's name. */
  #stampAttentionAt(frame: AttentionFrame): AttentionFrame {
    const at =
      frame.at ??
      Math.max(Date.now(), (this.#waitStamps.get(frame.sessionId) ?? -1) + 1);
    this.#waitStamps.set(frame.sessionId, at);
    return frame.at === undefined ? { ...frame, at } : frame;
  }

  /** Drop a session's retained attention once a frame settles it (see
   *  `attentionSettledBy`); a newer attention replaces it in `#retain`. Runs
   *  before the frame is retained, so a `state` is judged against the last. */
  #settleWait(frame: UplinkFrame): void {
    if (frame.t === "attention" || !("sessionId" in frame)) return;
    const wait = this.#waits.get(frame.sessionId);
    if (wait === undefined) return;
    const last = this.#history.get(frame.sessionId)?.get("state");
    const wasStreaming = last?.t === "state" ? last.streaming : undefined;
    if (attentionSettledBy(wait.reason, frame, wasStreaming))
      this.#waits.delete(frame.sessionId);
  }

  /** Carry a session's live title into its list meta, so the session list a
   *  (re)connecting client paints first already has the title the transcript
   *  will show. An empty title never replaces a known one. The registry change
   *  broadcasts the updated list before the state frame itself is relayed. */
  #syncTitle(sessionId: string, title: string): void {
    if (title.length === 0) return;
    const control = this.#promptControlMeta.get(sessionId);
    if (control && control.title !== title)
      this.#promptControlMeta.set(sessionId, { ...control, title });
    const meta = this.#registry.get(sessionId);
    if (meta && meta.title !== title) this.#registry.upsert({ ...meta, title });
  }

  /** Retain what a (re)connecting client's {@link replay} rebuilds: one
   *  coalesced frame per message/tool plus the latest of each
   *  {@link SINGLETON_KEYS} frame, the unanswered interactions, the images
   *  and the unsettled attention. A `bye` retires all of it. */
  #retain(frame: UplinkFrame): void {
    if (frame.t === "bye") {
      this.#dropRetained(frame.sessionId);
      return;
    }
    if (
      frame.t === "mediaInit" ||
      frame.t === "mediaChunk" ||
      frame.t === "mediaError"
    ) {
      this.#retainMedia(frame);
      return;
    }
    if (frame.t === "interaction" || frame.t === "interactionEnd") {
      this.#retainPending(frame);
      return;
    }
    if (frame.t === "attention") {
      this.#waits.set(frame.sessionId, frame);
      return;
    }
    let key: string;
    if (frame.t === "msg" || frame.t === "tool") {
      key = transcriptRowKey(frame);
      // A move back onto its branch shows the row again.
      this.#rewound.get(frame.sessionId)?.delete(key);
    } else if (
      frame.t === "state" ||
      frame.t === "jobs" ||
      frame.t === "modelCatalog" ||
      frame.t === "modes" ||
      frame.t === "commands" ||
      frame.t === "agents" ||
      frame.t === "todos"
    )
      key = frame.t;
    else return; // controlError/resource* are events, not state
    let history = this.#history.get(frame.sessionId);
    if (!history) {
      history = new Map();
      this.#history.set(frame.sessionId, history);
    }
    // A reply that streams on after a later user message moves below it, as
    // the phone moves it, so a replay shows the same order.
    if (frame.t === "msg" && overtaken(history, key, frame))
      history.delete(key);
    history.set(key, frame);
    if (SINGLETON_KEYS.has(key)) return;
    let singletons = 0;
    for (const k of SINGLETON_KEYS) if (history.has(k)) singletons++;
    if (history.size - singletons <= HISTORY_MAX) return;
    for (const k of history.keys()) {
      if (SINGLETON_KEYS.has(k)) continue;
      history.delete(k);
      return;
    }
  }
  /** Track a session's unanswered interactions; `interactionEnd` settles one. */
  #retainPending(frame: InteractionFrame | InteractionEndFrame): void {
    let pending = this.#pending.get(frame.sessionId);
    if (frame.t === "interactionEnd") {
      pending?.delete(frame.id);
      return;
    }
    if (!pending) {
      pending = new Map();
      this.#pending.set(frame.sessionId, pending);
    }
    pending.set(frame.id, frame);
    const dialog = this.#deskDialogs.get(frame.sessionId);
    if (!dialog || dialog.asked) return;
    dialog.asked = true;
    this.#restateState(frame.sessionId);
  }
  #retainMedia(
    frame: MediaInitFrame | MediaChunkFrame | MediaErrorFrame,
  ): void {
    if (frame.t === "mediaError") {
      this.#media.get(frame.sessionId)?.delete(frame.mediaId);
      return;
    }
    let perSession = this.#media.get(frame.sessionId);
    if (!perSession) {
      perSession = new Map();
      this.#media.set(frame.sessionId, perSession);
    }
    if (frame.t === "mediaInit") {
      perSession.set(frame.mediaId, { init: frame, chunks: [], bytes: 0 });
    } else {
      const rec = perSession.get(frame.mediaId);
      if (!rec) return; // a chunk with no init — drop rather than orphan it
      rec.chunks.push(frame);
      rec.bytes += frame.data.length;
    }
    let total = 0;
    for (const rec of perSession.values()) total += rec.bytes;
    while (total > MEDIA_RETAIN_BYTES && perSession.size > 1) {
      const oldest = perSession.keys().next().value;
      if (oldest === undefined) break;
      total -= perSession.get(oldest)?.bytes ?? 0;
      perSession.delete(oldest);
    }
  }
  /** Forget what a replaced process of a still-registered session was asking,
   *  waiting on or holding: its replacement asks again for itself, and the
   *  prompts the old omp held never come back. History and media stay valid. */
  #forgetProcess(sessionId: string): void {
    this.#dropPending(sessionId);
    this.#waits.delete(sessionId);
    this.#stateWaits.delete(sessionId);
    this.#failPrompts(sessionId);
  }
  /** Forget a retired session's backfill: transcript, pending interactions,
   *  media, its wait and the prompts its omp held. */
  #dropRetained(sessionId: string): void {
    this.#history.delete(sessionId);
    this.#read.delete(sessionId);
    this.#unread.delete(sessionId);
    // A session still listed by its bridge, without its room, gets a window.
    if (this.#promptControls.has(sessionId)) this.#awaitWindow(sessionId);
    else this.#forgetWindow(sessionId);
    this.#dropPending(sessionId);
    this.#media.delete(sessionId);
    this.#toolOutputs.drop(sessionId);
    this.#waits.delete(sessionId);
    this.#stateWaits.delete(sessionId);
    this.#waitStamps.delete(sessionId);
    this.#deskSeenAt.delete(sessionId);
    this.#failPrompts(sessionId);
  }
  #emit(msg: ClientMessage): void {
    const wire = JSON.stringify(msg);
    for (const ws of this.#clients) ws.send(wire);
    for (const sink of this.#sinks) sink(msg);
  }
}
