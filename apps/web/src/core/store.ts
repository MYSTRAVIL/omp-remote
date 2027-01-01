import { type Loadable, reloading } from "@mystravil/hardpoint";
import {
  type AgentTranscriptFrame,
  type AttentionFrame,
  type CatalogModel,
  type CatalogRole,
  type HistoryEntry,
  type InteractionFrame,
  type ProjectIconsFrame,
  type ReplayEndFrame,
  type ReplayStartFrame,
  type SealedFrame,
  type SessionMeta,
  type SpawnErrorFrame,
  type TranscriptTrimmedFrame,
  type UplinkFrame,
  attentionSettledBy,
  displayTitle,
  normalizePromptText,
} from "@omp-remote/protocol";
import type { AgentTranscriptView } from "./agent-transcripts";
import type { AskDrafts } from "./ask-drafts";
import { sendRoute } from "./commands";
import { EmbedLoads } from "./embed-loads";
import type { MachineCatalog, MachineCatalogs } from "./machine-catalogs";
import type { MachinePresence } from "./machine-presence";
import { MachineUsage, type UsageOverview, mergeUsage } from "./machine-usage";
import type { NotifyAway } from "./notify-away";
import type { ProjectIcons } from "./project-icons";
import { projectPath } from "./project-path";
import { type RecentlyEnded, endedMeta } from "./recent-ended";
import { type Rewind, rewindPending } from "./rewind";
import { SeenWaits } from "./seen-waits";
import type { SessionListCache } from "./session-list-cache";
import type { SessionPref } from "./session-prefs";
import {
  type EndedNode,
  type MachineNode,
  type MachineSessions,
  type SpawnTargets,
  assembleTree,
} from "./session-tree";
import type { SpawnOptions } from "./spawn-frame";
import {
  type MediaEntry,
  type MessageEntry,
  type ModeRequest,
  type PromptCommand,
  type SentImage,
  type TranscriptState,
  buildTranscript,
  claimMediaFetch,
  claimToolOutputFetch,
  claimTranscriptFetch,
  dropLocalEcho,
  emptyTranscript,
  endTranscript,
  failAgentEchoes,
  failLocalEcho,
  interruptProcess,
  landRestored,
  moveLocalEchoes,
  reduceTranscript,
  restartTranscriptTransfers,
  restartTreeFetch,
  restoreLocalEcho,
  retryLocalEcho,
  settleRename,
  takeIntoWindow,
} from "./transcript";
import { failedTurnPrompts, namesFiles, typedText } from "./turn-errors";
import type { UnsentPrompts } from "./unsent-prompts";

/** A prompt as a resend sends it again: one not delivered (`failedPrompt`), or
 *  one whose turn failed (`failedTurnPrompt`). */
export interface FailedPrompt {
  text: string;
  mode: "steer" | "followUp" | "aside";
  /** Its photos this phone holds the bytes of. */
  images: SentImage[];
  /** It went with photos or files this phone has no copy of. */
  attachmentsGone: boolean;
  /** The session command it ran, if it ran one. */
  command?: PromptCommand;
}

/** `m`'s image as a resend sends it, from the bytes behind its `url`. */
function sentImage(m: MediaEntry, url: string): SentImage {
  return {
    url,
    name: m.name ?? "image",
    mimeType: m.mimeType,
    size: m.size,
    ...(m.file === undefined ? {} : { file: m.file }),
  };
}

/** Why a message to a subagent shows as not delivered when the client
 *  dropped it unsent or unacked (`AppStore.failPrompt`). */
export const AGENT_CHAT_DROPPED =
  "Your message didn't reach the session. Send it again once it is back.";

export interface AppState {
  /** Session-list selection: undefined = show the tree, set = show a session view. */
  selectedSessionId: string | undefined;
}

/** A phone-initiated spawn awaiting its session. `spawnId` is the nonce the host
 *  echoes back in `SessionMeta.spawnId`; the store opens the session whose
 *  `spawnId` matches. `status` drives the screen: `waiting` for the session,
 *  `live` the same once the host said the resumed session is already open on
 *  the desk (it opens here as soon as it is listed), `held` when another omp
 *  on the desk holds it without the bridge and the host launched nothing
 *  (the user may open a fork), `failed` when the host refused (`failure` says
 *  why) or nothing came in time (no `failure`). A session that registers
 *  after a failure still opens. */
export interface PendingSpawn {
  machineId: string;
  cwd: string;
  project: string;
  spawnId: string;
  /** The stored session this spawn reopens. omp keeps its id on resume unless
   *  another live omp holds that session: then, at its first write, it moves
   *  to a new id whose `SessionMeta.movedFrom` names this one. */
  resume?: string;
  status: "waiting" | "live" | "held" | "failed";
  /** What the spawn was sent with, for Try again. */
  options?: SpawnOptions;
  /** With `failed`: the host's refusal; absent when the deadline passed. */
  failure?: { code: SpawnFailureCode; detail?: string };
}

/** Why a host refused a spawn outright (not the two answers that move it on). */
export type SpawnFailureCode = Exclude<
  SpawnErrorFrame["code"],
  "resume-live" | "resume-held"
>;

type Listener = () => void;

/**
 * A session's pending interactions, tagged with the machine that delivered them.
 * The owner is the sole cleanup authority: only its own session snapshot (or its
 * disconnect) may retire these entries. That scoping is what keeps an unrelated
 * machine's snapshot from dropping a request that arrived before the owning
 * machine had ever listed its session.
 */
interface PendingQueue {
  /** Machine that raised these interactions — the only authority that can retire them. */
  machineId: string;
  /** Interaction id → frame, in first-seen order (a `Map` preserves insertion order). */
  readonly items: Map<string, InteractionFrame>;
  /** Lazily-built readonly view of `items`; reset to `undefined` when the queue mutates. */
  snapshot: readonly InteractionFrame[] | undefined;
}

/**
 * A session's host said it waits on the user (`attention`): for its turn
 * (`idle`, the agent settled) or for a tool approval asked at the desk
 * (`approval`). Each flag is a new wait.
 */
interface AttentionWait {
  machineId: string;
  reason: AttentionFrame["reason"];
  /** The host's `at`, when the frame carries one: its host-agent retains the
   *  wait and replays it with that `at` until a frame settles it. */
  at: number | undefined;
}

/**
 * A replay a machine is sending, between its `replayStart` and `replayEnd`,
 * checked against the interactions and waits shown from it before it began.
 */
interface ReplayCheck {
  /** Interactions shown before the replay and not re-sent yet, by session. */
  readonly unconfirmed: Map<string, Set<string>>;
  /**
   * Waits shown before the replay and not re-sent yet, by session. A replay
   * sends a session's history before its wait, so until then a frame for that
   * session may be history from before the wait and settles nothing.
   */
  readonly doubted: Map<string, AttentionWait>;
  /** The sessions it sent a whole `transcriptWindow` of, and whether one of
   *  them `settles`. */
  readonly read: Map<string, boolean>;
}

/** A session that ended this load; see `AppStore.#ended`. */
interface GoneSession {
  machineId: string;
  meta: SessionMeta;
  /** It left its machine's list without a `bye`: takes back what that ended
   *  in its transcript (`interruptProcess`). */
  left?: () => void;
  /** Since its `bye`, its machine sent a list without it: a list that names
   *  it now names it anew. */
  relists?: true;
}

/** The model/role/effort catalog delivered by the agent for a session. */
export interface SessionCatalog {
  models: CatalogModel[];
  roles: CatalogRole[];
  currentId?: string;
  currentEffort?: string;
  /** True when this catalog came from the user's curated omp config; a bare
   *  fallback catalog is `false`. The store refuses to downgrade a configured
   *  catalog to a fallback one. */
  configured?: boolean;
  /**
   * A session with no catalog of its own: the models its machine listed when
   * this device last heard (`MachineCatalogs`). They name the model the
   * session reports (`namedModel`), so a catalog that comes later shows the
   * same name; nothing offers them to pick.
   */
  machineModels?: readonly CatalogModel[];
}

/**
 * The model `models` lists as `id`: by its catalog id (`provider/id`), else
 * by the id within its provider (what omp reports for a session), else by
 * its name (a Collab footer reports that). Undefined when none does, or when
 * more than one does: a model two providers serve is not guessed.
 */
export function namedModel(
  models: readonly CatalogModel[],
  id: string,
): CatalogModel | undefined {
  const exact = models.find((m) => m.id === id);
  if (exact !== undefined) return exact;
  const byId = models.filter((m) => m.id.endsWith(`/${id}`));
  if (byId.length > 0) return byId.length === 1 ? byId[0] : undefined;
  const byName = models.filter((m) => m.name === id);
  return byName.length === 1 ? byName[0] : undefined;
}

/** Not known yet: shared, so a view that compares draws sees no change. */
const PENDING: Loadable<never> = { state: "pending" };
/** The value of every none, stale or not: `reloading` keeps the value, so
 *  `#named` tells a none from a catalog that came by it. */
const NONE: SessionCatalog = { models: [], roles: [] };
/** A session with no catalog, as its machine confirmed: shared and stable. */
const NO_CATALOG: Loadable<SessionCatalog> = { state: "ready", value: NONE };
/** A none kept while its session cannot be reached: stale, so it waits for
 *  nothing once the session is back (`#awaitsFooter`). */
const STALE_NONE: Loadable<SessionCatalog> = reloading(NO_CATALOG);
/** Shared, referentially-stable empty view so `pendingInteractions` of an idle
 *  session hands back the same array every call — cheap for renderer memoization. */
const NO_PENDING: readonly InteractionFrame[] = [];
/** Shared empty feature set for an agent that names none. */
const NO_FEATURES: ReadonlySet<string> = new Set();
/** How many moves (`SessionMeta.movedFrom`) the store remembers; the one
 *  listed least lately goes first. */
const MOVES_SEEN_MAX = 200;

/** What a host-agent says about the code it runs (`replayStart`). */
export interface MachineBuild {
  /** Its checkout's short git commit. */
  readonly build?: string;
  /** Its package version. */
  readonly version?: string;
}

/**
 * The PWA's single source of truth. It holds each attached machine's session
 * list (keyed by machineId) and the current selection routing the shell between
 * the tree and a session view. The tree is derived on demand via
 * `assembleTree`; the store never caches a stale copy.
 *
 * A `sessions` snapshot REPLACES a machine's list (the agent always sends the
 * whole list, never a delta) and is authoritative for THAT machine alone: it
 * retires the attention flags and pending interactions the machine owns but no
 * longer lists, leaving every other machine's state untouched. Streamed frames
 * are handled per type: `interaction`/`interactionEnd` maintain the pending-
 * decision queue, `attention` lights the tree badge, and `msg`/`tool`/`state`/
 * `controlError`/`bye` build the session transcript.
 */
export class AppStore {
  readonly #machines = new Map<string, MachineSessions>();
  readonly #transcripts = new Map<string, TranscriptState>();
  /** Sessions the host flagged as waiting on the user, with the
   *  machine that raised the flag so a disconnect/removal can retire it.
   *  Opening a session clears its flag, and so does its agent starting work
   *  again after an `idle` one; a still-pending interaction keeps
   *  `needsAttention` lit anyway. */
  readonly #attention = new Map<string, AttentionWait>();
  /** Pending user decisions per session; see {@link PendingQueue}. */
  readonly #pendingInteractions = new Map<string, PendingQueue>();
  /** Waits the user saw here (opened, or flagged while open), by session: the
   *  host's `at` of each, so a replay re-sending one does not flag it again,
   *  this load or after a reload (see {@link SeenWaits}). */
  readonly #seenWaits: SeenWaits;
  /** Replays machines are sending now, by machine; see {@link ReplayCheck}. */
  readonly #replays = new Map<string, ReplayCheck>();
  #state: AppState = { selectedSessionId: undefined };
  /** The open session's move to a new id, first listed while it was open,
   *  until another session is opened (see {@link movedTo}). */
  #move: { from: string; to: string } | undefined;
  /**
   * The moves this load listed (`SessionMeta.movedFrom`), by machine, new id
   * and the id it left, the one listed least lately first. A move is
   * followed only when first listed, so one whose new id drops out of a list
   * and comes back (a host-agent restart, a Collab room listed before its
   * bridge names the id it left) is not followed again.
   */
  readonly #movesSeen = new Set<string>();
  /** The open session as a machine last listed it in a known process (pid
   *  not 0), kept after it leaves the list (see {@link movedTo}). */
  #openRan: { machineId: string; session: SessionMeta } | undefined;
  /**
   * Each session's catalog as `catalogFor` hands it out: the one its machine
   * sent, or none once its machine sent an empty one, once a replay from it
   * ended without one, or once its machine listed it where none can come (no
   * bridge on it, or out of its machine's reach); a none stays until the
   * session's own catalog comes. A catalog kept across a lost link (its
   * machine dropped, or this phone's relay socket) is `stale` until its
   * machine sends it again. `listed`: its machine has listed the session
   * since the catalog came. A Collab room's bridge can send its catalog
   * before the room is listed; that catalog waits for the listing, and goes
   * with a lost link, a `bye` or forgetting the machine.
   */
  readonly #catalogs = new Map<
    string,
    { machineId: string; catalog: Loadable<SessionCatalog>; listed: boolean }
  >();
  /** Per catalog `MachineCatalogs` caches (it keeps each until it changes),
   *  the none a session of that machine gets; see `#named`. */
  readonly #namedNone = new WeakMap<
    MachineCatalog,
    { fresh: Loadable<SessionCatalog>; stale: Loadable<SessionCatalog> }
  >();
  /**
   * Machines whose model catalog this load confirmed: a session there sent
   * one, or a replay from it ended. The tree's machine catalog is pending
   * (none cached) or stale (cached) until then.
   */
  readonly #catalogsHeard = new Set<string>();
  /** Machines that answered usage this load: a `usage` frame, or the replay
   *  end of an agent that names no `features` (older than 2026-11-15, so
   *  possibly older than `usage` frames, 2026-10-09); see `usage`. */
  readonly #usageHeard = new Set<string>();
  #resourceSink: ((frame: UplinkFrame) => void) | undefined;
  readonly #listeners = new Set<Listener>();
  readonly #now: () => number;
  /** Monotonic id source for optimistic local prompt echoes. */
  #promptSeq = 0;
  /** Prompts this page sent that no replay has settled yet, by `clientId`:
   *  the session, its machine then, and the `#promptSeq` of the send. `held`:
   *  the replay that would have settled it came from an agent that could not
   *  tell for that session yet, so a window that `settles` does. */
  readonly #sent = new Map<
    string,
    {
      sessionId: string;
      machineId: string | undefined;
      seq: number;
      held?: true;
    }
  >();
  /**
   * Messages this phone sent subagents whose echo no fetch has taken in yet,
   * by `clientId` (this page's only: nothing keeps them on the device, since
   * no host names or lists one, and no view resends one): the session and
   * agent, and the user rows of that agent with the same words this phone had
   * fetched by the send, or seen take in another echo since, which never take
   * this one in (see
   * {@link addAgentChat}). No replay settles these: a host lists only
   * queued prompts.
   */
  readonly #agentEchoes = new Map<
    string,
    { sessionId: string; agentId: string; seen: Set<string> }
  >();
  /** Per machine, the last `sync` this phone sent it and the `#promptSeq`
   *  then; see {@link noteSync}. */
  readonly #syncs = new Map<string, { id: string; upTo: number }>();
  /** Prompts and subagent messages `PhoneClient` holds for a link to their
   *  machine, by `clientId`; see {@link holdPrompts}. */
  #heldPrompts: ReadonlySet<string> = new Set();
  /** A phone-initiated spawn awaiting the host to report its session. */
  #pendingSpawn: PendingSpawn | undefined;
  /** Names given to machines on this device (`MachineLabels`), by machineId. */
  #labels: ReadonlyMap<string, string> = new Map();
  /** Pins and names given to sessions on this device (`SessionPrefs`),
   *  machineId → sessionId. Shown by the tree only; never sent or cached. */
  #sessionPrefs: ReadonlyMap<string, ReadonlyMap<string, SessionPref>> =
    new Map();
  /** Each machine's last answer to Past sessions, by project cwd (undefined:
   *  every project; memory only). */
  readonly #history = new Map<
    string,
    Map<string | undefined, readonly HistoryEntry[]>
  >();
  /** Machines whose agent says it lists every project's past sessions. */
  readonly #historyAllProjects = new Set<string>();
  /** Where each machine's agent says it can open a spawned session, from its
   *  last `replayStart`; a machine whose agent says nothing has no entry. */
  readonly #spawnTargets = new Map<string, SpawnTargets>();
  /** What each machine's agent says it supports beyond the original protocol
   *  (`ReplayStartFrame.features`), from its last `replayStart`; an agent
   *  that says nothing has no entry. */
  readonly #features = new Map<string, ReadonlySet<string>>();
  /** The local files replies embed, once the reader opened them. */
  readonly embeds = new EmbedLoads();
  /**
   * Each machine's project headings and their own directories, from its last
   * `projectIcons` (memory only; every replay sends it again). A heading two
   * directories share is left out: its + cannot tell which one is meant.
   */
  readonly #projectRoots = new Map<string, ReadonlyMap<string, string>>();
  /**
   * Sessions that ended this load, with the machine and meta they had: they
   * said `bye`, or (`left`) their machine stopped listing them without one,
   * as when omp crashed or its terminal was closed. This keeps an ended
   * session's tab open (with Continue) while it stays selected. After a
   * `bye` it tells a reopened session (a new process, or the same one after
   * a list without it: `/resume` away and back) from a stale listing of the
   * ended one; one that only left is back once listed again.
   */
  readonly #ended = new Map<string, GoneSession>();

  /** Last-known catalog per machine, for the new-session dialog. */
  readonly #machineCatalogs: MachineCatalogs | undefined;
  /** The device's copy of the last session list, painted on a cold load. */
  readonly #sessionCache: SessionListCache | undefined;
  /** When this device last saw each machine online, for Settings. */
  readonly #presence: MachinePresence | undefined;
  /** Each machine's last plan-usage reading, kept on this device. */
  readonly #machineUsage: MachineUsage;
  /** This device's copy of each machine's away time (see {@link setNotifyAway}). */
  #notifyAway: NotifyAway | undefined;
  /** The prompts this device keeps until omp has them (see {@link setUnsentPrompts}). */
  #unsent: UnsentPrompts | undefined;
  /** The `clientId`s of this page's prompts that are kept there: a reload
   *  shows them again, so it loses none of their text. */
  readonly #kept = new Set<string>();
  /** Half-filled answers on this device (see {@link setAskDrafts}). */
  #askDrafts: AskDrafts | undefined;
  /** Each machine's project icons on this device (see {@link setProjectIcons}). */
  #projectIcons: ProjectIcons | undefined;
  /** Sessions that ended lately, kept on this device for a while (see {@link RecentlyEnded}). */
  readonly #recent: RecentlyEnded | undefined;
  /** Machines whose rows still come from that cache (no live snapshot yet). */
  readonly #stale = new Set<string>();
  /**
   * Machines whose rows await a live snapshot: rows from that cache, a machine
   * just listed or back online, or rows the relay link may have missed
   * changes to (see `awaitSnapshots` and `doubtLists`). The tree shows them
   * as syncing.
   */
  readonly #syncing = new Set<string>();
  /**
   * Machines `doubtLists` marked syncing whose rows were current until then:
   * the resume probe's pong (`confirmLists`) makes them current again.
   */
  readonly #doubted = new Set<string>();
  /**
   * Machines whose replay ended on the current relay link and that stayed
   * online since: every frame they send reaches this phone, so a session
   * they list from now on is known from its start (see `transcriptKnown`). A
   * lost link or the relay no longer listing the machine ends it.
   */
  readonly #replayed = new Set<string>();
  /** Sessions whose transcript this phone knows; see `transcriptKnown`. */
  readonly #known = new Set<string>();
  /** Cached machines no live machine list or frame has named yet this load. */
  readonly #cachedOnly = new Set<string>();
  /**
   * What each machine's host-agent last said about its build (`replayStart`),
   * kept for the load only. An agent that says none has no entry.
   */
  readonly #builds = new Map<string, MachineBuild>();
  /**
   * Machines seen online this load that the relay's live machine list no
   * longer carries: kept with their last rows, marked offline, until a later
   * list or any frame shows them back.
   */
  readonly #offline = new Set<string>();
  /** Machines just paired and not online yet (`setConnecting`). */
  readonly #connecting = new Set<string>();
  /**
   * Machines whose host-agent said it could not open this device's lines: it
   * no longer trusts this device, so this device has to pair with it again. Kept
   * across reconnects and machine lists, until a sealed exchange with the
   * machine succeeds (its ack, or a frame that opened under this phone's
   * keys) or the machine is forgotten here.
   */
  readonly #unpaired = new Set<string>();
  /**
   * Machines this browser holds a pairing for (`setPairedMachines`). The relay
   * lists only machines whose agent is connected, so these keep a place in the
   * tree, offline, while the relay does not list them.
   */
  #paired: ReadonlySet<string> = new Set();
  /** True once this load received live data (a machine list or a snapshot). */
  #live = false;

  constructor(
    now: () => number = Date.now,
    machineCatalogs?: MachineCatalogs,
    sessionCache?: SessionListCache,
    presence?: MachinePresence,
    machineUsage: MachineUsage = new MachineUsage({
      getItem: () => null,
      setItem: () => {},
    }),
    seenWaits: SeenWaits = new SeenWaits({
      getItem: () => null,
      setItem: () => {},
    }),
    recentlyEnded?: RecentlyEnded,
  ) {
    this.#now = now;
    this.#machineCatalogs = machineCatalogs;
    this.#sessionCache = sessionCache;
    this.#presence = presence;
    this.#machineUsage = machineUsage;
    this.#seenWaits = seenWaits;
    this.#recent = recentlyEnded;
  }

  /**
   * Paint the device's cached session list before the client connects. Each
   * cached machine is marked stale (and syncing) until its live snapshot
   * replaces its rows; one the first live machine list does not carry is
   * dropped, never having been seen online this load. Machines the store
   * already holds live data for are left alone.
   */
  restoreCachedList(): void {
    const cached = this.#sessionCache?.load() ?? [];
    let changed = false;
    for (const machine of cached) {
      if (this.#machines.has(machine.machineId)) continue;
      this.#machines.set(machine.machineId, {
        machineId: machine.machineId,
        label: machine.machineId,
        sessions: machine.sessions.map((s) => ({
          ...s,
          title: displayTitle(s.title),
          pid: 0,
        })),
      });
      this.#stale.add(machine.machineId);
      this.#syncing.add(machine.machineId);
      this.#cachedOnly.add(machine.machineId);
      changed = true;
    }
    if (changed) this.#emit();
  }

  /** True until this load's first live machine list or snapshot arrives. */
  connecting(): boolean {
    return !this.#live;
  }

  /**
   * The relay link carrying every machine's frames was lost: the new one's
   * sync resends each list, and until then every machine's rows may be out of
   * date, so each syncs until its next snapshot. A pong can no longer vouch
   * for rows `doubtLists` marked, a replay still being checked lost the rest
   * of its frames with the socket, a session listed before the next replay
   * ends may have frames this phone missed, and each catalog held is stale
   * until its machine sends it again.
   */
  awaitSnapshots(): void {
    this.#releasePrompts(() => true);
    this.#doubted.clear();
    this.#replays.clear();
    this.#replayed.clear();
    this.#reloadCatalogs(() => true);
    let changed = false;
    for (const id of this.#machines.keys()) {
      if (this.#syncing.has(id)) continue;
      this.#syncing.add(id);
      changed = true;
    }
    if (changed) this.#emit();
  }

  /**
   * The app came back from the background and the relay link is being
   * checked: the rows may be out of date if it died meanwhile, so each machine
   * with current rows syncs until the check's pong (`confirmLists`) or its next
   * snapshot, whichever comes first.
   */
  doubtLists(): void {
    let changed = false;
    for (const id of this.#machines.keys()) {
      if (this.#syncing.has(id)) continue;
      this.#syncing.add(id);
      this.#doubted.add(id);
      changed = true;
    }
    if (changed) this.#emit();
  }

  /**
   * The relay answered the check: the link stayed up, so every frame sent
   * before the pong has landed and the rows `doubtLists` marked are current.
   * Rows that were already awaiting a snapshot keep waiting.
   */
  confirmLists(): void {
    let changed = false;
    for (const id of this.#doubted)
      changed = this.#syncing.delete(id) || changed;
    this.#doubted.clear();
    if (changed) this.#emit();
  }

  getState(): AppState {
    return {
      selectedSessionId: this.#state.selectedSessionId,
    };
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Reconcile the set of connected machines from the relay's `machines`
   * control, sent on attach and again whenever a machine's agent registers or
   * drops. A newly listed machine gets an empty entry, syncing until its
   * first snapshot, so it shows in the tree before then. A machine seen online
   * this load that the list no longer carries keeps its rows, marked offline,
   * so its sessions (and an open one's draft) stay put until it returns; back
   * online, those rows sync until its next snapshot (`#backOnline`). A
   * cached machine no live list or frame has named this load (the first list
   * is the cold start's answer) is different: its cached rows cannot be
   * opened or used, so it never keeps them. A cached machine this browser is
   * still paired with becomes an empty offline entry (`#placePaired`), and one
   * it no longer pairs with is dropped. A disconnected
   * machine takes the attention flags and pending interactions it owned with
   * it; its replay brings the pending ones back. Its sessions' catalogs stay,
   * stale until it sends them again. Every listed machine counts as seen
   * online now.
   */
  setMachineList(machineIds: string[]): void {
    this.#presence?.observe(machineIds, this.#now());
    const connected = new Set(machineIds);
    for (const id of [...this.#machines.keys()]) {
      if (connected.has(id)) continue;
      this.#replays.delete(id);
      this.#releasePrompts((machineId) => machineId === id);
      this.#replayed.delete(id);
      // Cached rows of a machine this load never saw online: gone either way.
      // A paired one comes back below as an empty offline entry.
      if (this.#cachedOnly.delete(id)) {
        this.#machines.delete(id);
        this.#stale.delete(id);
        this.#syncing.delete(id);
        this.#doubted.delete(id);
      } else this.#offline.add(id);
    }
    this.#retire((owner) => !connected.has(owner));
    this.#reloadCatalogs((owner) => !connected.has(owner));
    for (const id of machineIds) {
      this.#cachedOnly.delete(id);
      this.#backOnline(id);
      if (!this.#machines.has(id)) {
        this.#machines.set(id, { machineId: id, label: id, sessions: [] });
        this.#syncing.add(id);
      }
    }
    this.#live = true;
    this.#placePaired();
    this.#saveList();
    this.#emit();
  }

  /**
   * The machines this browser holds a pairing for. Once the relay's first
   * machine list is in, each one it does not carry shows in the tree as
   * offline, so a paired desktop that is asleep still has its place and the
   * app never asks to pair what is paired. Call again after pairing or
   * forgetting a machine.
   */
  setPairedMachines(machineIds: Iterable<string>): void {
    this.#paired = new Set(machineIds);
    if (this.#placePaired()) this.#emit();
  }

  /**
   * `machineId` was just paired: until it reports in, the list says it is
   * connecting, not offline, which would read as a failed pairing. `false`
   * gives up on it. Coming online ends it too.
   */
  setConnecting(machineId: string, connecting: boolean): void {
    if (this.#connecting.has(machineId) === connecting) return;
    if (connecting) this.#connecting.add(machineId);
    else this.#connecting.delete(machineId);
    if (this.#offline.has(machineId)) this.#emit();
  }

  /** Give each paired machine without an entry an empty offline one, once the
   *  relay's list is in (before that it is only not heard from yet). */
  #placePaired(): boolean {
    if (!this.#live) return false;
    let changed = false;
    for (const id of this.#paired) {
      if (this.#machines.has(id)) continue;
      this.#machines.set(id, { machineId: id, label: id, sessions: [] });
      this.#offline.add(id);
      // When it returns its rows await a snapshot, like any machine just listed.
      this.#syncing.add(id);
      changed = true;
    }
    return changed;
  }

  /**
   * `machineId` is online again after the relay stopped listing it: its rows
   * are its last known list, so they sync until its next snapshot, as a newly
   * listed machine's do. A resume probe's pong cannot vouch for them. False
   * when it was not offline.
   */
  #backOnline(machineId: string): boolean {
    this.#connecting.delete(machineId);
    if (!this.#offline.delete(machineId)) return false;
    this.#syncing.add(machineId);
    this.#doubted.delete(machineId);
    return true;
  }

  /**
   * Where each machine's away time is kept on this device. A machine's
   * `awayPolicy` frame is written there so Settings shows what the machine
   * uses; it is never sent back.
   */
  setNotifyAway(away: NotifyAway): void {
    this.#notifyAway = away;
  }

  /**
   * Where the prompts sent from here are kept on this device until omp has
   * them. Those an earlier page load left show in their session at once, as
   * not delivered: nobody knows better until its machine replays, which may
   * confirm one or say it still waits. They are never sent from here but by
   * the user's Resend.
   */
  setUnsentPrompts(unsent: UnsentPrompts): void {
    this.#unsent = unsent;
    // Kept the newest first; shown in send order.
    for (const prompt of unsent.list().reverse()) {
      const transcript =
        this.#transcripts.get(prompt.sessionId) ?? emptyTranscript();
      this.#promptSeq += 1;
      if (!restoreLocalEcho(transcript, `pending-${this.#promptSeq}`, prompt))
        continue;
      this.#transcripts.set(prompt.sessionId, transcript);
      this.#kept.add(prompt.clientId);
    }
    if (this.#kept.size > 0) this.#emit();
  }

  /**
   * The user gives up the not-delivered prompt `clientId` of `sessionId`: its
   * bubble goes, and what this device kept of it. Nothing when it waits or is
   * omp's already. A host that has it after all still shows its row.
   */
  discardPrompt(sessionId: string, clientId: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (!transcript || !dropLocalEcho(transcript, clientId)) return;
    this.#sent.delete(clientId);
    this.#kept.delete(clientId);
    this.#unsent?.remove(clientId);
    this.#emit();
  }

  /**
   * Another tab changed the prompts kept on this device. One gone from there
   * was discarded, or omp has it: if it shows here as not delivered it goes
   * here too, so no Resend brings it back. omp's own row comes as ever.
   */
  followUnsentPrompts(): void {
    if (this.#unsent === undefined) return;
    const left = new Set(this.#unsent.list().map((prompt) => prompt.clientId));
    let changed = false;
    for (const clientId of this.#kept) {
      if (left.has(clientId)) continue;
      this.#kept.delete(clientId);
      for (const transcript of this.#transcripts.values())
        changed = dropLocalEcho(transcript, clientId) || changed;
    }
    if (changed) this.#emit();
  }

  /** Keep prompt `clientId` of `sessionId` on this device, as its echo has it
   *  now. */
  #keepPrompt(sessionId: string, clientId: string): void {
    const machineId = this.machineIdForSession(sessionId);
    const echo = this.#transcripts
      .get(sessionId)
      ?.entries.find((e) => e.kind === "message" && e.clientId === clientId);
    if (machineId === undefined || echo?.kind !== "message") return;
    const { text, promptMode, promptCommand, attached } = echo;
    const kept = this.#unsent?.put({
      clientId,
      machineId,
      sessionId,
      text,
      mode: promptMode ?? "followUp",
      ...(promptCommand === undefined ? {} : { command: promptCommand }),
      attachments: attached !== undefined,
    });
    if (kept) this.#kept.add(clientId);
    else this.#kept.delete(clientId);
  }

  /** The user messages in `frame` say which prompts omp has: none of those is
   *  kept any longer. A host that names no prompt confirmed one by its text
   *  (`localEcho`), so its echo, now the message, tells. */
  #dropTaken(
    frame: UplinkFrame | TranscriptTrimmedFrame,
    transcript: TranscriptState,
  ): void {
    if (frame.t !== "msg" || frame.role !== "user") return;
    let { clientId } = frame;
    if (clientId === undefined && this.#kept.size > 0) {
      const taken = transcript.entries.find(
        (e) => e.kind === "message" && e.msgId === frame.msgId,
      );
      if (taken?.kind === "message") clientId = taken.clientId;
    }
    if (clientId === undefined) return;
    this.#kept.delete(clientId);
    // Another tab may have kept it.
    this.#unsent?.remove(clientId);
  }

  /** omp moved session `from` to `to`: the prompts it has not taken in show
   *  there from now on, and are kept under that id. */
  #carryPrompts(from: string, to: string): void {
    const old = this.#transcripts.get(from);
    if (old === undefined || from === to) return;
    const transcript = this.#transcripts.get(to) ?? emptyTranscript();
    const moved = moveLocalEchoes(old, transcript);
    if (moved.length === 0) return;
    this.#transcripts.set(to, transcript);
    for (const clientId of moved) {
      const sent = this.#sent.get(clientId);
      if (sent) sent.sessionId = to;
    }
    this.#unsent?.move(from, to);
  }

  /** Where the answers half-filled into waiting questions are kept on this
   *  device: the store drops them once their question is over. */
  setAskDrafts(asks: AskDrafts): void {
    this.#askDrafts = asks;
  }

  /** Where each machine's `projectIcons` frames are kept on this device. */
  setProjectIcons(icons: ProjectIcons): void {
    this.#projectIcons = icons;
  }

  /**
   * Replace the names given to machines on this device. The tree shows a
   * machine's name in place of its default label (and sorts by it); a machine
   * without one keeps the default.
   */
  setMachineLabels(labels: ReadonlyMap<string, string>): void {
    this.#labels = new Map(labels);
    this.#emit();
  }

  /**
   * Replace the pins and names given to sessions on this device
   * (machineId → sessionId → pref). The tree lists a pinned session in its
   * machine's pinned block and shows a name in place of the title; the
   * device's list cache keeps the sessions' own titles.
   */
  setSessionPrefs(
    prefs: ReadonlyMap<string, ReadonlyMap<string, SessionPref>>,
  ): void {
    this.#sessionPrefs = new Map(
      [...prefs].map(([machineId, byId]) => [machineId, new Map(byId)]),
    );
    this.#emit();
  }

  /**
   * This device's pin and name for a listed (or ended this load) session, or
   * undefined when it has neither.
   */
  sessionPref(sessionId: string): SessionPref | undefined {
    const machineId =
      this.machineIdForSession(sessionId) ??
      this.#ended.get(sessionId)?.machineId;
    return machineId === undefined
      ? undefined
      : this.#sessionPrefs.get(machineId)?.get(sessionId);
  }

  /**
   * Drop a machine this browser no longer pairs with ("Forget on this
   * device"): its session list and every transcript, attention flag, pending
   * interaction and catalog it owned. Unlike a disconnect, nothing is kept
   * for a return — the rebuilt client never attaches to it again.
   */
  forgetMachine(machineId: string): void {
    this.#paired = new Set([...this.#paired].filter((id) => id !== machineId));
    // An offline machine may have no entry but still a cached catalog and a
    // last-seen time.
    this.#machineCatalogs?.forget(machineId);
    this.#presence?.forget(machineId);
    this.#machineUsage.forget(machineId);
    this.#projectIcons?.forget(machineId);
    this.#projectRoots.delete(machineId);
    this.#history.delete(machineId);
    this.#historyAllProjects.delete(machineId);
    this.#spawnTargets.delete(machineId);
    this.#features.delete(machineId);
    this.#replays.delete(machineId);
    this.#replayed.delete(machineId);
    this.#catalogsHeard.delete(machineId);
    this.#usageHeard.delete(machineId);
    this.#dropCatalogs((owner) => owner === machineId);
    this.#seenWaits.forget(machineId, () => true);
    this.#recent?.forgetMachine(machineId);
    for (const prompt of this.#unsent?.list() ?? [])
      if (prompt.machineId === machineId) {
        this.#transcripts.delete(prompt.sessionId);
        this.#kept.delete(prompt.clientId);
      }
    this.#unsent?.forgetMachine(machineId);
    for (const [sessionId, gone] of this.#ended)
      if (gone.machineId === machineId) {
        this.#ended.delete(sessionId);
        this.#transcripts.delete(sessionId);
        this.#known.delete(sessionId);
      }
    this.#unpaired.delete(machineId);
    this.#builds.delete(machineId);
    const machine = this.#machines.get(machineId);
    if (machine === undefined) return;
    this.#machines.delete(machineId);
    this.#stale.delete(machineId);
    this.#syncing.delete(machineId);
    this.#doubted.delete(machineId);
    this.#cachedOnly.delete(machineId);
    this.#offline.delete(machineId);
    for (const session of machine.sessions) {
      this.#transcripts.delete(session.id);
      this.#known.delete(session.id);
    }
    this.#retire((owner) => owner === machineId);
    this.#saveList();
    this.#emit();
  }

  /**
   * `machineId`'s host-agent said it could not open this device's lines: it
   * no longer trusts this device. The tree asks the user to pair this device with it
   * again, and stops waiting for its snapshot, until `markPaired`.
   */
  markUnpaired(machineId: string): void {
    if (this.#unpaired.has(machineId)) return;
    this.#unpaired.add(machineId);
    this.#emit();
  }

  /**
   * A sealed exchange with `machineId` succeeded (its ack, or a frame, opened
   * under this phone's keys): the pairing holds after all.
   */
  markPaired(machineId: string): void {
    if (this.#unpaired.delete(machineId)) this.#emit();
  }

  /**
   * Apply a sealed frame received for `machineId`; any frame shows the machine
   * online now, since only its live agent sends one (rows it kept while
   * offline sync until its snapshot), and paired with this
   * phone, since it opened here. A `sessions` snapshot moves the machine tree
   * and retires the sender's own attention + pending for any session it no
   * longer lists; `attention` starts a new wait on the user; `interaction`
   * queues a decision and `interactionEnd` (only from the owning machine)
   * dismisses one;
   * `msg`/`tool`/`state`/`jobs`/`modes`/`commands`/`agents`/`todos`/
   * `controlError`/`bye`/`transcriptCleared`/`rewound`/`sessionTree` build
   * the owning session's
   * transcript, listed or not (a prompt lost with its omp is refused after
   * its session left the list), `promptsQueued` makes prompts shown as not
   * delivered wait again, a `state` at work again ends a wait for the user's
   * turn, and a `bye` retires that session's attention + pending. An
   * `agentTranscript` answers this phone's fetch of a subagent's rows, and
   * takes in the echoes of what this phone sent the subagent that they show. A
   * `history`
   * answer is held per machine and project for Past sessions, and a
   * `spawnError` from the pending spawn's machine moves that spawn on (see
   * `PendingSpawn`). `replayStart` and
   * `replayEnd` bracket a replay (see `#beginReplay`), and inside one a
   * re-sent interaction or attention confirms what it names. Everything else
   * is ignored.
   */
  applyFrame(machineId: string, frame: SealedFrame): void {
    this.#presence?.observe([machineId], this.#now());
    this.#cachedOnly.delete(machineId);
    if (this.#backOnline(machineId)) this.#emit();
    this.markPaired(machineId);
    if (frame.t === "replayStart") {
      // Set or cleared on every replayStart: an agent that stopped saying it is
      // an older one in the machine's place, and gets no `openIn`.
      if (frame.spawnTargets)
        this.#spawnTargets.set(machineId, frame.spawnTargets);
      else this.#spawnTargets.delete(machineId);
      if (frame.features)
        this.#features.set(machineId, new Set(frame.features));
      else this.#features.delete(machineId);
      this.#beginReplay(machineId);
      this.#restartMachineTransfers(machineId);
      this.embeds.resume(this.#machineSessionIds(machineId));
      this.#noteBuild(machineId, frame);
      return;
    }
    if (frame.t === "replayEnd") {
      const read = this.#replays.get(machineId)?.read;
      this.#endReplay(machineId);
      this.#settlePrompts(machineId, frame, read);
      return;
    }
    if (
      frame.t === "embedData" ||
      frame.t === "embedError" ||
      frame.t === "embedSet"
    ) {
      this.embeds.take(frame);
      return;
    }
    const check = this.#replays.get(machineId);
    if (frame.t === "interaction")
      check?.unconfirmed.get(frame.sessionId)?.delete(frame.id);
    // A re-sent attention decides its session's wait: the same `at` continues
    // it, a new one replaces it.
    if (frame.t === "attention") check?.doubted.delete(frame.sessionId);
    if (frame.t === "sessions") {
      const existing = this.#machines.get(machineId);
      this.#machines.set(machineId, {
        machineId,
        label: existing?.label ?? machineId,
        sessions: frame.sessions.map((s) => ({
          ...s,
          title: displayTitle(s.title),
        })),
      });
      if (frame.historyAllProjects === true)
        this.#historyAllProjects.add(machineId);
      else this.#historyAllProjects.delete(machineId);
      // The sender's snapshot is authoritative for its own sessions only: retire
      // what it owns but no longer lists, leaving other machines' state intact.
      const listed = new Set(frame.sessions.map((s) => s.id));
      const left = (existing?.sessions ?? []).filter(
        (s) => !listed.has(s.id) && !this.#ended.has(s.id),
      );
      // What this machine listed before and no longer does has ended (or
      // moved to a new id, which is the same session), so it stays findable.
      const moved = new Set(frame.sessions.map((s) => s.movedFrom));
      // An id still listed keeps its own: omp held it, and resumed a copy.
      for (const { id, movedFrom } of frame.sessions)
        if (movedFrom !== undefined && !listed.has(movedFrom))
          this.#carryPrompts(movedFrom, id);
      for (const old of left) {
        if (!moved.has(old.id) && old.headless !== true)
          this.#recent?.record(machineId, this.#withLiveTitle(old));
        const transcript = this.#transcripts.get(old.id) ?? emptyTranscript();
        endTranscript(transcript);
        this.#transcripts.set(old.id, transcript);
        // Nothing it was running shows as running on; it runs again should
        // its bridge only have lost its link.
        const left = interruptProcess(transcript);
        this.#ended.set(old.id, { machineId, meta: old, left });
      }
      // A session listed with this `movedFrom` for the first time is a move
      // omp made: an entry fork or a promoted `/btw` (a desk rewind before
      // omp 19.4.9, which rewinds in place since), or a resume another live
      // omp held. The
      // session it left on this machine did not end, so it leaves the
      // recently ended list, where its own `bye` may have put it first (a
      // Collab room ends before its successor is found). The open view
      // follows it (`movedTo`). A move from an id this phone never saw (two
      // rewinds while it was away) is where the open session went when the
      // open session last ran in that same process and is gone from the
      // list. One omp process runs one session at a time, so the open id
      // listed in the successor's process is the old registration a move
      // leaves behind for a moment (a Collab room until the next poll).
      const open = this.#openRan;
      const openListed =
        open === undefined
          ? undefined
          : frame.sessions.find((s) => s.id === open.session.id);
      let move: { from: string; to: SessionMeta } | undefined;
      for (const session of frame.sessions) {
        const from = session.movedFrom;
        if (
          from === undefined ||
          !this.#newMove(machineId, session.id, from, existing)
        )
          continue;
        if (this.#ranOn(machineId, from, existing)) {
          this.#recent?.forget(from);
          if (this.#state.selectedSessionId === from)
            move = { from, to: session };
        } else if (
          move === undefined &&
          open?.machineId === machineId &&
          open.session.pid === session.pid &&
          open.session.cwd === session.cwd &&
          (openListed === undefined || openListed.pid === session.pid)
        ) {
          this.#recent?.forget(open.session.id);
          move = { from: open.session.id, to: session };
        }
      }
      if (move !== undefined) {
        // Two rewinds can be listed at once (b<-a, c<-b): go on to the last
        // id, along moves made in the same process.
        let to = move.to;
        for (let hop = 0; hop < frame.sessions.length; hop += 1) {
          const from = to;
          const next = frame.sessions.find(
            (s) => s.movedFrom === from.id && s.pid === from.pid,
          );
          if (next === undefined) break;
          to = next;
        }
        this.#move = { from: move.from, to: to.id };
        if (!listed.has(move.from)) this.#carryPrompts(move.from, to.id);
      }
      this.#noteOpenRan();
      // A resumed session comes back under its old id in a new process: its
      // transcript is live again. Entry ids are omp's own, so the replay
      // lands on the kept entries instead of doubling them. (One that another
      // live omp holds moves to a new id instead; see `movedTo`.)
      for (const session of frame.sessions) {
        const gone = this.#ended.get(session.id);
        // The process last listed under this id: a cached row's pid is 0,
        // unknown, so it never counts as a different process.
        const before =
          existing?.sessions.find((s) => s.id === session.id)?.pid ||
          gone?.meta.pid;
        const transcript = this.#transcripts.get(session.id);
        // What the old process was running died with it.
        if (transcript && before !== undefined && before !== session.pid)
          interruptProcess(transcript);
        // A host rename shows in the list as the name it asked for.
        const listedTitle = displayTitle(session.title);
        if (transcript?.rename?.name === listedTitle)
          settleRename(transcript, listedTitle);
        // The list a `bye` overtook on its way still names the ended session.
        // One that comes after a list without it means it: omp came back to
        // it in the same process.
        const stale =
          gone !== undefined &&
          !gone.left &&
          !gone.relists &&
          gone.meta.pid === session.pid;
        if (!stale) this.#recent?.forget(session.id);
        if (gone === undefined || stale) continue;
        if (gone.meta.pid === session.pid) gone.left?.();
        this.#revive(session.id);
      }
      for (const [sessionId, gone] of this.#ended)
        if (gone.machineId === machineId && !listed.has(sessionId))
          gone.relists = true;
      this.#retire(
        (owner, sessionId) => owner === machineId && !listed.has(sessionId),
      );
      // A catalog goes with a session no longer listed; one that came before
      // its session was ever listed waits for the listing.
      for (const [sessionId, entry] of this.#catalogs) {
        if (entry.machineId !== machineId) continue;
        if (listed.has(sessionId)) entry.listed = true;
        else if (entry.listed) this.#catalogs.delete(sessionId);
      }
      // A session listed where no catalog can come now has none, and keeps
      // it until its own comes. After a host-agent restart a Collab room is
      // listed before its bridge reconnects, and the bridge's catalog lands
      // after the listing that names its controls: the chip keeps its model
      // meanwhile instead of going blank. Listed unreachable, no footer can
      // come either: its none turns stale, so what the chip shows then stays
      // once the session is back, until its footer or catalog comes, instead
      // of waiting again (`#awaitsFooter`).
      for (const session of frame.sessions) {
        const kept = this.#catalogs.get(session.id)?.catalog;
        if (session.reachable === false) {
          if (
            kept === undefined ||
            (kept.state === "ready" && kept.value === NONE && !kept.stale)
          )
            this.#catalogs.set(session.id, {
              machineId,
              catalog: STALE_NONE,
              listed: true,
            });
        } else if (session.controls === undefined && kept === undefined)
          this.#catalogs.set(session.id, {
            machineId,
            catalog: NO_CATALOG,
            listed: true,
          });
      }
      // The waits the user saw there went with them.
      this.#seenWaits.forget(machineId, (sessionId) => !listed.has(sessionId));
      this.#noteListed(machineId, frame.sessions);
      this.#stale.delete(machineId);
      this.#syncing.delete(machineId);
      this.#doubted.delete(machineId);
      this.#live = true;
      this.#saveList();
      this.#emit();
      return;
    }
    if (frame.t === "history") {
      let projects = this.#history.get(machineId);
      if (projects === undefined) {
        projects = new Map();
        this.#history.set(machineId, projects);
      }
      projects.set(frame.cwd, frame.entries);
      this.#emit();
      return;
    }
    if (frame.t === "spawnError") {
      // Broadcast to every phone of the machine: only the one waiting on this
      // very spawn moves on. An answer that comes after the deadline still
      // replaces the bare "no answer" with the host's reason.
      const pending = this.#pendingSpawn;
      if (
        (pending?.status !== "waiting" &&
          !(pending?.status === "failed" && pending.failure === undefined)) ||
        pending.machineId !== machineId ||
        pending.spawnId !== frame.spawnId
      )
        return;
      const { code, detail } = frame;
      this.#pendingSpawn = {
        ...pending,
        ...(code === "resume-live"
          ? { status: "live" as const }
          : code === "resume-held"
            ? { status: "held" as const }
            : {
                status: "failed" as const,
                failure: { code, ...(detail === undefined ? {} : { detail }) },
              }),
      };
      this.#emit();
      return;
    }
    if (frame.t === "awayPolicy") {
      // The machine owns its away time: take its value, send nothing.
      this.#notifyAway?.set(machineId, frame.awaySec);
      this.#emit();
      return;
    }
    if (frame.t === "usage") {
      this.#machineUsage.observe(machineId, frame);
      this.#usageHeard.add(machineId);
      this.#emit();
      return;
    }
    if (frame.t === "projectIcons") {
      const icons = this.#projectIcons?.observe(machineId, frame) === true;
      if (this.#observeRoots(machineId, frame) || icons) this.#emit();
      return;
    }
    if (frame.t === "deskSeen") {
      // The user had this wait in front of them at the desk: it counts as
      // opened here, so neither it nor a replay of it flags the session.
      const { sessionId, at } = frame;
      if (at === undefined) return;
      this.#seenWaits.set(sessionId, { machineId, at });
      const wait = this.#attention.get(sessionId);
      if (wait?.machineId !== machineId || wait.at !== at) return;
      this.#attention.delete(sessionId);
      this.#emit();
      return;
    }
    if (frame.t === "modelCatalog") {
      const first = !this.#catalogsHeard.has(machineId);
      this.#catalogsHeard.add(machineId);
      // omp may load the bridge in more than one context; an early/probe load
      // with no config visible emits a bare fallback catalog (configured false
      // or absent). Never let it clobber a curated catalog already stored for
      // this session, regardless of which arrives first; the session still
      // has one, so a curated catalog kept stale is current again.
      const kept = this.#catalogs.get(frame.sessionId);
      const existing = kept?.catalog;
      if (
        !frame.configured &&
        existing?.state === "ready" &&
        existing.value.configured === true
      ) {
        if (existing.stale === true)
          this.#catalogs.set(frame.sessionId, {
            machineId,
            catalog: { state: "ready", value: existing.value },
            listed: kept?.listed === true,
          });
        if (first || existing.stale === true) this.#emit();
        return;
      }
      // One with nothing in it says the session has none (a bridge whose omp
      // could not list models, or the host-agent for a bridge that sent
      // none): the machine's cached models still name the session's model.
      const none =
        frame.models.length === 0 &&
        frame.roles.length === 0 &&
        frame.currentId === undefined &&
        frame.currentEffort === undefined;
      if (!none) this.#machineCatalogs?.observe(machineId, frame);
      this.#catalogs.set(frame.sessionId, {
        machineId,
        catalog: none
          ? NO_CATALOG
          : {
              state: "ready",
              value: {
                models: frame.models,
                roles: frame.roles,
                currentId: frame.currentId,
                currentEffort: frame.currentEffort,
                configured: frame.configured,
              },
            },
        listed:
          kept?.listed === true ||
          this.#machines
            .get(machineId)
            ?.sessions.some((s) => s.id === frame.sessionId) === true,
      });
      this.#emit();
      return;
    }
    if (
      frame.t === "resourceProgress" ||
      frame.t === "resourceReady" ||
      frame.t === "resourceError"
    ) {
      this.#resourceSink?.(frame);
      return;
    }
    if (frame.t === "attention") {
      this.#flagWait(machineId, frame);
      return;
    }
    if (frame.t === "interaction") {
      let queue = this.#pendingInteractions.get(frame.sessionId);
      if (queue === undefined) {
        queue = { machineId, items: new Map(), snapshot: undefined };
        this.#pendingInteractions.set(frame.sessionId, queue);
      }
      // First-seen wins: a duplicate id is ignored, so order and idempotence hold.
      if (!queue.items.has(frame.id)) {
        queue.items.set(frame.id, frame);
        queue.snapshot = undefined;
        // The session asks something new: it no longer waits on its flag.
        this.#settleWait(machineId, frame, undefined);
        this.#emit();
      }
      return;
    }
    if (frame.t === "interactionEnd") {
      // Only the owning machine may end its interaction; a stale end relayed for
      // a session another machine owns is ignored.
      const queue = this.#pendingInteractions.get(frame.sessionId);
      if (queue?.machineId === machineId)
        this.dismissInteraction(frame.sessionId, frame.id);
      return;
    }
    if (frame.t === "agentTranscript") {
      this.#takeAgentTranscript(frame);
      return;
    }
    if (frame.t === "promptsQueued") {
      for (const clientId of frame.clientIds) {
        const sent = this.#sent.get(clientId);
        if (sent) sent.held = undefined;
      }
      if (this.#requeue(frame.clientIds)) this.#emit();
      return;
    }
    if (
      frame.t === "msg" ||
      frame.t === "tool" ||
      frame.t === "state" ||
      frame.t === "jobs" ||
      frame.t === "modes" ||
      frame.t === "commands" ||
      frame.t === "agents" ||
      frame.t === "todos" ||
      frame.t === "mediaInit" ||
      frame.t === "mediaChunk" ||
      frame.t === "mediaError" ||
      frame.t === "toolOutput" ||
      frame.t === "toolOutputError" ||
      frame.t === "transcriptTrimmed" ||
      frame.t === "transcriptPage" ||
      frame.t === "transcriptWindow" ||
      frame.t === "transcriptCleared" ||
      frame.t === "transcriptRewound" ||
      frame.t === "rewound" ||
      frame.t === "sessionTree" ||
      frame.t === "controlError" ||
      frame.t === "bye"
    ) {
      const current =
        this.#transcripts.get(frame.sessionId) ?? emptyTranscript();
      const title = current.footer?.title;
      const wasStreaming = current.footer?.streaming;
      // Nothing to draw or settle before the window's end.
      if (takeIntoWindow(current, frame)) return;
      // A host keeps nothing of a session that said goodbye. A state it
      // replays for a listed one came after: omp is back on that session in
      // the same process, and this phone missed the list between.
      if (
        check !== undefined &&
        frame.t === "state" &&
        this.#ended.has(frame.sessionId) &&
        this.machineIdForSession(frame.sessionId) === machineId
      ) {
        this.#recent?.forget(frame.sessionId);
        this.#revive(frame.sessionId);
      }
      const { window } = current;
      reduceTranscript(current, frame);
      this.#transcripts.set(frame.sessionId, current);
      if (frame.t === "transcriptWindow") {
        if (frame.phase === "end" && window !== undefined) {
          const waitedAt = this.#attention.get(frame.sessionId)?.at;
          for (const row of window) {
            this.#dropTaken(row, current);
            // Only what came after the wait began can end it.
            if (
              (row.t === "msg" || row.t === "tool") &&
              waitedAt !== undefined &&
              row.at !== undefined &&
              row.at > waitedAt
            )
              this.#settleWait(machineId, row, wasStreaming);
          }
          const { sessionId, settles = false } = frame;
          // Inside a replay, its end also says what is still queued.
          if (check !== undefined)
            check.read.set(sessionId, settles || !!check.read.get(sessionId));
          else this.#noteRead(sessionId, current, settles);
        }
      } else if (frame.t === "transcriptPage")
        for (const row of frame.frames) this.#dropTaken(row, current);
      else if (frame.t === "msg") this.#dropTaken(frame, current);
      if (frame.t === "msg" || frame.t === "tool" || frame.t === "state")
        this.#settleWait(machineId, frame, wasStreaming);
      // A session that says goodbye takes its attention + pending + catalog
      // with it.
      if (frame.t === "bye") {
        this.#attention.delete(frame.sessionId);
        this.#pendingInteractions.delete(frame.sessionId);
        this.#askDrafts?.removeSession(frame.sessionId);
        this.#catalogs.delete(frame.sessionId);
        this.#seenWaits.forget(
          machineId,
          (sessionId) => sessionId === frame.sessionId,
        );
        const gone = this.#ended.get(frame.sessionId);
        const meta =
          this.#machines
            .get(machineId)
            ?.sessions.find((s) => s.id === frame.sessionId) ??
          (gone?.machineId === machineId ? gone.meta : undefined);
        if (meta) {
          this.#ended.set(frame.sessionId, { machineId, meta });
          this.#recent?.record(
            machineId,
            this.#withLiveTitle(meta),
            frame.unexpected,
          );
        }
      }
      // The tree shows the live title; keep the cached list in step with it.
      if (current.footer?.title !== title) this.#saveList();
      this.#emit();
    }
  }

  select(sessionId: string | undefined): void {
    // Opening a session ends the wait its host flagged (the user has seen it,
    // so a replay re-sending it does not flag it again); a still-pending
    // interaction keeps `needsAttention` true — that decision outlives a glance.
    if (sessionId !== undefined) {
      const wait = this.#attention.get(sessionId);
      this.#attention.delete(sessionId);
      if (wait?.at !== undefined)
        this.#seenWaits.set(sessionId, {
          machineId: wait.machineId,
          at: wait.at,
        });
    }
    if (sessionId !== undefined) this.#reviveEnded(sessionId);
    if (sessionId !== this.#move?.from) this.#move = undefined;
    this.#state = { ...this.#state, selectedSessionId: sessionId };
    this.#noteOpenRan();
    this.#emit();
  }

  /**
   * Sessions that ended lately on this device (`RecentlyEnded`) that no
   * machine lists now, newest first. Offline or not, each belongs to the
   * machine it ran on.
   */
  recentlyEnded(): readonly (EndedNode & { machineId: string })[] {
    return (this.#recent?.list() ?? [])
      .filter((record) => this.machineIdForSession(record.id) === undefined)
      .map((record) => ({
        machineId: record.machineId,
        session: endedMeta(record),
        endedAt: record.endedAt,
        ...(record.unexpected ? { unexpected: true as const } : {}),
      }));
  }

  /**
   * Opening a recently ended session that this load never saw end (it ended
   * before a reload) shows its ended view, as one that said `bye` here does:
   * its tab with Continue, and no transcript to restore.
   */
  #reviveEnded(sessionId: string): void {
    if (this.machineIdForSession(sessionId) !== undefined) return;
    if (this.#ended.has(sessionId)) return;
    const record = this.#recent?.list().find((item) => item.id === sessionId);
    if (record === undefined) return;
    this.#ended.set(sessionId, {
      machineId: record.machineId,
      meta: endedMeta(record),
    });
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    transcript.ended = true;
    transcript.unexpected = record.unexpected;
    this.#transcripts.set(sessionId, transcript);
  }

  /** `sessionId` runs again. */
  #revive(sessionId: string): void {
    this.#ended.delete(sessionId);
    const transcript = this.#transcripts.get(sessionId);
    if (transcript === undefined) return;
    transcript.ended = false;
    transcript.unexpected = undefined;
  }

  /** A listed session's meta with the live title its transcript carries. */
  #withLiveTitle(session: SessionMeta): SessionMeta {
    const live = this.#transcripts.get(session.id)?.footer?.title;
    return live ? { ...session, title: live } : session;
  }

  /** Whether `sessionId` ran on `machineId` as this phone last knew it: in
   *  the machine's previous list (`before`), or ended there. */
  #ranOn(
    machineId: string,
    sessionId: string,
    before: MachineSessions | undefined,
  ): boolean {
    return (
      before?.sessions.some((s) => s.id === sessionId) === true ||
      this.#ended.get(sessionId)?.machineId === machineId ||
      this.#recent
        ?.list()
        .some((r) => r.machineId === machineId && r.id === sessionId) === true
    );
  }

  /**
   * Note that `machineId` lists `sessionId` as moved from `from`; true when
   * this load has not listed that move before. On a cold start the cached
   * rows stand in for the moves listed before the reload: they keep no
   * `movedFrom`, so a cached row of the new id is enough.
   */
  #newMove(
    machineId: string,
    sessionId: string,
    from: string,
    before: MachineSessions | undefined,
  ): boolean {
    const key = JSON.stringify([machineId, sessionId, from]);
    const cached = this.#stale.has(machineId);
    // Deleted and added again, so it goes to the end as listed last.
    const seen =
      this.#movesSeen.delete(key) ||
      before?.sessions.some(
        (s) => s.id === sessionId && (cached || s.movedFrom === from),
      ) === true;
    this.#movesSeen.add(key);
    if (this.#movesSeen.size > MOVES_SEEN_MAX) {
      const oldest = this.#movesSeen.values().next().value;
      if (oldest !== undefined) this.#movesSeen.delete(oldest);
    }
    return !seen;
  }

  /** Note where the open session runs while a machine lists it in a known
   *  process; opening another session drops the last one noted. */
  #noteOpenRan(): void {
    const id = this.#state.selectedSessionId;
    if (id !== this.#openRan?.session.id) this.#openRan = undefined;
    if (id === undefined) return;
    for (const machine of this.#machines.values()) {
      const session = machine.sessions.find((s) => s.id === id);
      if (session !== undefined && session.pid !== 0) {
        this.#openRan = { machineId: machine.machineId, session };
        return;
      }
    }
  }

  /** Record a phone-initiated spawn and show its waiting screen until the host
   *  reports a session carrying the matching `spawnId` (or, resuming, the
   *  stored session's own id). `options` are the choices it was sent with,
   *  which Try again reopens the dialog with. */
  beginSpawn(input: {
    machineId: string;
    cwd: string;
    spawnId: string;
    resume?: string;
    options?: SpawnOptions;
  }): void {
    // The project label is the cwd's last path segment (either separator).
    const project =
      input.cwd
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop() || input.cwd;
    this.#pendingSpawn = {
      machineId: input.machineId,
      cwd: input.cwd,
      project,
      spawnId: input.spawnId,
      ...(input.resume === undefined ? {} : { resume: input.resume }),
      ...(input.options === undefined ? {} : { options: input.options }),
      status: "waiting",
    };
    this.#emit();
  }

  /** The in-flight spawn, or undefined when none is pending. */
  pendingSpawn(): PendingSpawn | undefined {
    return this.#pendingSpawn ? { ...this.#pendingSpawn } : undefined;
  }

  /** The id of the session that fulfils the pending spawn, or undefined while
   *  none has registered yet. A session carrying the spawn's `spawnId` wins,
   *  under whatever id it runs: the bridge stamps it on a resume that omp
   *  moved to a new id too. Failing that, a resume matches the stored
   *  session's own id on the spawn's machine, as does a resume the host found
   *  already open on the desk (`live`). A session that only moved from the
   *  resumed id (a desk rewind of it) is another session. */
  resolveSpawn(): string | undefined {
    const pending = this.#pendingSpawn;
    if (pending === undefined || pending.status === "held") return undefined;
    let resumed: string | undefined;
    for (const machine of this.#machines.values())
      for (const session of machine.sessions) {
        if (session.spawnId === pending.spawnId) return session.id;
        if (
          machine.machineId === pending.machineId &&
          session.id === pending.resume
        )
          resumed ??= session.id;
      }
    return resumed;
  }

  /** The id the open session `sessionId` runs under now that omp moved it (an
   *  entry fork, a desk rewind before omp 19.4.9, or a resume another live
   *  omp held): a session on its
   *  machine first listed with `movedFrom` naming it while it was open. After
   *  moves the phone missed (two rewinds while it was away), a session first
   *  listed with `movedFrom` naming an id this phone never saw, once the open
   *  one is no longer listed, when it runs in the process and directory the
   *  open one last ran in. Each move counts once, so opening the old id
   *  again, or another session, never sends it on to a successor. */
  movedTo(sessionId: string): string | undefined {
    const move = this.#move;
    if (
      move?.from !== sessionId ||
      this.machineIdForSession(move.to) === undefined
    )
      return undefined;
    return move.to;
  }

  /** Mark the pending spawn failed (it never registered before the deadline). */
  failSpawn(): void {
    const status = this.#pendingSpawn?.status;
    if (this.#pendingSpawn && (status === "waiting" || status === "live")) {
      this.#pendingSpawn = { ...this.#pendingSpawn, status: "failed" };
      this.#emit();
    }
  }

  /** Drop the pending spawn (resolved, cancelled, or dismissed). */
  clearSpawn(): void {
    if (this.#pendingSpawn) {
      this.#pendingSpawn = undefined;
      this.#emit();
    }
  }

  /** A machine's last answer to Past sessions for `cwd` (every project when
   *  undefined); undefined until one lands. */
  historyFor(
    machineId: string,
    cwd: string | undefined,
  ): readonly HistoryEntry[] | undefined {
    return this.#history.get(machineId)?.get(cwd);
  }

  /** Whether `machineId`'s agent said, in its last session snapshot, that it
   *  answers Past sessions for every project at once. An older agent never says
   *  so, and drops such a request without answering. */
  historyAllProjects(machineId: string): boolean {
    return this.#historyAllProjects.has(machineId);
  }

  /** Drop the held answer for `cwd` (every project when undefined) before
   *  asking again, so Past sessions shows loading until the fresh one lands
   *  rather than a stale list. */
  clearHistory(machineId: string, cwd: string | undefined): void {
    if (this.#history.get(machineId)?.delete(cwd)) this.#emit();
  }

  /**
   * Plan usage across every machine, one entry per provider account. More
   * may come before the relay's first machine list, and while a machine in
   * reach (`#outOfReach`) has not answered this load (`#usageHeard`: its
   * `usage` frame, or the replay end of an agent too old to send one):
   * meanwhile the readings held (this device's copy and this load's frames)
   * are `stale`, and with nothing to show usage is `pending`. "None" is known
   * only once every machine in reach has answered, or none is in reach.
   */
  usage(): Loadable<UsageOverview> {
    const overview = mergeUsage(this.#machineUsage.readings);
    const awaited =
      !this.#live ||
      [...this.#machines.keys()].some(
        (id) => !this.#outOfReach(id) && !this.#usageHeard.has(id),
      );
    if (!awaited) return { state: "ready", value: overview };
    if (overview.accounts.length > 0 || overview.failures.length > 0)
      return { state: "ready", value: overview, stale: true };
    return PENDING;
  }

  /** The build `machineId`'s host-agent last reported, if it reports one. */
  machineBuild(machineId: string): MachineBuild | undefined {
    return this.#builds.get(machineId);
  }

  /** Whether the session needs the user: the host flagged it or a
   *  pending interaction is waiting on an answer. Pending survives `select`. */
  needsAttention(sessionId: string): boolean {
    return (
      this.#attention.has(sessionId) || this.#pendingInteractions.has(sessionId)
    );
  }

  /** Whether the session's host flagged a tool approval only the desk can give. */
  needsDeskApproval(sessionId: string): boolean {
    return this.#attention.get(sessionId)?.reason === "approval";
  }

  /**
   * How many listed sessions wait on the user (a pending interaction, or its
   * host's flag): the app badge. Undefined while a machine's list is in
   * doubt, since waits may then be missing or stale; a machine this phone has
   * to pair with again sends no list to wait for.
   */
  waitingCount(): number | undefined {
    if (
      !this.#live ||
      [...this.#syncing].some(
        (id) => !this.#offline.has(id) && !this.#unpaired.has(id),
      )
    )
      return undefined;
    let count = 0;
    for (const machine of this.#displayedMachines())
      for (const { id } of machine.sessions)
        if (
          this.#pendingInteractions.get(id)?.machineId === machine.machineId ||
          this.#attention.get(id)?.machineId === machine.machineId
        )
          count += 1;
    return count;
  }

  /** The `at` of the session's wait the user last saw on this device. */
  seenWaitAt(sessionId: string): number | undefined {
    return this.#seenWaits.get(sessionId)?.at;
  }

  /** The selected session's metadata, or undefined if none/unknown. An ended
   *  session stays selected (its tab open) after the host stops listing it. */
  selectedSession(): SessionMeta | undefined {
    const id = this.#state.selectedSessionId;
    if (id === undefined) return undefined;
    for (const m of this.#machines.values()) {
      const found = m.sessions.find((s) => s.id === id);
      if (found) return found;
    }
    return this.#ended.get(id)?.meta;
  }

  /** A session that ended this load and is no longer listed: the machine it
   *  ran on and its last meta, for Continue. */
  endedSession(
    sessionId: string,
  ): { machineId: string; meta: SessionMeta } | undefined {
    if (this.machineIdForSession(sessionId) !== undefined) return undefined;
    const gone = this.#ended.get(sessionId);
    return gone && { machineId: gone.machineId, meta: gone.meta };
  }

  /** The machineId owning the selected session (for routing control frames). */
  selectedMachineId(): string | undefined {
    const id = this.#state.selectedSessionId;
    return id === undefined ? undefined : this.machineIdForSession(id);
  }

  /** The live transcript for a session, or undefined if none has streamed yet. */
  transcriptFor(sessionId: string): TranscriptState | undefined {
    return this.#transcripts.get(sessionId);
  }

  /**
   * Whether this phone knows what `sessionId`'s transcript holds, so an empty
   * one is empty and not still on its way: a replay from its machine listed it
   * and ended, its machine listed it later on a link that carried such a
   * replay (every frame of it has reached this phone since), or this device
   * just started it fresh. Known stays known for the load: while a lost link
   * resyncs, the transcript held is the last known one.
   */
  transcriptKnown(sessionId: string): boolean {
    return this.#known.has(sessionId);
  }

  /**
   * Whether to ask the host for a deferred image's bytes now: true once per
   * announcement, marking the image asked for (see `claimMediaFetch`). Emits
   * nothing, since asking changes nothing on screen.
   */
  claimMediaFetch(sessionId: string, mediaId: string): boolean {
    const transcript = this.#transcripts.get(sessionId);
    return transcript !== undefined && claimMediaFetch(transcript, mediaId);
  }

  /**
   * Whether to ask the host for a call's whole output now: true once per
   * request, marking it asked for (see `claimToolOutputFetch`). Emits, since
   * the card shows the wait.
   */
  claimToolOutputFetch(sessionId: string, callId: string): boolean {
    const transcript = this.#transcripts.get(sessionId);
    if (!transcript || !claimToolOutputFetch(transcript, callId)) return false;
    this.#emit();
    return true;
  }

  /**
   * The `before` to ask the host's older rows of `sessionId` with, once per
   * fetch, marking it asked for (see `claimTranscriptFetch`); undefined when
   * there is nothing to ask for or a fetch is out. Emits, since the control
   * shows the wait.
   */
  claimTranscriptFetch(sessionId: string): string | undefined {
    const transcript = this.#transcripts.get(sessionId);
    const before = transcript && claimTranscriptFetch(transcript);
    if (before !== undefined) this.#emit();
    return before;
  }

  /**
   * This phone sent `sessionId` a mode switch: until the session's next
   * `modes` frame (or a refusal), its controls show `request` waiting, never
   * its outcome. Emits.
   */
  beginModeChange(sessionId: string, request: ModeRequest): void {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    transcript.modeChange = { request, at: this.#now() };
    this.#transcripts.set(sessionId, transcript);
    this.#emit();
  }

  /** The mode switch this phone sent `sessionId` never left (the link could
   *  not take it): nothing will answer it, so it stops waiting. */
  failModeChange(sessionId: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (transcript?.modeChange === undefined) return;
    transcript.modeChange = undefined;
    this.#emit();
  }

  /**
   * This phone asked `sessionId`'s host to name it `name`: it waits until the
   * session's own title moves off the one it has now (see `settleRename`),
   * or the host refuses. Emits.
   */
  beginRename(sessionId: string, name: string): void {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    const listed = this.#machines
      .get(this.machineIdForSession(sessionId) ?? "")
      ?.sessions.find((s) => s.id === sessionId)?.title;
    transcript.rename = {
      name,
      before: transcript.footer?.title ?? listed ?? "",
      at: this.#now(),
    };
    this.#transcripts.set(sessionId, transcript);
    this.#emit();
  }

  /** The rename this phone sent `sessionId` never left; it stops waiting. */
  failRename(sessionId: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (transcript?.rename === undefined) return;
    transcript.rename = undefined;
    this.#emit();
  }

  /**
   * This phone asks `sessionId` to move to another point of its tree
   * (`rewindTo`): `rewind` waits for its `rewound` or `controlError`. False,
   * changing nothing, while an earlier move still waits. Emits.
   */
  beginRewind(sessionId: string, rewind: Rewind): boolean {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    if (rewindPending(transcript.rewind)) return false;
    transcript.rewind = rewind;
    this.#transcripts.set(sessionId, transcript);
    this.#emit();
    return true;
  }

  /** Move `clientId` of `sessionId` gets no answer: it never left this phone
   *  or its time passed. It fails as a refusal from the host does; one
   *  answered meanwhile stays as it is. */
  failRewind(sessionId: string, clientId: string, message: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (
      transcript?.rewind?.clientId !== clientId ||
      !rewindPending(transcript.rewind)
    )
      return;
    transcript.rewind = { ...transcript.rewind, status: "moving" };
    reduceTranscript(transcript, {
      t: "controlError",
      sessionId,
      action: "rewindTo",
      code: "control-failed",
      message,
      clientId,
    });
    this.#emit();
  }

  /** The user gives up the move of `sessionId` that still waits: its
   *  `clientId`, or undefined when none does. Emits. */
  beginRewindCancel(sessionId: string): string | undefined {
    const transcript = this.#transcripts.get(sessionId);
    const rewind = transcript?.rewind;
    if (transcript === undefined || rewind?.status !== "moving") return;
    transcript.rewind = { ...rewind, status: "cancelling" };
    this.#emit();
    return rewind.clientId;
  }

  /** The cancel of move `clientId` never left: the move goes on. */
  failRewindCancel(sessionId: string, clientId: string): void {
    const transcript = this.#transcripts.get(sessionId);
    const rewind = transcript?.rewind;
    if (
      transcript === undefined ||
      rewind?.clientId !== clientId ||
      rewind.status !== "cancelling"
    )
      return;
    transcript.rewind = { ...rewind, status: "moving" };
    this.#emit();
  }

  /** The open view took in `sessionId`'s last move (its composer text). */
  takeRewound(sessionId: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (transcript?.rewound === undefined) return;
    transcript.rewound = undefined;
    this.#emit();
  }

  /** A move waits for its answer, or for the view to take in its text: a
   *  reload now would lose the message it brings back. */
  hasOpenRewind(): boolean {
    for (const { rewind, rewound } of this.#transcripts.values())
      if (rewindPending(rewind) || rewound !== undefined) return true;
    return false;
  }

  /** Whether to ask `sessionId`'s host for its tree now, under `clientId`:
   *  true, marking the fetch out, unless one is out already. Emits. */
  claimTreeFetch(sessionId: string, clientId: string): boolean {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    const { tree } = transcript;
    if (tree?.state === "pending" && tree.asked !== undefined) return false;
    transcript.tree = { state: "pending", asked: clientId };
    this.#transcripts.set(sessionId, transcript);
    this.#emit();
    return true;
  }

  /** The tree fetch `clientId` gets no answer; one answered meanwhile stays. */
  failTreeFetch(sessionId: string, clientId: string, error: string): void {
    const transcript = this.#transcripts.get(sessionId);
    if (
      transcript?.tree?.state !== "pending" ||
      transcript.tree.asked !== clientId
    )
      return;
    transcript.tree = { state: "error", error };
    this.#emit();
  }

  /** What `machineId`'s agent says it supports beyond the original protocol
   *  (`ReplayStartFrame.features`); empty for an agent that says nothing. */
  machineFeatures(machineId: string): ReadonlySet<string> {
    return this.#features.get(machineId) ?? NO_FEATURES;
  }

  /** Subagent `agentId`'s rows of `sessionId` as last fetched, or undefined
   *  before the first fetch. A new object whenever it changes. */
  agentTranscript(
    sessionId: string,
    agentId: string,
  ): AgentTranscriptView | undefined {
    return this.#transcripts.get(sessionId)?.agentTranscripts?.get(agentId);
  }

  /** Replace subagent `agentId`'s view in `sessionId`'s transcript: a new
   *  map and a new view, so the session view sees the change. */
  #setAgentView(
    sessionId: string,
    agentId: string,
    view: AgentTranscriptView,
  ): void {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    const views = new Map(transcript.agentTranscripts);
    views.set(agentId, view);
    transcript.agentTranscripts = views;
    this.#transcripts.set(sessionId, transcript);
  }

  /**
   * Whether to ask `sessionId`'s host for subagent `agentId`'s rows now,
   * under `reqId`: true, marking the fetch out, unless one is out already.
   * `lastActivity` is the subagent's at the time, so the next fetch waits for
   * it to move (see `fetchDelay`). The first fetch shows loading; a later
   * one keeps the rows on screen until its answer. Emits.
   */
  claimAgentTranscriptFetch(
    sessionId: string,
    agentId: string,
    reqId: string,
    lastActivity: number,
  ): boolean {
    const view = this.agentTranscript(sessionId, agentId);
    if (view?.asked !== undefined) return false;
    this.#setAgentView(sessionId, agentId, {
      status: view?.transcript === undefined ? "loading" : "ready",
      transcript: view?.transcript,
      older: view?.older ?? false,
      asked: reqId,
      askedAt: this.#now(),
      askedActivity: lastActivity,
    });
    this.#emit();
    return true;
  }

  /** This phone could not ask for subagent `agentId`'s rows (no link to its
   *  machine): the view says `error` and offers Retry. Emits. */
  failAgentTranscriptFetch(
    sessionId: string,
    agentId: string,
    error: string,
  ): void {
    const view = this.agentTranscript(sessionId, agentId);
    this.#setAgentView(sessionId, agentId, {
      ...view,
      status: "error",
      older: view?.older ?? false,
      error,
      asked: undefined,
    });
    this.#emit();
  }

  /**
   * This phone sent subagent `agentId` of `sessionId` the message `text` as
   * `clientId` (`agentChat`): its echo waits last in the agent's chat
   * (`TranscriptState.agentChats`) and the agent's last error goes. omp
   * answers a message it takes with nothing, so only a fetch of the agent's
   * rows that shows it takes the echo in (see `#confirmAgentEchoes`); a
   * `controlError` naming `clientId`, the client dropping it (`failPrompt`)
   * or the session ending fails it. A user row with the same words that
   * this phone fetched already is an earlier message and never takes it in.
   * Emits.
   */
  addAgentChat(
    sessionId: string,
    agentId: string,
    text: string,
    clientId: string,
  ): void {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    this.#promptSeq += 1;
    const echo: MessageEntry = {
      kind: "message",
      msgId: `pending-${this.#promptSeq}`,
      role: "user",
      text,
      streaming: false,
      pending: "steer",
      clientId,
    };
    const chats = new Map(transcript.agentChats);
    chats.set(agentId, {
      echoes: [...(chats.get(agentId)?.echoes ?? []), echo],
    });
    transcript.agentChats = chats;
    this.#transcripts.set(sessionId, transcript);
    const words = normalizePromptText(text);
    const seen = new Set<string>();
    const fetched = this.agentTranscript(sessionId, agentId)?.transcript;
    for (const entry of fetched?.entries ?? [])
      if (
        entry.kind === "message" &&
        entry.role === "user" &&
        normalizePromptText(entry.text) === words
      )
        seen.add(entry.msgId);
    this.#agentEchoes.set(clientId, { sessionId, agentId, seen });
    this.#emit();
  }

  /** The answer to this phone's subagent fetch: an answer to another phone's
   *  fetch, or to one this phone gave up on, is not this one's. */
  #takeAgentTranscript(frame: AgentTranscriptFrame): void {
    const view = this.agentTranscript(frame.sessionId, frame.agentId);
    if (view === undefined || view.asked !== frame.reqId) return;
    if (frame.error !== undefined) {
      this.#setAgentView(frame.sessionId, frame.agentId, {
        ...view,
        status: "error",
        error: frame.error,
        asked: undefined,
      });
      this.#emit();
      return;
    }
    // The host sends settled rows: each answer is folded afresh, never
    // merged into the last. No fetch reaches a subagent call's whole
    // output, so a cut preview stays as it is.
    const transcript = buildTranscript(frame.frames);
    for (const entry of transcript.entries)
      if (entry.kind === "tool") entry.truncated = false;
    this.#setAgentView(frame.sessionId, frame.agentId, {
      status: "ready",
      transcript,
      older: frame.older,
      askedAt: view.askedAt,
      askedActivity: view.askedActivity,
    });
    this.#confirmAgentEchoes(frame.sessionId, frame.agentId, transcript);
    this.#emit();
  }

  /**
   * Take in the echoes of what this phone sent subagent `agentId` that its
   * fetched `rows` show. Each takes the first user row with its words that
   * it has not seen (see `addAgentChat`) and no other echo took, and goes.
   * Waiting echoes choose first, oldest first, then failed ones (one got
   * there after all): a message resent after a refusal is the one a new
   * row confirms, never the refused copy left standing for it. A row taken
   * is seen by the echoes left, so a later answer holding it again takes in
   * none of them. With no failed echo left, the agent's error goes.
   */
  #confirmAgentEchoes(
    sessionId: string,
    agentId: string,
    rows: TranscriptState,
  ): void {
    const transcript = this.#transcripts.get(sessionId);
    const chat = transcript?.agentChats?.get(agentId);
    if (transcript === undefined || chat === undefined) return;
    const taken = new Set<string>();
    const confirmed = new Set<MessageEntry>();
    const order = [
      ...chat.echoes.filter((echo) => echo.failed !== true),
      ...chat.echoes.filter((echo) => echo.failed === true),
    ];
    for (const echo of order) {
      const sent =
        echo.clientId === undefined
          ? undefined
          : this.#agentEchoes.get(echo.clientId);
      const words = normalizePromptText(echo.text);
      const row = rows.entries.find(
        (entry): entry is MessageEntry =>
          entry.kind === "message" &&
          entry.role === "user" &&
          !taken.has(entry.msgId) &&
          sent?.seen.has(entry.msgId) !== true &&
          normalizePromptText(entry.text) === words,
      );
      if (row === undefined) continue;
      taken.add(row.msgId);
      confirmed.add(echo);
      if (echo.clientId !== undefined) this.#agentEchoes.delete(echo.clientId);
    }
    const left = chat.echoes.filter((echo) => !confirmed.has(echo));
    if (taken.size === 0) return;
    for (const echo of left) {
      const sent =
        echo.clientId === undefined
          ? undefined
          : this.#agentEchoes.get(echo.clientId);
      for (const msgId of taken) sent?.seen.add(msgId);
    }
    const chats = new Map(transcript.agentChats);
    chats.set(
      agentId,
      chat.error !== undefined && left.some((echo) => echo.failed === true)
        ? { echoes: left, error: chat.error }
        : { echoes: left },
    );
    transcript.agentChats = chats;
  }

  /** A subagent fetch out on a link that went away will not be answered: it
   *  can be asked again. False when none was out. */
  #restartAgentFetches(transcript: TranscriptState): boolean {
    const views = transcript.agentTranscripts;
    if (views === undefined) return false;
    let changed = false;
    const next = new Map(views);
    for (const [agentId, view] of views) {
      if (view.asked === undefined) continue;
      // Its answer is lost: ask again whatever the subagent did meanwhile.
      next.set(agentId, {
        ...view,
        asked: undefined,
        askedActivity: undefined,
      });
      changed = true;
    }
    if (changed) transcript.agentTranscripts = next;
    return changed;
  }

  /**
   * A new relay socket opened: image, tool-output, older-row and subagent
   * transfers cut on the old one start over (see
   * `restartTranscriptTransfers`). Emits only for a subagent view whose fetch
   * was out; the next draw asks for the rest again, and the resync's
   * re-announcements do not ask twice.
   */
  restartTransfers(): void {
    let changed = false;
    for (const transcript of this.#transcripts.values()) {
      restartTranscriptTransfers(transcript);
      changed = this.#restartAgentFetches(transcript) || changed;
      changed = restartTreeFetch(transcript) || changed;
    }
    // An open subagent view or tree asks again once it sees its fetch is no
    // longer out.
    if (changed) this.#emit();
  }

  /** The machine's sessions, ended ones this phone still shows included. */
  #machineSessionIds(machineId: string): Set<string> {
    const sessionIds = new Set<string>();
    for (const session of this.#machines.get(machineId)?.sessions ?? [])
      sessionIds.add(session.id);
    for (const [sessionId, gone] of this.#ended)
      if (gone.machineId === machineId) sessionIds.add(sessionId);
    return sessionIds;
  }

  /**
   * `machineId` starts a replay: its host-agent holds fresh state, so an
   * answer still owed from before (lost with a restarted agent while the
   * socket stayed up) will not come. The same restart as a new socket, for
   * that machine's sessions only. A fetch answered just before the replay may
   * be asked twice.
   */
  #restartMachineTransfers(machineId: string): void {
    let changed = false;
    for (const sessionId of this.#machineSessionIds(machineId)) {
      const transcript = this.#transcripts.get(sessionId);
      if (!transcript) continue;
      restartTranscriptTransfers(transcript);
      changed = this.#restartAgentFetches(transcript) || changed;
      changed = restartTreeFetch(transcript) || changed;
    }
    if (changed) this.#emit();
  }

  /**
   * Optimistically echo a just-sent prompt into its session transcript so the
   * user sees it immediately, before the agent's own message frame lands. A
   * mid-turn `steer` in particular is only echoed by the agent once consumed;
   * this bridges that gap. The echo waits last until the host's user message
   * confirms it (by `clientId`, or by text from an older host), so it never
   * duplicates; see `reduceTranscript`. The photos sent with it show in it
   * from this phone's own copies, which the host's copies take over;
   * `attachments` counts all it went with, files too. Its text is kept on this
   * device until then (`setUnsentPrompts`).
   */
  addPendingPrompt(
    sessionId: string,
    text: string,
    mode: "steer" | "followUp" | "aside",
    clientId?: string,
    images: readonly SentImage[] = [],
    command?: PromptCommand,
    attachments = images.length,
  ): void {
    const transcript = this.#transcripts.get(sessionId) ?? emptyTranscript();
    landRestored(transcript);
    this.#promptSeq += 1;
    const msgId = `pending-${this.#promptSeq}`;
    transcript.entries.push({
      kind: "message",
      msgId,
      role: "user",
      text,
      streaming: false,
      pending: mode === "aside" ? "followUp" : mode,
      promptMode: mode,
      ...(command === undefined ? {} : { promptCommand: command }),
      ...(clientId === undefined ? {} : { clientId }),
      ...(attachments > 0 ? { attached: "here" as const } : {}),
      ...(attachments > images.length ? { files: true as const } : {}),
      ...(images.length === 0
        ? {}
        : {
            media: images.map((image, i) => ({
              mediaId: `${msgId}:${i}`,
              name: image.name,
              mimeType: image.mimeType,
              size: image.size,
              totalChunks: 0,
              chunks: [],
              received: 0,
              status: "ready" as const,
              dataUrl: image.url,
              ...(image.file === undefined ? {} : { file: image.file }),
              local: true as const,
            })),
          }),
    });
    this.#transcripts.set(sessionId, transcript);
    if (clientId !== undefined) {
      this.#track(sessionId, clientId);
      this.#keepPrompt(sessionId, clientId);
    }
    this.#emit();
  }

  /** Watch prompt `clientId`, sent to `sessionId` as the newest send, for
   *  the outcomes that fail its echo (`failPrompt`, `#settlePrompts`). */
  #track(sessionId: string, clientId: string): void {
    this.#sent.set(clientId, {
      sessionId,
      machineId: this.machineIdForSession(sessionId),
      seq: this.#promptSeq,
    });
  }

  /**
   * The prompt behind `sessionId`'s not-delivered echo `clientId`, as a
   * resend sends it again: its text, send mode and the photos it showed from
   * this phone's own copies. Undefined when no echo with that id failed.
   */
  failedPrompt(sessionId: string, clientId: string): FailedPrompt | undefined {
    for (const e of this.#transcripts.get(sessionId)?.entries ?? [])
      if (e.kind === "message" && e.failed === true && e.clientId === clientId)
        return {
          text: e.text,
          mode: e.promptMode ?? "followUp",
          ...(e.promptCommand === undefined
            ? {}
            : { command: e.promptCommand }),
          attachmentsGone: e.attached === "gone" || e.files === true,
          images: (e.media ?? []).flatMap((m) =>
            m.local && m.dataUrl !== undefined ? [sentImage(m, m.dataUrl)] : [],
          ),
        };
    return undefined;
  }

  /**
   * The prompt of the failed turn whose error row is `errorId`, as a resend
   * sends it again: as typed, queued, with the photos this phone holds, its
   * own copies or the host's. A command this page no longer knows (sent
   * before a reload, or from elsewhere) is read from the text, as the
   * composer reads a draft. The files and videos of a plain prompt go as its
   * text: the host's notes there name where it saved them. A command expands
   * anew, without those notes, so its videos go up again and its files are
   * gone. Only an echo of this phone's knows what it went with: omp's row of a
   * skill names no files, so once a reload dropped the echo, a skill sent with
   * one goes again without it and without a question. Undefined when that turn
   * can't be sent again (`failedTurnPrompts`).
   */
  failedTurnPrompt(
    sessionId: string,
    errorId: string,
  ): FailedPrompt | undefined {
    const transcript = this.#transcripts.get(sessionId);
    if (transcript === undefined || transcript.ended) return undefined;
    const prompt = failedTurnPrompts(transcript.entries).get(errorId);
    if (prompt === undefined) return undefined;
    const text = typedText(prompt);
    const command =
      prompt.promptCommand ?? this.#listedCommand(sessionId, text);
    const media = (prompt.media ?? []).filter(
      (m) => command !== undefined || !m.mimeType.startsWith("video/"),
    );
    const images = media.flatMap((m) =>
      m.status === "ready" && m.dataUrl !== undefined
        ? [sentImage(m, m.dataUrl)]
        : [],
    );
    const noted = namesFiles(prompt.text);
    // Sent before a reload with attachments its row now shows nothing of.
    const unseen = prompt.attached === "gone" && media.length === 0 && !noted;
    // The notes of a command's files are not in its new expansion.
    const unnamed =
      prompt.promptCommand !== undefined &&
      (prompt.files === true || (prompt.attached === "gone" && noted));
    return {
      text,
      mode: "followUp",
      images,
      attachmentsGone: images.length < media.length || unseen || unnamed,
      ...(command === undefined ? {} : { command }),
    };
  }

  /** The command `sessionId` runs for a send of `text`; undefined when it is
   *  plain text there. */
  #listedCommand(sessionId: string, text: string): PromptCommand | undefined {
    const session = [...this.#machines.values()]
      .flatMap((machine) => machine.sessions)
      .find((s) => s.id === sessionId);
    if (session?.controls?.includes("commands") !== true) return undefined;
    const commands = this.#transcripts.get(sessionId)?.commands ?? [];
    // No app action: one would have run on the phone, never as a prompt.
    const route = sendRoute(text.trim(), [], commands);
    return route.kind === "command"
      ? { name: route.name, args: route.args }
      : undefined;
  }

  /**
   * Prompt `clientId`, whose echo failed, was sent again under the same id:
   * the same echo waits again, last, as a new send (see `retryLocalEcho`).
   * `withoutPhotos` when the resend carries the text only.
   */
  retryPrompt(
    sessionId: string,
    clientId: string,
    withoutPhotos = false,
  ): void {
    const transcript = this.#transcripts.get(sessionId);
    if (!transcript || !retryLocalEcho(transcript, clientId, withoutPhotos))
      return;
    this.#promptSeq += 1;
    this.#track(sessionId, clientId);
    this.#keepPrompt(sessionId, clientId);
    this.#emit();
  }

  /**
   * A host still holds the prompts `clientIds`: those that show as not
   * delivered (their host-agent restarted and had lost its record of them,
   * say) wait again, as sent, in whatever session shows them: omp may have
   * moved theirs to a new id. False when none did.
   */
  #requeue(clientIds: readonly string[]): boolean {
    if (clientIds.length === 0) return false;
    let changed = false;
    for (const [sessionId, transcript] of this.#transcripts)
      for (const clientId of clientIds) {
        if (!retryLocalEcho(transcript, clientId)) continue;
        this.#promptSeq += 1;
        this.#track(sessionId, clientId);
        changed = true;
      }
    return changed;
  }

  /**
   * The prompt or subagent message sent as `clientId` is not known to have
   * reached its host: `PhoneClient` held it for a live link, or waited for
   * the host's ack, and dropped it (the link did not come back in time, or
   * the client stopped). Its echo stops waiting and shows as not delivered;
   * a subagent's chat says why ({@link AGENT_CHAT_DROPPED}).
   */
  failPrompt(clientId: string): void {
    const sent = this.#sent.get(clientId);
    if (sent !== undefined) {
      this.#sent.delete(clientId);
      const transcript = this.#transcripts.get(sent.sessionId);
      if (transcript && failLocalEcho(transcript, clientId)) this.#emit();
      return;
    }
    // A subagent message stays tracked: it may have arrived with only its
    // ack lost, and a fetch that shows it still takes the echo in.
    const chat = this.#agentEchoes.get(clientId);
    const transcript = chat && this.#transcripts.get(chat.sessionId);
    if (
      transcript &&
      failAgentEchoes(
        transcript,
        (echo) => echo.pending !== undefined && echo.clientId === clientId,
        AGENT_CHAT_DROPPED,
      )
    )
      this.#emit();
  }

  /**
   * The prompts and subagent messages `PhoneClient` holds now for a link to
   * their machine, by `clientId`: their echoes wait for the connection, not
   * for omp. Emits only when the set changed.
   */
  holdPrompts(clientIds: readonly string[]): void {
    const held = this.#heldPrompts;
    if (
      clientIds.length === held.size &&
      clientIds.every((clientId) => held.has(clientId))
    )
      return;
    this.#heldPrompts = new Set(clientIds);
    this.#emit();
  }

  /** The prompts and subagent messages held for the link (`holdPrompts`);
   *  the same set until it changes. */
  heldPrompts(): ReadonlySet<string> {
    return this.#heldPrompts;
  }

  /**
   * A prompt not yet confirmed that a reload would lose something of: its
   * text, when this device could not keep it (`setUnsentPrompts`), or the
   * photos it went with, which live only in this page. Any other shows again
   * after a reload, and the host's replay says what became of it.
   */
  hasUnkeptEcho(): boolean {
    for (const transcript of this.#transcripts.values())
      for (const entry of transcript.entries)
        if (
          entry.kind === "message" &&
          entry.pending !== undefined &&
          (entry.attached === "here" ||
            entry.clientId === undefined ||
            !this.#kept.has(entry.clientId))
        )
          return true;
    return false;
  }

  /**
   * This phone asks `machineId` for a replay with the `sync` named `id`. The
   * host handles this phone's frames in order, so the replay answering it
   * knows every prompt sent before it: see `#settlePrompts`.
   */
  noteSync(machineId: string, id: string): void {
    this.#syncs.set(machineId, { id, upTo: this.#promptSeq });
  }

  /**
   * The current machine → project → session tree (derived, sorted per §5). Each
   * machine shows the name given on this device, when there is one. Each
   * session's title is overlaid with the live title from its transcript, so the
   * list tracks the session's current title and updates instead of lagging on
   * "Untitled" (or a stale snapshot) once titles start landing.
   */
  tree(): MachineNode[] {
    return assembleTree(this.#displayedMachines(), (machineId, sessionId) =>
      this.#sessionPrefs.get(machineId)?.get(sessionId),
    );
  }

  /** Each machine's rows as the tree shows them: the name given on this device,
   *  whether it is offline or has to pair with this phone again, and every
   *  listed session with its live title. */
  #displayedMachines(): MachineSessions[] {
    const ended = this.recentlyEnded();
    return [...this.#machines.values()].map((machine) => ({
      ...machine,
      label: this.#labels.get(machine.machineId) ?? machine.label,
      ended: ended
        .filter((item) => item.machineId === machine.machineId)
        .map(({ machineId: _, ...node }) => node),
      catalog: this.#machineCatalog(machine.machineId),
      ...(this.#spawnTargets.has(machine.machineId)
        ? { spawnTargets: this.#spawnTargets.get(machine.machineId) }
        : {}),
      ...(this.#features.has(machine.machineId)
        ? { features: this.#features.get(machine.machineId) }
        : {}),
      ...(this.#projectRoots.has(machine.machineId)
        ? { projectRoots: this.#projectRoots.get(machine.machineId) }
        : {}),
      ...(this.#stale.has(machine.machineId) ? { stale: true as const } : {}),
      ...(this.#unpaired.has(machine.machineId)
        ? { unpaired: true as const }
        : this.#syncing.has(machine.machineId)
          ? { syncing: true as const }
          : {}),
      ...(this.#replays.has(machine.machineId)
        ? { replaying: true as const }
        : {}),
      ...(this.#offline.has(machine.machineId)
        ? {
            offline: true as const,
            ...(this.#connecting.has(machine.machineId)
              ? { connecting: true as const }
              : {}),
          }
        : {}),
      sessions: machine.sessions
        // A headless run (`omp -p`, rpc) its host cannot reach is not listed:
        // nothing on the host shows it and no room carries it, so its row
        // could only say "Unreachable". An interactive one keeps its row.
        .filter((s) => !(s.headless === true && s.reachable === false))
        .map((session) => {
          const live = this.#transcripts.get(session.id)?.footer?.title;
          return live ? { ...session, title: live } : session;
        }),
    }));
  }

  /**
   * `machineId`'s last-known model catalog, from this device's cache: stale
   * until the machine confirms its catalog this load (`#catalogsHeard`). With
   * none cached it is pending until then, and none once confirmed or while
   * the machine is out of reach (`#outOfReach`).
   */
  #machineCatalog(machineId: string): Loadable<MachineCatalog | undefined> {
    const cached = this.#machineCatalogs?.catalogFor(machineId);
    const heard = this.#catalogsHeard.has(machineId);
    if (cached !== undefined)
      return heard
        ? { state: "ready", value: cached }
        : { state: "ready", value: cached, stale: true };
    return heard || this.#outOfReach(machineId)
      ? { state: "ready", value: undefined }
      : PENDING;
  }

  /** `machineId` can send nothing now: the relay lists it offline, or it must
   *  pair with this phone again. Nothing is awaited from it. */
  #outOfReach(machineId: string): boolean {
    return this.#offline.has(machineId) || this.#unpaired.has(machineId);
  }

  /**
   * Take the project headings a machine's `projectIcons` names and their own
   * directories, replacing the last set. False when nothing changed.
   */
  #observeRoots(machineId: string, frame: ProjectIconsFrame): boolean {
    const roots = new Map<string, string>();
    const shared = new Set<string>();
    for (const project of frame.projects) {
      const { name } = project;
      if (shared.has(name)) continue;
      // Two spellings of one folder are no second directory.
      const root = projectPath(project.root);
      const had = roots.get(name);
      if (had === undefined) roots.set(name, root);
      else if (had !== root) {
        roots.delete(name);
        shared.add(name);
      }
    }
    const before = this.#projectRoots.get(machineId);
    if (
      before !== undefined &&
      before.size === roots.size &&
      [...roots].every(([name, root]) => before.get(name) === root)
    )
      return false;
    this.#projectRoots.set(machineId, roots);
    return true;
  }

  /** Write the list the tree now shows to the device cache. */
  #saveList(): void {
    this.#sessionCache?.save(this.#displayedMachines());
  }

  /**
   * Pending interactions for the session, in first-seen order (a shared, stable
   * empty array when none). The returned reference changes only when THIS
   * session's queue changes, so an unrelated mutation can't defeat a renderer's
   * memoization of the queue.
   */
  pendingInteractions(sessionId: string): readonly InteractionFrame[] {
    const queue = this.#pendingInteractions.get(sessionId);
    if (queue === undefined) return NO_PENDING;
    if (queue.snapshot === undefined) {
      queue.snapshot = [...queue.items.values()];
    }
    return queue.snapshot;
  }

  /**
   * Dismiss a specific interaction, dropping it from its session's queue and
   * emitting only when something changed. Shared by the reply-sent path
   * (`main.ts`, after a successful send) and an owning machine's
   * `interactionEnd` — both retire the same prompt, and the answers this
   * device kept for it. Drops the whole queue once empty so `needsAttention` /
   * `pendingInteractions` fall back to "none". No-op if the session or id is
   * unknown.
   */
  dismissInteraction(sessionId: string, id: string): void {
    this.#askDrafts?.remove({ sessionId, id });
    const queue = this.#pendingInteractions.get(sessionId);
    if (queue !== undefined && this.#dropInteraction(queue, sessionId, id))
      this.#emit();
  }

  /** Drop an interaction that cleared; false when unknown. */
  #dropInteraction(
    queue: PendingQueue,
    sessionId: string,
    id: string,
  ): boolean {
    if (!queue.items.delete(id)) return false;
    if (queue.items.size === 0) this.#pendingInteractions.delete(sessionId);
    else queue.snapshot = undefined;
    return true;
  }

  /**
   * A session's host says it waits on the user. A replay re-sending the wait
   * shown (the same host `at`) continues it; any other flag replaces it. The
   * session open on screen is not flagged, nor a wait the user already opened
   * here.
   */
  #flagWait(machineId: string, frame: AttentionFrame): void {
    const { sessionId, at } = frame;
    if (sessionId === this.#state.selectedSessionId) {
      if (at !== undefined && this.#seenWaits.get(sessionId)?.at !== at) {
        this.#seenWaits.set(sessionId, { machineId, at });
        // The page tells the machine the user saw it.
        this.#emit();
      }
      return;
    }
    const seen = this.#seenWaits.get(sessionId);
    if (seen?.machineId === machineId && seen.at === at) return;
    const earlier = this.#attention.get(sessionId);
    if (
      at !== undefined &&
      earlier?.machineId === machineId &&
      earlier.at === at
    )
      return;
    this.#attention.set(sessionId, { machineId, reason: frame.reason, at });
    this.#emit();
  }

  /**
   * End the session's wait when `frame` from its host settles it (see
   * `attentionSettledBy`), as its host-agent does: the row, the badge,
   * the push and a later replay agree. A wait a replay has not re-sent yet
   * settles nothing: the frame may be history from before the wait began.
   */
  #settleWait(
    machineId: string,
    frame: UplinkFrame,
    wasStreaming: boolean | undefined,
  ): void {
    if (!("sessionId" in frame)) return;
    const { sessionId } = frame;
    const wait = this.#attention.get(sessionId);
    if (wait?.machineId !== machineId) return;
    if (this.#replays.get(machineId)?.doubted.has(sessionId)) return;
    if (!attentionSettledBy(wait.reason, frame, wasStreaming)) return;
    this.#attention.delete(sessionId);
  }

  /**
   * A host-agent says its build in `replayStart`; every replay repeats it.
   * A start that names none (an older agent) clears what an earlier one said.
   * Settings > About draws from it, so a change redraws.
   */
  #noteBuild(machineId: string, frame: ReplayStartFrame): void {
    const before = this.#builds.get(machineId);
    if (frame.build === undefined && frame.version === undefined) {
      if (this.#builds.delete(machineId)) this.#emit();
      return;
    }
    if (before?.build === frame.build && before?.version === frame.version)
      return;
    this.#builds.set(machineId, {
      ...(frame.build === undefined ? {} : { build: frame.build }),
      ...(frame.version === undefined ? {} : { version: frame.version }),
    });
    this.#emit();
  }

  /**
   * `machineId` starts a replay: its host re-sends everything it still
   * retains, then says `replayEnd`. Each interaction and wait shown from it
   * is unconfirmed until the replay re-sends it. A replay the phone did not
   * ask for (another phone's `sync`, the host's reconnect) is checked alike.
   * The host queues each replay whole on its one uplink, so replays never
   * interleave; a start while one is open means that one was cut short (its
   * socket dropped before the end), and this one takes its place.
   */
  #beginReplay(machineId: string): void {
    const unconfirmed = new Map<string, Set<string>>();
    for (const [sessionId, queue] of this.#pendingInteractions)
      if (queue.machineId === machineId)
        unconfirmed.set(sessionId, new Set(queue.items.keys()));
    const doubted = new Map<string, AttentionWait>();
    for (const [sessionId, wait] of this.#attention)
      if (wait.machineId === machineId) doubted.set(sessionId, wait);
    this.#replays.set(machineId, { unconfirmed, doubted, read: new Map() });
  }

  /** Whether a window of `sessionId` is still to come outside a replay: its
   *  agent sends one of every session it lists (feature `windows`). */
  #awaitsWindow(machineId: string, sessionId: string): boolean {
    return (
      this.#features.get(machineId)?.has("windows") === true &&
      this.machineIdForSession(sessionId) === machineId
    );
  }

  /** `sessionId`'s history came outside a replay: its transcript is known, and
   *  the prompts held for it settle if the window `settles`. */
  #noteRead(
    sessionId: string,
    transcript: TranscriptState,
    settles: boolean,
  ): void {
    this.#known.add(sessionId);
    landRestored(transcript);
    if (!settles) return;
    for (const [clientId, sent] of this.#sent) {
      if (sent.sessionId !== sessionId || !sent.held) continue;
      this.#sent.delete(clientId);
      failLocalEcho(transcript, clientId);
    }
  }

  /** The agents `which` names are out of reach: the replay answering the next
   *  `sync` settles the prompts held for a window of theirs. */
  #releasePrompts(which: (machineId: string | undefined) => boolean): void {
    for (const sent of this.#sent.values())
      if (which(sent.machineId)) sent.held = undefined;
  }

  /**
   * `machineId`'s replay is complete: what it showed from before that the
   * replay did not re-send settled while this phone could not hear (an ask
   * answered at the desk, a turn taken), so it goes. Every session it lists
   * now is known (`transcriptKnown`), but for one whose window is still to
   * come (`#awaitsWindow`), and so is each it lists later while this link
   * holds. A listed session it sent no catalog for has none, and
   * the machine's own catalog is confirmed (`#catalogsHeard`). An agent that
   * names no `features` may predate `usage` frames: its replay end answers
   * usage too. An end with no replay open changes nothing.
   */
  #endReplay(machineId: string): void {
    const check = this.#replays.get(machineId);
    if (check === undefined) return;
    this.#replays.delete(machineId);
    this.#replayed.add(machineId);
    this.#catalogsHeard.add(machineId);
    if (!this.#features.has(machineId)) this.#usageHeard.add(machineId);
    for (const session of this.#machines.get(machineId)?.sessions ?? []) {
      if (
        check.read.has(session.id) ||
        !this.#awaitsWindow(machineId, session.id)
      ) {
        this.#known.add(session.id);
        const transcript = this.#transcripts.get(session.id);
        if (transcript) landRestored(transcript);
      }
      const entry = this.#catalogs.get(session.id);
      if (entry !== undefined) entry.listed = true;
      else
        this.#catalogs.set(session.id, {
          machineId,
          catalog: NO_CATALOG,
          listed: true,
        });
    }
    // The machine's transcripts are all in: an open session that stayed
    // empty stops reading "Loading" (`MachineNode.replaying`) and invites a
    // message.
    let changed = true;
    for (const [sessionId, ids] of check.unconfirmed) {
      const queue = this.#pendingInteractions.get(sessionId);
      if (queue?.machineId !== machineId) continue;
      for (const id of ids)
        changed = this.#dropInteraction(queue, sessionId, id) || changed;
    }
    for (const [sessionId, wait] of check.doubted) {
      if (this.#attention.get(sessionId) !== wait) continue;
      this.#attention.delete(sessionId);
      changed = true;
    }
    this.#askDrafts?.settle(
      machineId,
      ({ sessionId, id }) =>
        this.#pendingInteractions.get(sessionId)?.items.has(id) === true,
    );
    if (changed) this.#emit();
  }

  /**
   * `machineId` listed `sessions`: each is known from its start when every
   * frame the machine sends has reached this phone since its last replay
   * ended (and no replay is open, whose end decides), or when it is the
   * pending spawn's, started fresh. A session this device resumes is not:
   * its history follows its listing.
   */
  #noteListed(machineId: string, sessions: readonly SessionMeta[]): void {
    const live = this.#replayed.has(machineId) && !this.#replays.has(machineId);
    const spawn = this.#pendingSpawn;
    for (const session of sessions) {
      if (this.#known.has(session.id)) continue;
      const spawned = spawn !== undefined && session.spawnId === spawn.spawnId;
      const resumed =
        spawn?.resume !== undefined &&
        (spawned ||
          (machineId === spawn.machineId &&
            (session.id === spawn.resume ||
              session.movedFrom === spawn.resume)));
      if (!resumed && (live || spawned)) this.#known.add(session.id);
    }
  }

  /**
   * The replay answering this phone's last `sync` to `machineId` is complete:
   * a prompt sent there before that sync which the replay neither confirmed
   * (its user message) nor lists as still queued never reached the host —
   * lost with a dropped link — so its echo stops waiting and shows as not
   * delivered. A replay answering another phone's sync, or none, settles
   * nothing: a prompt of ours may still be on its way. What any replay lists
   * as still queued waits again, whatever this phone made of it before. One
   * of a session no window of the replay `settles` says nothing by its missing
   * echo while one is still to come (`#awaitsWindow`): it is held for that one,
   * in any replay or on its own (`#noteRead`). `read` is the replay's own.
   */
  #settlePrompts(
    machineId: string,
    frame: ReplayEndFrame,
    read: ReplayCheck["read"] | undefined,
  ): void {
    const queued = new Set(frame.queued);
    let changed = this.#requeue(frame.queued ?? []);
    const sync = this.#syncs.get(machineId);
    const answered = frame.syncId !== undefined && sync?.id === frame.syncId;
    if (answered) this.#syncs.delete(machineId);
    for (const [clientId, sent] of this.#sent) {
      if (sent.machineId !== machineId) continue;
      if (queued.has(clientId)) {
        sent.held = undefined;
        continue;
      }
      if (!sent.held && !(answered && sent.seq <= sync.upTo)) continue;
      if (
        !read?.get(sent.sessionId) &&
        this.#awaitsWindow(machineId, sent.sessionId)
      ) {
        sent.held = true;
        continue;
      }
      this.#sent.delete(clientId);
      const transcript = this.#transcripts.get(sent.sessionId);
      if (transcript && failLocalEcho(transcript, clientId)) changed = true;
    }
    if (changed) this.#emit();
  }

  /**
   * The model/role/effort catalog for a session: the one its machine sent
   * (stale while kept across a lost link), none once a replay from its
   * machine ended without one or its machine said it has none, and none for
   * a session that ended or no machine lists. Pending while a listed
   * session's catalog can still come: nothing comes from a machine out of
   * reach (`#outOfReach`), for a session its machine cannot reach, or for one
   * without omp-remote's bridge (`controls` absent), the only sender of a
   * catalog. A none of a known machine names the session's model by that
   * machine's cached models (`#named`), and is pending while the session's
   * footer, which says its model and effort, can still come
   * (`#awaitsFooter`).
   */
  catalogFor(sessionId: string): Loadable<SessionCatalog> {
    const entry = this.#catalogs.get(sessionId);
    if (entry !== undefined)
      return this.#listedNone(sessionId, entry.machineId, entry.catalog);
    const gone = this.#ended.get(sessionId);
    if (gone !== undefined) return this.#named(gone.machineId, NO_CATALOG);
    for (const machine of this.#machines.values()) {
      const session = machine.sessions.find((s) => s.id === sessionId);
      if (session === undefined) continue;
      return this.#outOfReach(machine.machineId) ||
        session.reachable === false ||
        session.controls === undefined
        ? this.#listedNone(sessionId, machine.machineId, NO_CATALOG)
        : PENDING;
    }
    return NO_CATALOG;
  }

  /** `catalog` as `catalogFor` hands it to `sessionId` of `machineId`: a none
   *  waiting for the session's footer is pending; else as `#named` gives it. */
  #listedNone(
    sessionId: string,
    machineId: string,
    catalog: Loadable<SessionCatalog>,
  ): Loadable<SessionCatalog> {
    if (catalog.state !== "ready" || catalog.value !== NONE) return catalog;
    return this.#awaitsFooter(sessionId, machineId, catalog)
      ? PENDING
      : this.#named(machineId, catalog);
  }

  /**
   * A listed session with no catalog of its own still waits for its footer:
   * only the footer says its effort (and names its model when its host could
   * not), so a chip shown before it would grow or change when it lands. It
   * comes with the session's first `state` (a Collab room's welcome, a
   * bridge's connect), unless the session's machine is out of reach or the
   * session is unreachable. A none kept across a lost link or while the
   * session was unreachable (stale) waits for nothing: the chip keeps what it
   * showed until the footer comes.
   */
  #awaitsFooter(
    sessionId: string,
    machineId: string,
    none: Loadable<SessionCatalog>,
  ): boolean {
    if (none.state === "ready" && none.stale === true) return false;
    if (this.#outOfReach(machineId)) return false;
    if (this.#transcripts.get(sessionId)?.footer !== undefined) return false;
    const session = this.#machines
      .get(machineId)
      ?.sessions.find((s) => s.id === sessionId);
    return session !== undefined && session.reachable !== false;
  }

  /**
   * `catalog` as a session of `machineId` gets it: a none (stale or not)
   * carries the models of the machine's catalog this device cached
   * (`SessionCatalog.machineModels`), shared per cached catalog so a view
   * that compares draws sees no change. Anything else as it is.
   */
  #named(
    machineId: string,
    catalog: Loadable<SessionCatalog>,
  ): Loadable<SessionCatalog> {
    if (catalog.state !== "ready" || catalog.value !== NONE) return catalog;
    const cached = this.#machineCatalogs?.catalogFor(machineId);
    if (cached === undefined || cached.models.length === 0) return catalog;
    let named = this.#namedNone.get(cached);
    if (named === undefined) {
      const value: SessionCatalog = {
        models: [],
        roles: [],
        machineModels: cached.models,
      };
      named = {
        fresh: { state: "ready", value },
        stale: { state: "ready", value, stale: true },
      };
      this.#namedNone.set(cached, named);
    }
    return catalog.stale === true ? named.stale : named.fresh;
  }

  /** Route inbound resource-transfer frames (upload progress/ready/error) to the
   *  attachment uploader. They are transient signals, never stored as state. */
  setResourceSink(sink: (frame: UplinkFrame) => void): void {
    this.#resourceSink = sink;
  }

  /**
   * Find the machineId owning the given session (for routing control frames).
   * Returns undefined if the session is not in any machine's current list.
   */
  machineIdForSession(sessionId: string): string | undefined {
    for (const m of this.#machines.values())
      if (m.sessions.some((s) => s.id === sessionId)) return m.machineId;
    return undefined;
  }

  /**
   * Retire the attention flags and pending queues whose owning machine (and, for
   * a snapshot, session) satisfies `drop`. Shared by machine disconnect, a
   * machine's authoritative snapshot and forgetting a machine; the caller
   * emits once afterwards.
   */
  #retire(drop: (owner: string, sessionId: string) => boolean): void {
    for (const [sessionId, wait] of this.#attention)
      if (drop(wait.machineId, sessionId)) this.#attention.delete(sessionId);
    for (const [sessionId, queue] of this.#pendingInteractions)
      if (drop(queue.machineId, sessionId))
        this.#pendingInteractions.delete(sessionId);
  }

  /** Drop the session catalogs whose machine (and session) satisfies `drop`. */
  #dropCatalogs(drop: (owner: string, sessionId: string) => boolean): void {
    for (const [sessionId, entry] of this.#catalogs)
      if (drop(entry.machineId, sessionId)) this.#catalogs.delete(sessionId);
  }

  /** Keep the catalogs of the machines `which` names on screen, stale until
   *  each machine sends its own again; one still waiting for its session's
   *  listing goes (a replay brings it back if the session is listed by then). */
  #reloadCatalogs(which: (machineId: string) => boolean): void {
    for (const [sessionId, entry] of this.#catalogs) {
      const kept = entry.catalog;
      if (!which(entry.machineId) || (kept.state === "ready" && kept.stale))
        continue;
      if (!entry.listed) {
        this.#catalogs.delete(sessionId);
        continue;
      }
      this.#catalogs.set(sessionId, {
        machineId: entry.machineId,
        catalog: reloading(kept),
        listed: true,
      });
    }
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
