import type { AccountFact } from "@mystravil/omp-usage";
import { z } from "zod";

export const SessionMeta = z.object({
  id: z.string(),
  cwd: z.string(),
  project: z.string(),
  // the id of the model within its provider (`ctx.models.current().id`): two providers can serve the same one. Phones from before `modelId` show it.
  model: z.string(),
  // the model's catalog id (`provider/id`, as `ModelCatalogFrame` names models), from a bridge or host-agent that knows its provider. Absent from older hosts and bridges.
  modelId: z.string().optional(),
  // the model's display name, when the bridge or host-agent knows it: the host-agent keeps the name of every model a catalog or footer of its machine named, across its restarts. Absent from older hosts, and while the host-agent has not heard the name.
  modelName: z.string().optional(),
  title: z.string(),
  pid: z.number(),
  // set only when cwd is in a linked git worktree: the main checkout's folder name, so the phone lists every worktree of a repo under one header. Old hosts omit it (the phone reads a `.worktrees/<name>` path instead).
  repo: z.string().optional(),
  // set with `repo`: the worktree's own folder name.
  worktree: z.string().optional(),
  startedAt: z.number(),
  // set only for phone-spawned sessions; the bridge copies OMP_REMOTE_SPAWN_ID so the PWA can open exactly the spawn it requested.
  spawnId: z.string().optional(),
  // set only when omp moved this live session to a new id: off a file another live omp process holds (omp 18.4.9+), or by a desk rewind, entry fork or `/btw` promotion (`session_branch`, omp 19.2+). The id it ran under until then, so the PWA follows the session to its new id.
  movedFrom: z.string().optional(),
  // present only when the host-agent knows the session is running (prompt-control IPC is up) but has no transcript source (no Collab registration and no IPC feed).
  reachable: z.literal(false).optional(),
  // set only while the host-agent has lost its link to the session's Collab room and dials it again: the session runs on, and its rows follow once it is back. `reachable` wins when both are set. Absent from older hosts.
  relinking: z.literal(true).optional(),
  // set only by bridges that know the omp session runs without a UI (`omp -p`, rpc): nothing on the host shows it, so the phone lists it only while reachable.
  headless: z.literal(true).optional(),
  // set only by the host-agent, for a session whose bridge is connected: the bridge's `HelloFrame.capabilities`, so the phone offers only the controls this session's bridge handles (`setMode`, `renameSession`, `cancelJob`, `files`, `commands`). Absent from older hosts.
  controls: z.array(z.string()).optional(),
});
export type SessionMeta = z.infer<typeof SessionMeta>;

const phase = z.enum(["start", "update", "end"]);
/** The longest goal objective a phone may send. */
export const GOAL_OBJECTIVE_MAX = 4000;

export const HelloFrame = z.object({
  t: z.literal("hello"),
  /** Bridges that predate the IPC handshake authenticate with the token here;
   *  a bridge that completed the handshake omits it (it never crosses the wire). */
  token: z.string().optional(),
  session: SessionMeta,
  /** Omitted for a full session bridge; `prompt-control` carries prompts only. */
  role: z.literal("prompt-control").optional(),
  /** Downlink frame types this bridge handles beyond the original set. The
   *  agent never sends a bridge a frame type it does not list here, because
   *  the IPC decoder of a bridge from before 2026-12-23 drops the socket on
   *  an unknown `t` (a later one skips the frame and logs it). */
  capabilities: z.array(z.string()).optional(),
});
/** Host-agent acknowledgement for an authenticated prompt-control IPC bridge. */
export const PromptControlReadyFrame = z.object({
  t: z.literal("promptControlReady"),
  sessionId: z.string(),
  /** Unasked bridge → agent frame types this agent takes beyond the original
   *  set (`branchLeaf`, `deskWait`, `promptCache`). A bridge never sends one
   *  that is not listed: an agent from before 2026-12-23 drops the connection
   *  on an unknown `t`. */
  accepts: z.array(z.string()).optional(),
});
/** What an idle session's next message finds in the provider's prompt cache. */
export const PromptCache = z.object({
  /** `warm`: it reads the conversation from the cache. `cold`: it sends it
   *  again, at full price. */
  state: z.enum(["warm", "cold"]),
  /** Why it is cold, by omp's name: `expired`, `model`, `compaction` and so on. */
  reason: z.string().optional(),
  /** Host epoch ms when it expires, or expired. Absent for a cache that never
   *  does, and for one cold for another reason. */
  expiresAt: z.number().optional(),
  /** How long it lives after its last use; absent when it never expires. */
  ttlMs: z.number().optional(),
  /** Tokens of the next request. */
  tokens: z.number(),
});
export type PromptCache = z.infer<typeof PromptCache>;
export const StateFrame = z.object({
  t: z.literal("state"),
  sessionId: z.string(),
  /** The id of the model within its provider (IPC feed), or its display name
   *  (Collab). */
  model: z.string(),
  /** The model's catalog id (`provider/id`) and display name, when the host
   *  knows them. Absent from older hosts and bridges. */
  modelId: z.string().optional(),
  modelName: z.string().optional(),
  thinkingLevel: z.string().optional(),
  contextPct: z.number().optional(),
  /** Context tokens used and the model's context window, when the host reports
   *  them; lets the phone show "A / B tokens" beside the percentage. Optional so
   *  a path that only knows the percentage still validates. */
  contextTokens: z.number().optional(),
  contextWindow: z.number().optional(),
  streaming: z.boolean(),
  title: z.string(),
  /** Whether fast mode (the priority service tier) is on for the current
   *  model's provider family; absent when the model has none. A Collab room
   *  does not say: the host-agent fills it in from the session's bridge
   *  (`ModelCatalogFrame.currentFast`). */
  fastMode: z.boolean().optional(),
  /** omp works on the session itself: it compacts the context, or waits to
   *  send a failed model request again. Either can hold a prompt while nothing
   *  streams. Absent otherwise, and from older hosts. */
  busy: z.enum(["compacting", "retrying"]).optional(),
  /** With `busy: "retrying"`: what the request failed on in a few words
   *  (`turnErrorTitle`), and host epoch ms when omp sends it again. Absent
   *  when the host does not know (a room joined mid-wait), and from older
   *  hosts. */
  busyReason: z.string().optional(),
  busyUntil: z.number().optional(),
  /** omp waits for the user in a dialog only the desk shows (an extension's
   *  confirm or input, a sign-in): what it is, in a few words. No answer from
   *  the phone reaches it. Absent otherwise, and from older hosts. */
  deskWait: z.string().optional(),
  /** The prompt cache of an idle session. Absent while it works, when omp
   *  knows of none, and from older hosts. */
  promptCache: PromptCache.optional(),
});
export type SessionBusy = NonNullable<z.infer<typeof StateFrame>["busy"]>;
/**
 * Bridge → agent, on the IPC link only: the row is part of the history a feed
 * bridge sends on each (re)connect, in order; `last` marks its final row. The
 * agent takes the rows as one piece and never relays the field. Absent from a
 * live row, and from older bridges.
 */
const Backfill = z.enum(["more", "last"]).optional();
export const MsgFrame = z.object({
  t: z.literal("msg"),
  sessionId: z.string(),
  phase,
  msgId: z.string(),
  role: z.string(),
  text: z.string(),
  /** Host epoch ms when the message was written (Collab entry time) or first
   *  seen by the host-agent (IPC feed). Absent from older hosts. */
  at: z.number().optional(),
  /** The omp custom-message type: on a `system` message what the notice is
   *  (e.g. `async-result`), so the phone can label it, or `turn-error`
   *  (`TURN_ERROR_KIND`), a model turn that failed, or one of omp's own
   *  messages to the user (`OMP_ERROR_KIND`, `OMP_WARNING_KIND`,
   *  `REPLY_CUT_KIND`); on a `user` message
   *  `btw-inject` (`BTW_INJECT_KIND`), a request a `/btw` side answer passed
   *  to the session. Absent for ordinary messages. */
  kind: z.string().optional(),
  /** On a user message: the `clientId` of the phone prompt it is, set by the
   *  host-agent that delivered that prompt, so the phone settles its own copy
   *  of it by id. Absent for other messages and from older hosts. */
  clientId: z.string().optional(),
  /** On an `async-result` notice: how the background jobs it reports ended,
   *  when any did not complete (`jobsOutcome`). omp's own headline calls each
   *  of them completed. Absent otherwise, and from older hosts. */
  outcome: z.enum(["failed", "cancelled"]).optional(),
  backfill: Backfill,
});
/** One line of an edit diff. `kind`: `add` (added), `del` (removed), `ctx`
 *  (unchanged, around a change) or `gap` (unchanged lines left out between
 *  two changes); an unknown kind from a newer host reads as `ctx`. `line` is
 *  the line's number in the file: the old file's for `del`, the new file's
 *  otherwise; absent on a `gap`. */
export const ToolDiffLine = z.object({
  kind: z.enum(["add", "del", "ctx", "gap"]).catch("ctx"),
  line: z.number().optional(),
  text: z.string(),
});
/** One file an edit changed and its diff, bounded (`TOOL_DIFF_MAX_LINES`).
 *  `clipped`: lines of this file's diff were left out at its end. */
export const ToolDiffFile = z.object({
  path: z.string(),
  lines: z.array(ToolDiffLine),
  clipped: z.literal(true).optional(),
  /** The edit of this file was not applied: why. Its `lines` are empty. */
  failed: z.string().optional(),
});
export const ToolFrame = z.object({
  t: z.literal("tool"),
  sessionId: z.string(),
  phase,
  callId: z.string(),
  name: z.string(),
  status: z.string(),
  /** The card body (`toolPreview`): the call's key argument, then, once it
   *  has output, the head of it; bounded by `TOOL_PREVIEW_MAX`. */
  preview: z.string(),
  /** A stable one-line summary of the call (intent or key argument) for the
   *  card header; distinct from the evolving `preview`. */
  title: z.string().optional(),
  /** On an `end`: the preview shows only the head of the output, and the
   *  host-agent keeps the whole of it for a `toolOutputFetch`. Absent when the
   *  preview is the whole output, and from older hosts. */
  truncated: z.literal(true).optional(),
  /** On an `end` of an edit: the files it changed and their diffs (`toolDiff`).
   *  The `preview` still holds the result text, for a phone that predates
   *  this field. Absent for other tools and from older hosts. */
  diff: z.array(ToolDiffFile).optional(),
  /** Host epoch ms of the call: the time of the message that made it
   *  (Collab history) or when the host-agent first saw it (live, IPC feed).
   *  A `transcriptCleared` drops the cards from before it. Absent from older
   *  hosts. */
  at: z.number().optional(),
  backfill: Backfill,
});
/** One background async job (task subagent, bash, eval) as surfaced to the phone. */
export const JobRow = z.object({
  id: z.string(),
  type: z.string(),
  label: z.string(),
  status: z.string(),
  startMs: z.number(),
});
/** The most `JobsFrame.ended` lists. */
export const JOBS_ENDED_MAX = 20;
/** How one background job ended: omp's own status (`completed`, `failed`,
 *  `cancelled`). */
export const JobEnd = z.object({ id: z.string(), status: z.string() });
/** Agent → client: the session's live async-job snapshot. */
export const JobsFrame = z.object({
  t: z.literal("jobs"),
  sessionId: z.string(),
  running: z.array(JobRow),
  /** Count of recently-finished jobs (detail elided; keeps the frame small). */
  recent: z.number(),
  /** How the recently finished jobs ended, newest last, at most
   *  {@link JOBS_ENDED_MAX}. Absent from older bridges. */
  ended: z.array(JobEnd).optional(),
});
/** One selectable model in a session's catalog (the set `--model` selection sees). */
export const CatalogModel = z.object({
  /** Selection spec the bridge resolves back to a model (`provider/id` or bare id). */
  id: z.string(),
  /** Human-readable display name. */
  name: z.string(),
  /** Provider id the model belongs to (groups the picker). */
  provider: z.string(),
  /** Thinking levels this model supports, low→high (drives the effort picker). */
  efforts: z.array(z.string()).default([]),
  /** True when the model accepts image input. */
  acceptsImages: z.boolean().optional(),
});
/** One configured role alias that currently resolves to a model. */
export const CatalogRole = z.object({
  /** Role name (e.g. `task`, `reviewer`); the bridge resolves `@<role>`. */
  role: z.string(),
  /** The model id the role resolves to now. */
  modelId: z.string(),
  /** Display name of the resolved model, if known. */
  modelName: z.string().optional(),
  /** Provider of the resolved model, if known. */
  provider: z.string().optional(),
  /** Thinking level baked into the role's spec (e.g. `xhigh`), applied on select. */
  effort: z.string().optional(),
});
/**
 * Agent → client: the session's selectable models grouped for the picker —
 * configured roles (only those that resolve to a model) plus every authenticated
 * model, by provider — with the current selection tagged so the drawer highlights
 * it without string-matching the footer. Sent on connect and whenever the set or
 * the current model/effort changes. One with no models, roles, current model or
 * effort says the session has none: a bridge whose omp could not list its
 * models sends it on connect, and the host-agent sends it for a bridge that
 * sent no catalog soon after its hello (one from before catalogs).
 */
export const ModelCatalogFrame = z.object({
  t: z.literal("modelCatalog"),
  sessionId: z.string(),
  models: z.array(CatalogModel),
  roles: z.array(CatalogRole),
  /** The current model's catalog id (`provider/id`), if one is set. */
  currentId: z.string().optional(),
  /** The current thinking level (effort), if any. */
  currentEffort: z.string().optional(),
  /** Whether fast mode is on for the current model; absent when the model has
   *  none, and from older bridges. The host-agent reads it for a Collab
   *  session's `StateFrame.fastMode`, which is what the phone shows. */
  currentFast: z.boolean().optional(),
  /** True when this catalog reflects the user's curated config (`enabledModels`
   *  / `modelRoles`). A bare fallback catalog (an early/probe extension load with
   *  no config visible) is `false`; the client refuses to downgrade a configured
   *  catalog to a fallback one so a probe load never clobbers the real set. */
  configured: z.boolean().optional(),
});
export const ByeFrame = z.object({
  t: z.literal("bye"),
  sessionId: z.string(),
  /** omp's process died without a goodbye while its run was open: a crash or
   *  a kill, not an exit. Absent otherwise, and from older hosts. */
  unexpected: z.literal(true).optional(),
});

/** The longest `PromptFrame.command.args` a bridge without the `longCommands`
 *  capability takes. */
export const SHORT_COMMAND_ARGS_MAX = 8000;
export const PromptFrame = z.object({
  t: z.literal("prompt"),
  sessionId: z.string(),
  text: z.string(),
  mode: z.enum(["steer", "followUp", "aside"]),
  /** Resolved host resource ids (from a completed transfer) to attach to this
   *  message. The bridge resolves each to model image content before
   *  `sendUserMessage`; an unresolved id fails the send rather than dropping it. */
  attachments: z.array(z.string()).optional(),
  /** The phone's id for this send. The host-agent names it on the user
   *  message omp makes of the prompt (`MsgFrame.clientId`), on a
   *  `controlError` refusing it, and in the `replayEnd.queued` of each replay
   *  while omp has yet to take it in. A resend reuses it: a host-agent that
   *  already handed that id to omp holds the repeat back (and names the
   *  user message again if omp took it in). Absent from older phones. */
  clientId: z.string().optional(),
  /** Run a session command (`CommandsFrame`) instead of sending `text` as
   *  typed: the bridge expands the skill or prompt command `name` with `args`
   *  and sends the result. `text` still holds what the user typed
   *  (`/name args`). Sent only for a name the session's `commands` listed.
   *  `args` is as long as `text` may be: a bridge that does not list
   *  `longCommands` in its hello drops the link on more than
   *  {@link SHORT_COMMAND_ARGS_MAX}, so the host-agent refuses those. */
  command: z
    .object({ name: z.string().min(1).max(200), args: z.string() })
    .optional(),
});
/**
 * The phone's id for a control send other than a prompt (see
 * {@link ControlAckFrame}). A host-agent that says `controlAcks` acks it and
 * acts on a repeat of the same id once only. Absent from older phones; older
 * hosts and bridges drop the field unread.
 */
const ControlClientId = z.string().optional();
export const InterruptFrame = z.object({
  t: z.literal("interrupt"),
  sessionId: z.string(),
  clientId: ControlClientId,
});
/**
 * Phone → agent: toggle the priority service tier ("fast mode") for a session.
 * The bridge maps it to `pi.setServiceTier(family, tier)` for the current
 * model's provider family. A Collab session's bridge from before 2026-12-23
 * ignores it: the agent sends it to one only when its hello lists
 * `serviceTier`. State-changing, so it is a {@link ControlFrame}.
 */
export const ServiceTierFrame = z.object({
  t: z.literal("serviceTier"),
  sessionId: z.string(),
  enabled: z.boolean(),
  clientId: ControlClientId,
});
/**
 * Phone → agent: switch the session's model. `model` is a selection spec —
 * `provider/id`, a bare id, or a role alias like `@task` — resolved host-side via
 * `ctx.models.resolve`; an unresolvable/unauthenticated spec is a no-op surfaced
 * only by the next `state`. State-changing, so a {@link ControlFrame}.
 */
export const SetModelFrame = z.object({
  t: z.literal("setModel"),
  sessionId: z.string(),
  model: z.string(),
  clientId: ControlClientId,
});
/**
 * Phone → agent: set the session's thinking level (effort). `level` is an omp
 * `ThinkingLevel` string (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`);
 * an unsupported value for the current model is ignored host-side.
 */
export const SetThinkingLevelFrame = z.object({
  t: z.literal("setThinkingLevel"),
  sessionId: z.string(),
  level: z.string(),
  clientId: ControlClientId,
});
/**
 * Phone → agent: compact the session context (optionally with instructions).
 * The host runs `ctx.compact` and the result surfaces in the transcript.
 */
export const CompactFrame = z.object({
  t: z.literal("compact"),
  sessionId: z.string(),
  instructions: z.string().optional(),
  clientId: ControlClientId,
});
/**
 * Phone → agent: end the session. The bridge calls omp's `ctx.shutdown()`;
 * a bridge without the `closeSession` capability gets a `controlError` instead.
 */
export const CloseSessionFrame = z.object({
  t: z.literal("closeSession"),
  sessionId: z.string(),
  clientId: ControlClientId,
});
/**
 * Approval mode a phone-spawned session launches with, passed as
 * omp's `--approval-mode`: `always-ask` asks before a tool that writes or runs
 * code, `write` before one that runs code, `yolo` never. An adopted TUI
 * session keeps its own mode; only spawned sessions carry one chosen here.
 * omp asks at the terminal, and the phone gets the same prompt: a Collab room
 * mirrors omp's dialog to it, and in an IPC-feed session the bridge relays it
 * (omp 19.4.3+). The first answer wins.
 */
export const ApprovalMode = z.enum(["always-ask", "write", "yolo"]);
/** The levels omp's `--thinking` CLI flag accepts (omp 18.2.11). */
export const SpawnThinkingLevel = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
]);
export type SpawnThinkingLevel = z.infer<typeof SpawnThinkingLevel>;
/**
 * An omp session id as the host's session store names it (a UUID, lowercase
 * hex). A closed charset because a resume id reaches a command line.
 */
export const StoredSessionId = z.string().regex(/^[0-9a-f][0-9a-f-]{7,63}$/);
/**
 * Where a phone spawn opens omp: `terminal` is the OS terminal (Windows
 * Terminal, conhost, Terminal.app, `x-terminal-emulator`); `vscode` hands the
 * launch to the omp-manager VS Code extension through a launch request (the
 * project's window, or a new window on the project).
 */
export const SpawnTarget = z.enum(["terminal", "vscode"]);
export type SpawnTarget = z.infer<typeof SpawnTarget>;
/**
 * Phone → agent: launch a new `omp` session on the machine. `machineId` names
 * the target (the sealed channel is already per-machine; included per contract).
 * `cwd` is the project directory; `model` is optional; `approvalMode` is
 * mandatory so a spawned session always has an explicit, surfaced approval mode.
 * `spawnId` is a phone-generated nonce the host exports to the child as
 * `OMP_REMOTE_SPAWN_ID` and the bridge echoes back in `SessionMeta.spawnId`, so
 * the PWA can correlate the launch with exactly the session it started.
 * `resume` reopens a stored session of this `cwd` (`omp --resume <id>`, or
 * `--restore <id>` on omp 18.10.3+, which goes on with a turn a crashed omp
 * left unfinished); omp restores that session's own model, so the host
 * ignores `model` then. A resume of a session another live omp holds (`omp
 * session lease`) is not launched: the host answers a {@link SpawnErrorFrame}
 * instead of letting omp fork the session. `fork` skips that check: the user
 * chose to open a fork of the held session.
 */
export const SpawnFrame = z.object({
  t: z.literal("spawn"),
  machineId: z.string(),
  cwd: z.string(),
  model: z.string().optional(),
  /** Thinking level to start with; the host passes it as `omp --thinking`.
   *  A closed enum because the value reaches a command line. */
  thinkingLevel: SpawnThinkingLevel.optional(),
  approvalMode: ApprovalMode,
  spawnId: z.string(),
  resume: StoredSessionId.optional(),
  /** With `resume`: launch even if another omp holds the session, which omp
   *  answers by forking it to a new id. Absent from older phones. */
  fork: z.literal(true).optional(),
  /** Where to open omp; absent means the machine's default (`agent.spawnIn`).
   *  Sent only to a host whose `replayStart` lists `spawnTargets`. */
  openIn: SpawnTarget.optional(),
  /** Put the new session in plan mode, or start it on a goal, once its bridge
   *  connects. The host-agent holds it for the `spawnId` and sends the bridge
   *  a `setMode`. Sent only to a host whose `replayStart.features` lists
   *  `spawnStart`. */
  start: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("plan") }),
      z.object({
        mode: z.literal("goal"),
        objective: z.string().min(1).max(GOAL_OBJECTIVE_MAX),
      }),
    ])
    .optional(),
  clientId: ControlClientId,
});
/**
 * Agent → phone: a `spawn` (named by its `spawnId`) the host did not launch.
 * `resume-live`: another live omp holds the resumed session and the host
 * lists it (its omp runs the bridge), so the phone opens it. `resume-held`:
 * another omp holds it unlisted, and resuming would fork it to a new id; the
 * phone may send the spawn again with `fork`. `resume-not-found`: the
 * project's store has no such session. `bad-cwd`: the folder is missing or not
 * a usable absolute path. `no-terminal`: the host has no terminal to open omp
 * in. `spawn-failed`: any other launch failure. `detail` is the host's own
 * short reason. Only ever an answer to a `spawn`; absent from older hosts.
 */
export const SpawnErrorFrame = z.object({
  t: z.literal("spawnError"),
  spawnId: z.string(),
  code: z.enum([
    "resume-live",
    "resume-held",
    "resume-not-found",
    "spawn-failed",
    "no-terminal",
    "bad-cwd",
  ]),
  detail: z.string().max(300).optional(),
});
/**
 * Phone → agent: list the stored (not running) omp sessions of one project
 * directory, newest activity first. A read, like `sync`: not a
 * {@link ControlFrame}. The agent answers with a {@link HistoryFrame}.
 * `cwd` absent asks for every project the host can find (capped at 200); only
 * send that to an agent whose `sessions` snapshot says `historyAllProjects`,
 * since an older agent requires `cwd` and drops the frame unanswered.
 */
export const HistoryRequestFrame = z.object({
  t: z.literal("historyRequest"),
  cwd: z.string().optional(),
});
/** One stored session in a {@link HistoryFrame}. Times are epoch ms. */
export const HistoryEntry = z.object({
  sessionId: StoredSessionId,
  title: z.string().optional(),
  /** The session's project folder. Set on an all-projects answer; a
   *  one-project answer leaves it off (every entry is the frame's `cwd`). */
  cwd: z.string().optional(),
  startedAt: z.number(),
  lastActiveAt: z.number(),
});
/**
 * Agent → client: the stored sessions of `cwd` (echoed exactly as requested;
 * absent for an all-projects request), newest `lastActiveAt` first, at most 50
 * (200 across all projects), excluding sessions running now.
 */
export const HistoryFrame = z.object({
  t: z.literal("history"),
  cwd: z.string().optional(),
  entries: z.array(HistoryEntry),
});
/**
 * Phone → agent: request a fresh session-list snapshot. A phone attaching to an
 * already-connected, steady machine gets no snapshot until the next registry
 * change (the aggregator is content-blind and never tells the agent a client
 * attached); the agent answers a sealed `sync` with `snapshot()`. Not
 * session-routed — it carries no `sessionId`.
 */
export const SyncFrame = z.object({
  t: z.literal("sync"),
  /** The phone's name for this request, echoed on the `replayEnd` answering
   *  it. Absent from older phones. */
  id: z.string().optional(),
});

/**
 * Agent → client: a replay (the host-agent's backfill; see `sync`) begins.
 * Every replay comes bracketed: `replayStart`, the session list, each live
 * session's retained transcript, pending interactions, images and unsettled
 * attention, then `replayEnd`. The answer to a `sync` goes to
 * the asking device only.
 * At `replayEnd` a client retires what it shows from that machine and the
 * replay did not re-send: it settled while the client could not hear.
 */
export const ReplayStartFrame = z.object({
  t: z.literal("replayStart"),
  /** The host-agent's build: the short commit of the last change to the code
   *  it runs (`packages/agent/src/build.ts`), absent when that is not known
   *  (no git, no release record). Lets Settings > About flag an agent that
   *  is not the one the app goes with. Absent from older hosts, whose
   *  parsers ignore it. */
  build: z.string().optional(),
  /** The host-agent's package version. Absent from older hosts. */
  version: z.string().optional(),
  /** True when this agent answers each control frame that carries a
   *  `clientId` with a {@link ControlAckFrame}. Absent from older agents,
   *  which never ack: a phone keeps no control frame for them. */
  controlAcks: z.boolean().optional(),
  /** Where this host can open a phone spawn: its default (`agent.spawnIn`)
   *  and the targets it can use now (`vscode` once omp-manager has written
   *  its launch handler file). Absent from older agents: the phone then
   *  offers no choice and sends no `openIn`. */
  spawnTargets: z
    .object({ default: SpawnTarget, available: z.array(SpawnTarget) })
    .optional(),
  /** What this host-agent supports beyond the original protocol, so the phone
   *  offers only what works: `spawnStart` (`SpawnFrame.start`), `agents`
   *  (`agents` frames and `agentTranscriptFetch`), `todos` (`todos` frames),
   *  `agentChat` (`agentChat` frames), `windows` (each listed session gets a
   *  `transcriptWindow`, one that `settles` within about a minute), `embeds`
   *  (`embedFetch`), `embedNotes` (`embedSetFetch`, `EmbedFetchFrame.file` and
   *  `small`, and `EmbedDataFrame.original`). Absent from older agents. */
  features: z.array(z.string()).optional(),
});
/**
 * Agent → phone: the host-agent took the {@link ControlFrame} the phone sent
 * as `clientId`. It acted on it, handed it to the session, or answered it
 * with a `controlError`. A repeat of the id gets this answer again and
 * nothing else. Every phone attached to the machine hears it; only the one
 * that sent the id holds it. Sent only by an agent whose `replayStart` says
 * `controlAcks`.
 */
export const ControlAckFrame = z.object({
  t: z.literal("controlAck"),
  clientId: z.string(),
});
/**
 * Agent → client: the replay `replayStart` began is complete. `syncId` names
 * the `sync` it answers (none for a replay no phone asked for). `queued` lists
 * the phone prompts (`PromptFrame.clientId`) the listed sessions' omp has not
 * taken in yet: the host handles a phone's frames in order, so a prompt that
 * phone sent before that `sync` which is neither here nor named by a user
 * message in the replay never reached the host. Both absent from older hosts.
 */
export const ReplayEndFrame = z.object({
  t: z.literal("replayEnd"),
  syncId: z.string().optional(),
  queued: z.array(z.string()).optional(),
});

/** Agent → client: the current machine-local session list snapshot. */
export const SessionsFrame = z.object({
  t: z.literal("sessions"),
  sessions: z.array(SessionMeta),
  /** True when this agent answers a `historyRequest` without a `cwd` with
   *  every project's sessions. Absent from older agents. */
  historyAllProjects: z.boolean().optional(),
});

/** One plan limit of a provider account, from `omp usage`. Times are epoch ms. */
export const UsageLimit = z.object({
  /** omp's limit id, e.g. `anthropic:5h` or `anthropic:7d:fable`. */
  id: z.string(),
  /** omp's label, e.g. `Claude 5 Hour`. */
  label: z.string(),
  /** Share of the limit used; 1 is the cap. */
  usedFraction: z.number(),
  /** When the window resets; absent when omp gives no reset time. */
  resetsAt: z.number().optional(),
  /** The window's length, for the pace marker; absent when omp gives none. */
  windowMs: z.number().optional(),
  /** omp's status, e.g. `ok`, `warning`, `exhausted`. */
  status: z.string().optional(),
});
/** One provider account's limits, as omp last fetched them. */
export const UsageReport = z.object({
  /** omp's provider id, e.g. `anthropic`, `openai-codex`. */
  provider: z.string(),
  /** When omp fetched this report from the provider. */
  fetchedAt: z.number(),
  limits: z.array(UsageLimit),
});
/**
 * One provider account, as `parseUsage` of `@mystravil/omp-usage` reads it
 * from omp's redacted output; that package documents each field. No field
 * holds a full email. An unknown field is dropped, so a later agent may send
 * more.
 */
export const UsageAccount = z.object({
  /** `<provider>:<omp's mask of the account id>`. */
  id: z.string(),
  provider: z.string(),
  name: z.string().optional(),
  plan: z.string().optional(),
  hint: z.string().optional(),
  credentialId: z.number().optional(),
  size: z.number().positive().optional(),
  fetchedAt: z.number().optional(),
  servedAt: z.number().optional(),
  limits: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      used: z.number().min(0).max(1),
      exhausted: z.boolean().optional(),
      resetsAt: z.number().optional(),
      windowMs: z.number().positive().optional(),
    }),
  ),
  resets: z.array(
    z.object({
      clears: z.array(z.string()).optional(),
      expiresAt: z.number().optional(),
      count: z.number(),
    }),
  ),
}) satisfies z.ZodType<AccountFact>;
/**
 * Agent → client: the machine's provider plan usage, from `omp usage --json
 * --redact`, re-sent after each refresh and in every replay. When a refresh
 * fails, `reports` and `accounts` stay the last good reading and `error` says
 * why.
 */
export const UsageFrame = z.object({
  t: z.literal("usage"),
  /** When the host last ran `omp usage`, successful or not. */
  checkedAt: z.number(),
  /** The reading for apps from before `accounts`. */
  reports: z.array(UsageReport),
  /** The same reading as the shared usage rules take it. Absent from agents
   *  that only send `reports`. */
  accounts: z.array(UsageAccount).optional(),
  error: z.string().optional(),
});

/** The most bytes a project's icon file may hold. */
export const PROJECT_ICON_MAX_BYTES = 32 * 1024;
/**
 * A project's icon as its host read it from the project's root: `icon.svg`,
 * else `icon.png`, at most {@link PROJECT_ICON_MAX_BYTES} (the convention
 * Coral reads too). Whole base64, so a device puts it in a `data:` URL as it
 * is; devices draw it as authored, in its own colours.
 */
export const ProjectIcon = z.object({
  type: z.enum(["image/svg+xml", "image/png"]),
  data: z
    .base64()
    .min(1)
    .max(Math.ceil(PROJECT_ICON_MAX_BYTES / 3) * 4),
});
/** One project root the machine's session list names, and its icon. */
export const ProjectIconEntry = z.object({
  /** The main checkout of a linked worktree, else the session's cwd. */
  root: z.string().min(1),
  /** The heading the session list shows for it: `repo`, else `project`. */
  name: z.string(),
  /** Absent when the root holds no usable icon. */
  icon: ProjectIcon.optional(),
});
/**
 * Agent → devices: every project root the machine's session list names, each
 * with its icon or none. Re-sent in every replay and whenever that set of
 * roots changes, never with each session list. A device keeps the icon of a
 * project no longer listed; an entry without one clears it. A device also
 * starts New session in a heading's `root` from that heading's + (a name
 * with two roots has none it can pick).
 */
export const ProjectIconsFrame = z.object({
  t: z.literal("projectIcons"),
  projects: z.array(ProjectIconEntry),
});

/**
 * Agent → client: a session needs the user's attention (its agent loop settled
 * idle awaiting input, or it is blocked on a tool approval). Carries only the
 * `sessionId` + a coarse `reason`; it is E2E-sealed, so the aggregator never
 * sees it. The push trigger the agent sends the aggregator (`AttentionMsg`)
 * carries a separately sealed `NotifyNotice` the aggregator cannot open, so
 * it stays content-blind. The host-agent
 * keeps the latest one per session until a frame settles it (see
 * {@link attentionSettledBy}) and replays it to a (re)connecting client.
 */
export const AttentionFrame = z.object({
  t: z.literal("attention"),
  sessionId: z.string(),
  reason: z.enum(["idle", "approval"]),
  /** Host epoch ms the wait began, stamped by the host-agent when it first
   *  sees the frame. It names the wait: a replay re-sends the same `at`, and
   *  a new wait gets a later one. Absent from older hosts. */
  at: z.number().optional(),
  /** The wait as a Collab snapshot re-states it on a (re)join, not the live
   *  edge of a turn ending: it may have been seen, and pushed, already. */
  restored: z.boolean().optional(),
});

/**
 * Phone → agent: how long the user must be away from this machine (no keyboard
 * or mouse input) before the agent may push a notification. `0` pushes always.
 * The agent persists it; the phone sends it when the user changes it. Not a
 * {@link ControlFrame}: it changes only where the user is told, never the
 * session.
 */
export const NotifyPolicyFrame = z.object({
  t: z.literal("notifyPolicy"),
  awaySec: z.number().int().min(0).max(86_400),
});

/**
 * Agent → devices: the machine's away time, the value its `notifyPolicy`
 * commands last set. The agent owns it (every device paired with the machine
 * shares one value), so it leads every replay and is sent to every device
 * whenever it changes. A device only shows it: it never answers with a
 * `notifyPolicy`. Not named `notifyPolicy`, which is the downlink command.
 */
export const AwayPolicyFrame = z.object({
  t: z.literal("awayPolicy"),
  awaySec: NotifyPolicyFrame.shape.awaySec,
});

/**
 * Phone → agent: the user has this session on screen on the phone, which
 * closes its notification there. The agent pushes no clear for a notice the
 * phone already closed, nor the need it named once more: in Chromium a push
 * that leaves no notification of the app showing spends a small silent-push
 * budget, and once that is spent the browser shows its own notification,
 * which names no session. Like {@link NotifyPolicyFrame}, not a
 * {@link ControlFrame}: it changes only where the user is told.
 *
 * `at` names the wait the user saw there (its attention's `at`): the agent
 * then takes that wait as seen everywhere, pushes nothing for it, and tells
 * the other devices (`deskSeen`). Absent when the session shows no such wait,
 * and from a notification the user only dismissed.
 */
export const NoticeSeenFrame = z.object({
  t: z.literal("noticeSeen"),
  sessionId: z.string(),
  at: z.number().optional(),
});

/**
 * Bridge → agent, on the IPC link only: whether the session's terminal has the
 * keyboard focus, as the terminal reports it (DECSET 1004). Sent on each
 * change, and again on every (re)connect once it is known. Never relayed.
 */
export const FocusFrame = z.object({
  t: z.literal("focus"),
  sessionId: z.string(),
  focused: z.boolean(),
});

/**
 * Bridge → agent, on the IPC link only: the text a phone prompt command
 * (`PromptFrame.command` naming a markdown command or prompt template, not a
 * skill) expanded to, sent just before the bridge hands it to omp, for a
 * prompt that carried a `clientId`. The user message omp makes of the
 * command carries this text, never `PromptFrame.text`, so the host-agent
 * names that message by it. Never relayed.
 */
export const PromptExpandedFrame = z.object({
  t: z.literal("promptExpanded"),
  sessionId: z.string(),
  clientId: z.string(),
  text: z.string(),
});

/**
 * Prompt-control bridge → agent, on the IPC link only: where the session's
 * active branch ends. A Collab room tells its guests of a move within the
 * session tree (a rewind, `/tree`) only with the next entry it writes, so the
 * bridge says so at each move, and on every connect. It holds while the newest
 * entry the session wrote is the first of `newest`: a later entry's own parent
 * tells the branch. Sent only to an agent whose `promptControlReady.accepts`
 * lists it. Never relayed.
 */
export const BranchLeafFrame = z.object({
  t: z.literal("branchLeaf"),
  sessionId: z.string(),
  /** The newest entry's id and the ones written before it, newest first, down
   *  to the newest conversation entry: a room leaves bookkeeping entries out. */
  newest: z.array(z.string()),
  /** The branch's newest entry and its ancestors, newest first, down to the
   *  first conversation entry; null last when there is none (the root, or a
   *  `/clear`). */
  leaf: z.array(z.string().nullable()),
});

/**
 * Prompt-control bridge → agent, on the IPC link only: omp waits for the user
 * in a dialog only the desk shows (`StateFrame.deskWait`), named by `text`;
 * without one that wait is over. A Collab room says nothing of it, so the
 * agent puts it into the `state` it relays. Sent on each change and on every
 * connect, only to an agent whose `promptControlReady.accepts` lists it. Never
 * relayed.
 */
export const DeskWaitFrame = z.object({
  t: z.literal("deskWait"),
  sessionId: z.string(),
  text: z.string().optional(),
});

/**
 * Prompt-control bridge → agent, on the IPC link only: the session's
 * `StateFrame.promptCache`; without `cache` there is none to tell. Sent and
 * gated as {@link DeskWaitFrame}, and never relayed either.
 */
export const PromptCacheFrame = z.object({
  t: z.literal("promptCache"),
  sessionId: z.string(),
  cache: PromptCache.optional(),
});

/** One phone prompt a bridge handed to its omp (see {@link PromptsHeldFrame}). */
export const HeldPrompt = z.object({
  clientId: z.string(),
  /** The text omp's user message for it carries (normalized). */
  text: z.string(),
  /** Host epoch ms the bridge got it: its message is never older. */
  at: z.number(),
  /** A session command (`PromptFrame.command`). */
  command: z.literal(true).optional(),
  /** omp took it in already. */
  taken: z.literal(true).optional(),
});
/**
 * Bridge → agent, on the IPC link only: the phone prompts this omp process was
 * handed, oldest first, sent right after the hello of each (re)connect that
 * has some. A host-agent keeps them in memory only, so one that restarted
 * would otherwise tell the phone a prompt omp still holds was not delivered,
 * and hand its resend over a second time. Never relayed.
 */
export const PromptsHeldFrame = z.object({
  t: z.literal("promptsHeld"),
  sessionId: z.string(),
  prompts: z.array(HeldPrompt),
});

/**
 * Agent → client: the phone prompts (`PromptFrame.clientId`) `sessionId`'s omp
 * holds and has not taken in yet, as its bridge reported them after the
 * host-agent lost its own record. A phone that shows one as not delivered
 * shows it as waiting again.
 */
export const PromptsQueuedFrame = z.object({
  t: z.literal("promptsQueued"),
  sessionId: z.string(),
  clientIds: z.array(z.string()),
});

/**
 * Agent → client: the user had the session's wait in front of them at the
 * desk (its terminal focused while they used the machine). The phone records
 * the wait `at` names as seen, like one opened there, and the notifier
 * pushes nothing for it. `at` is absent when the session waits only on an
 * interaction, which stays pending on the phone until it is answered.
 */
export const DeskSeenFrame = z.object({
  t: z.literal("deskSeen"),
  sessionId: z.string(),
  at: z.number().optional(),
});

/**
 * Agent → client: a control did not take effect. `prompt-control-unavailable`:
 * the frame could not reach the mode-aware extension control channel (the host
 * must not silently fall back to Collab's steer-only prompt, because that would
 * turn Queue into Steer). `control-failed`: the channel delivered it, but the
 * omp operation itself failed (e.g. compaction rejected), no such session
 * runs, omp went away with a prompt it had not taken in, or a Collab session
 * stayed unreachable until a held Stop (`interrupt`) or answer
 * (`interactionReply`) expired. The phone shows `message` as is. A web built
 * before an action existed refuses the whole frame as `invalid-frame`, so it
 * shows nothing for it.
 */
export const ControlErrorFrame = z.object({
  t: z.literal("controlError"),
  sessionId: z.string(),
  action: z.enum([
    "prompt",
    "setModel",
    "setThinkingLevel",
    "compact",
    "resourceInit",
    "resourceChunk",
    "resourceAbort",
    "closeSession",
    "interrupt",
    "serviceTier",
    "interactionReply",
    "setMode",
    "renameSession",
    "cancelJob",
    "agentChat",
    "rewindTo",
    "treeFetch",
  ]),
  code: z.enum([
    "prompt-control-unavailable",
    "control-failed",
    "close-unsupported",
    "unsupported",
  ]),
  message: z.string().min(1),
  /** The `clientId` of the frame that failed, when it had one: the phone
   *  marks a prompt that names it as not delivered. */
  clientId: z.string().optional(),
});

/** One question in an `ask` interaction (mirrors omp's built-in `ask` tool shape). */
export const InteractionQuestion = z.object({
  id: z.string().optional(),
  question: z.string(),
  options: z
    .array(z.object({ label: z.string(), description: z.string().optional() }))
    .optional(),
  multi: z.boolean().optional(),
  recommended: z.number().int().optional(),
  /** A multi-select's options already picked when it opens (indexes into
   *  `options`), such as a form's preselected boxes. */
  checked: z.array(z.number().int()).optional(),
  /** Only its options answer it: the host has no answer of one's own for it
   *  (an omp form `<select>`, or a group with its own "Other…" option).
   *  Absent: the client may offer a free-text answer. */
  optionsOnly: z.boolean().optional(),
  /** The form text around the question (section titles, paragraphs, lists,
   *  tables), shown ahead of it, as omp's one-field-at-a-time walk titles
   *  each field; for omp's plan review, the plan. Absent: the question
   *  stands alone. */
  context: z.string().optional(),
  /** `context` is Markdown. Absent, or from an older bridge: plain text. */
  contextFormat: z.literal("markdown").optional(),
});

/**
 * omp's HTML form behind an `ask` (omp 19+). omp asks a remote client one
 * field at a time; the phone renders the whole form from `html` and answers
 * every field at once (`interactionReply` response `form`). `id` is the ask
 * call: every interaction of one form carries the same.
 */
export const AskForm = z.object({ id: z.string(), html: z.string() });

/**
 * The phone's answer to one question of an {@link AskForm}, in omp's order:
 * its fields, then its `<booldeck>` cards. `title` and the labels are what
 * omp's own one-question-at-a-time dialog shows: the select or editor title,
 * the labels of a field's enabled options (made unique against omp's own
 * entries), a card's two sides (made unique against `Skip`). The agent
 * answers omp's request only when its title and labels match; otherwise the
 * rest of the form goes to the phone one question at a time.
 */
export const FormFieldAnswer = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("choice"),
    title: z.string(),
    options: z.array(z.string()),
    multi: z.boolean(),
    /** Indexes into `options` the user picked. */
    picks: z.array(z.number().int().nonnegative()),
    /** The user's own answer (omp's `Other`), when given. */
    text: z.string().optional(),
  }),
  z.object({
    kind: z.literal("text"),
    title: z.string(),
    value: z.string(),
  }),
  /** A yes/no card: omp asks it as a select of `yes`, `no` and `Skip`. */
  z.object({
    kind: z.literal("card"),
    title: z.string(),
    yes: z.string(),
    no: z.string(),
    /** `true` for the yes side, `false` for the no side; absent when skipped. */
    verdict: z.boolean().optional(),
  }),
]);

/**
 * Agent → client: a session is blocked on a decision only the user can make — a
 * question the agent raised (`ask`) or a tool it wants to run (`approval`). The
 * client answers with a matching `interactionReply` echoing `id`; the first valid
 * answer wins, so a desk answer and a phone answer can never both apply. E2E-sealed,
 * so the aggregator never sees the payload.
 */
export const InteractionFrame = z.object({
  t: z.literal("interaction"),
  sessionId: z.string(),
  /** Opaque per-interaction id; the reply must echo it. */
  id: z.string(),
  /** Host epoch ms the host-agent first saw this interaction; a replay or a
   *  re-sent id carries the same. Absent from older hosts. */
  at: z.number().optional(),
  payload: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("ask"),
      questions: z.array(InteractionQuestion).min(1),
      /** The exact answer that skips this ask and lets the turn go on (omp's
       *  "Chat about this"). Absent: the ask cannot be skipped from the phone. */
      skipLabel: z.string().optional(),
      /** The form this question belongs to; absent for a plain question. */
      form: AskForm.optional(),
    }),
    z.object({
      kind: z.literal("approval"),
      tool: z.string(),
      reason: z.string().optional(),
      input: z.unknown().optional(),
      /** The answers offered, as their exact labels: omp's own (`Approve
       *  Once`, grants, `Approve <tool> for this session`, `Deny`). Bridges
       *  before 2026-12-04 offered `Approve`/`Deny` from their own gate. */
      choices: z.array(z.string()).min(1),
      /** What each choice does: `decisions[i]` for `choices[i]`. Absent from
       *  older agents and bridges; a client then knows only `Approve` and
       *  `Deny` by name. */
      decisions: z.array(z.enum(["allow", "deny"])).optional(),
      /** The terminal asks the same approval and the first answer wins; it
       *  waits for one. Absent: asked on the phone only (the opt-in gate of
       *  bridges before 2026-12-04), and omp blocks the tool when nobody
       *  answers in time. */
      terminal: z.literal(true).optional(),
    }),
  ]),
});

/**
 * Agent → client: a pending interaction was settled without this client (answered
 * at the desk, cancelled, aborted, or timed out). The client dismisses its prompt;
 * a late reply for this `id` is ignored by the agent.
 */
export const InteractionEndFrame = z.object({
  t: z.literal("interactionEnd"),
  sessionId: z.string(),
  id: z.string(),
  reason: z.enum(["resolved", "cancelled"]),
});

/**
 * Whether `frame`, from the session's own host, settles an `attention` wait
 * of `reason`. `wasStreaming` is the session's `streaming` before `frame` (its
 * last `state`), undefined when unknown. The host-agent's notifier clears a
 * push on the same frames (`packages/agent/src/notifier.ts`), and the agent's
 * replay and the phone's queue drop the wait on them, so all three agree:
 * - a user message: someone took the turn;
 * - a `state` at work again: after an idle wait always (its loop runs
 *   again), after an approval only when it was not streaming before;
 * - for an approval asked at the desk, the tools moving on or the agent
 *   speaking again;
 * - a new interaction: the session asks something else now;
 * - `bye`: the session ended.
 */
export function attentionSettledBy(
  reason: AttentionFrame["reason"],
  frame: UplinkFrame,
  wasStreaming: boolean | undefined,
): boolean {
  switch (frame.t) {
    case "msg":
      return (
        frame.role === "user" ||
        (reason === "approval" && frame.role === "assistant")
      );
    case "state":
      return frame.streaming && (reason === "idle" || wasStreaming === false);
    case "tool":
      return reason === "approval";
    case "interaction":
    case "bye":
      return true;
    default:
      return false;
  }
}

/**
 * Client → agent: the user's answer to an {@link InteractionFrame}. State-changing,
 * so it is a {@link ControlFrame}.
 */
export const InteractionReplyFrame = z.object({
  t: z.literal("interactionReply"),
  sessionId: z.string(),
  id: z.string(),
  response: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ask"), answers: z.array(z.string()) }),
    /** Every field of an {@link AskForm} from the current question's field
     *  on, answered at once. */
    z.object({
      kind: z.literal("form"),
      fields: z.array(FormFieldAnswer).min(1),
    }),
    z.object({
      kind: z.literal("approval"),
      /** Required, so an older agent still acts on the reply. */
      decision: z.enum(["allow", "deny"]),
      /** The exact label of the request's `choices` picked. The agent sends
       *  it to omp when it is one of that request's choices and does what
       *  `decision` says; otherwise it answers by `decision` alone. Absent
       *  from older clients; older agents ignore it. */
      choice: z.string().optional(),
    }),
  ]),
  clientId: ControlClientId,
});

/** Attachment transfer bounds. A chunk carries base64 of at most this many raw
 *  bytes; a whole resource may not exceed {@link maxResourceBytes} of its type.
 *  The web enforces both before the first frame; the host re-checks and rejects
 *  an over-budget transfer. */
export const MAX_RESOURCE_CHUNK_BYTES = 48 * 1024;
export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;
/** A video goes to a file on the host, never into model content or memory, so
 *  it may be far larger than an image. */
export const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
/** A file that is neither an image nor a video also goes to a file on the
 *  host (`[Attached file: <path>]` in the prompt), never into model content. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** The largest resource of `mimeType` a transfer may carry. */
export function maxResourceBytes(mimeType: string): number {
  if (mimeType.startsWith("video/")) return MAX_VIDEO_BYTES;
  if (mimeType.startsWith("image/")) return MAX_RESOURCE_BYTES;
  return MAX_FILE_BYTES;
}
/** base64 characters that encode exactly `MAX_RESOURCE_CHUNK_BYTES` raw bytes.
 *  48 KiB is divisible by 3, so every full chunk is standalone-valid base64 (no
 *  interior padding) and slicing the whole base64 at this boundary reproduces the
 *  per-slice encoding byte-for-byte. */
export const MEDIA_B64_CHARS_PER_CHUNK = (MAX_RESOURCE_CHUNK_BYTES / 3) * 4;
/** Raw byte length encoded by a base64 string, accounting for `=` padding. */
export function base64ByteLength(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, (b64.length / 4) * 3 - pad);
}
/** Split a base64 payload into ordered slices, each of which decodes independently. */
export function chunkBase64(b64: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += MEDIA_B64_CHARS_PER_CHUNK)
    chunks.push(b64.slice(i, i + MEDIA_B64_CHARS_PER_CHUNK));
  return chunks;
}
/**
 * Phone → agent: announce an attachment upload. The bytes follow as ordered
 * {@link ResourceChunkFrame}s; the host assembles them, verifies `size`/`sha256`,
 * and answers `resourceReady` (with an opaque id to reference in a prompt) or
 * `resourceError`. The transfer is inert until a
 * `prompt` references the resulting id.
 */
export const ResourceInitFrame = z.object({
  t: z.literal("resourceInit"),
  sessionId: z.string(),
  transferId: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive(),
  /** Lowercase hex SHA-256 of the full bytes; the host aborts on a mismatch. */
  sha256: z.string(),
});
/** Phone → agent: one ordered slice of an announced resource (base64). */
export const ResourceChunkFrame = z.object({
  t: z.literal("resourceChunk"),
  sessionId: z.string(),
  transferId: z.string(),
  index: z.number().int().nonnegative(),
  data: z.string(),
});
/** Phone → agent: cancel an in-flight transfer; the host drops partial bytes. */
export const ResourceAbortFrame = z.object({
  t: z.literal("resourceAbort"),
  sessionId: z.string(),
  transferId: z.string(),
});
/** Agent → client: upload progress. `received` counts the leading chunks the
 *  host holds (indexes 0 to `received - 1`); a phone sending again after a
 *  lost chunk or a new link starts from index `received`. */
export const ResourceProgressFrame = z.object({
  t: z.literal("resourceProgress"),
  sessionId: z.string(),
  transferId: z.string(),
  received: z.number().int().nonnegative(),
});
/** Agent → client: the resource is assembled and verified; reference `resourceId`
 *  in a prompt's `attachments`. */
export const ResourceReadyFrame = z.object({
  t: z.literal("resourceReady"),
  sessionId: z.string(),
  transferId: z.string(),
  resourceId: z.string(),
});
/** Agent → client: the transfer failed and its partial bytes were dropped. */
export const ResourceErrorFrame = z.object({
  t: z.literal("resourceError"),
  sessionId: z.string(),
  transferId: z.string(),
  code: z.enum([
    "too-large",
    "integrity",
    "expired",
    "unsupported",
    "internal",
  ]),
});
/**
 * Host → phone image transfer. Integrity comes from the sealed E2E channel, so —
 * unlike the phone→host `resource*` upload frames — no per-transfer hash is carried.
 * `anchor` attaches the image to its transcript entry: a tool call's result, or a
 * user or assistant message. Chunk sizing mirrors the upload path.
 */
export const MediaAnchor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tool"), callId: z.string() }),
  z.object({ kind: z.literal("message"), msgId: z.string() }),
]);
export const MediaInitFrame = z.object({
  t: z.literal("mediaInit"),
  sessionId: z.string(),
  mediaId: z.string(),
  anchor: MediaAnchor,
  /** The source filename (basename) the image came from, if known. */
  name: z.string().optional(),
  /** An image file the message's text embeds: its source as written there
   *  (`imageSources`), so the phone draws it in that place. */
  src: z.string().optional(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive(),
  /**
   * Set on a backfill (`sync` replay) announcement: the chunks are NOT coming.
   * The phone shows a placeholder and sends `mediaFetch` when it needs the image.
   * A live transfer omits it and its chunks follow.
   */
  deferred: z.literal(true).optional(),
});
/**
 * Phone → agent: send the chunks of a retained image the phone was told about
 * with a `deferred` `mediaInit`. A read like `sync`, not a control action. The
 * agent answers with the full `mediaInit` + `mediaChunk`s, or a `mediaError`
 * with code `expired` when the image is no longer retained.
 */
export const MediaFetchFrame = z.object({
  t: z.literal("mediaFetch"),
  sessionId: z.string(),
  mediaId: z.string(),
});
/** Host → phone: one ordered slice of an announced media transfer (base64). */
export const MediaChunkFrame = z.object({
  t: z.literal("mediaChunk"),
  sessionId: z.string(),
  mediaId: z.string(),
  index: z.number().int().nonnegative(),
  data: z.string(),
});
/** Host → phone: the image could not be sent; the phone marks it failed. */
export const MediaErrorFrame = z.object({
  t: z.literal("mediaError"),
  sessionId: z.string(),
  mediaId: z.string(),
  code: z.enum(["too-large", "internal", "expired"]),
});
/**
 * Phone → agent: send the whole output of a call whose `end` frame said
 * `truncated`. A read like `mediaFetch`, not a control action. The agent
 * answers with its `toolOutput` chunks in order, or a `toolOutputError` with
 * code `expired` when it no longer keeps that output.
 */
export const ToolOutputFetchFrame = z.object({
  t: z.literal("toolOutputFetch"),
  sessionId: z.string(),
  callId: z.string(),
});
/** Agent → phone: piece `index` of `count` of a call's whole output text
 *  (`chunkToolOutput`); the pieces joined in order are the text. Only ever
 *  an answer to a `toolOutputFetch`. */
export const ToolOutputFrame = z.object({
  t: z.literal("toolOutput"),
  sessionId: z.string(),
  callId: z.string(),
  index: z.number().int().nonnegative(),
  count: z.number().int().positive(),
  text: z.string(),
});
/** Agent → phone: the asked-for output is not kept (any more). */
export const ToolOutputErrorFrame = z.object({
  t: z.literal("toolOutputError"),
  sessionId: z.string(),
  callId: z.string(),
  code: z.enum(["expired"]),
});
/** Which file of an embed a frame is about, besides its message and `src`. */
const EmbedFile = {
  /** 1 is the second file of a comparison. */
  part: z.union([z.literal(0), z.literal(1)]),
  /** The picture of a set, as `embedSet` names it. */
  file: z.string().optional(),
  /** A small copy of that picture, for the row of a set. */
  small: z.literal(true).optional(),
};
/**
 * Phone → agent: send what the `<iframe>` with `src` in message `msgId` shows,
 * a local file (`parseLocalEmbed`), from byte `offset` on. A read like `mediaFetch`. Sent only to an agent
 * whose `replayStart.features` lists `embeds`. The agent answers with at most
 * {@link EMBED_WINDOW_CHUNKS} `embedData` frames, and the phone asks on from
 * there, so a large file never outruns the relay; or with one `embedError`.
 * The first answer can take a while: the agent makes a video small first.
 */
export const EmbedFetchFrame = z.object({
  t: z.literal("embedFetch"),
  sessionId: z.string(),
  msgId: z.string(),
  src: z.string(),
  ...EmbedFile,
  offset: z.number().int().nonnegative(),
});
/**
 * Phone → agent: which pictures the set that `src` stands for holds
 * (`looks/*.webp`, `a.png?set=b.png|c.png`). Answered with one `embedSet`, or
 * an `embedError`. Sent only to an agent whose `replayStart.features` lists
 * `embedNotes`, as is an `embedFetch` with a `file`.
 */
export const EmbedSetFetchFrame = z.object({
  t: z.literal("embedSetFetch"),
  sessionId: z.string(),
  msgId: z.string(),
  src: z.string(),
});
/** Agent → phone: the pictures of a set, in order, each by the name a note or
 *  a pick gives it. */
export const EmbedSetFrame = z.object({
  t: z.literal("embedSet"),
  sessionId: z.string(),
  msgId: z.string(),
  src: z.string(),
  files: z.array(z.string()),
});
/** How many pictures of a set are shown at most. */
export const EMBED_SET_MAX = 200;
/**
 * The file an embed's bytes were made from. The phone may play a small copy of
 * a part of it, and the reader's notes name the file, its time and its pixels.
 */
export const EmbedOriginal = z.object({
  /** As a note names it: from the session's folder, with forward slashes. */
  name: z.string(),
  /** A video's picture as it shows: turned, and with square pixels. */
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  /** Frames per second, when they all last equally long. */
  fps: z.number().positive().optional(),
  /** Where in the file the copy starts, in seconds; absent for its start. */
  from: z.number().nonnegative().optional(),
});
/** How many chunks one `embedFetch` is answered with at most. */
export const EMBED_WINDOW_CHUNKS = 16;
/** Agent → phone: the bytes of an embed from `offset` on (base64). `size` is
 *  the whole file's; another one than before means the file changed, and the
 *  phone starts over. `note`: what the reader should know of this copy, such as
 *  the part of a long video it holds. */
export const EmbedDataFrame = z.object({
  t: z.literal("embedData"),
  sessionId: z.string(),
  msgId: z.string(),
  src: z.string(),
  ...EmbedFile,
  mimeType: z.string(),
  size: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  data: z.string(),
  note: z.string().optional(),
  /** Absent from agents without `embedNotes`, and for a page. */
  original: EmbedOriginal.optional(),
});
/** Agent → phone: the embed cannot be sent. `missing`: no such file, or no
 *  message that shows it. `noFfmpeg`: it needs ffmpeg on the host. */
export const EmbedErrorFrame = z.object({
  t: z.literal("embedError"),
  sessionId: z.string(),
  msgId: z.string(),
  src: z.string(),
  ...EmbedFile,
  code: z.enum(["missing", "tooLarge", "failed", "noFfmpeg"]),
});
/**
 * A retained transcript row's key: `m:<msgId>` for a message, `t:<callId>` for
 * a tool call. The host-agent keys its retained frames so, and the paging
 * frames below name rows by it.
 */
export function transcriptRowKey(
  frame: { t: "msg"; msgId: string } | { t: "tool"; callId: string },
): string {
  return frame.t === "msg" ? `m:${frame.msgId}` : `t:${frame.callId}`;
}
/**
 * Agent → phone, inside a replay: the replay sent only a session's newest
 * rows. `older` rows before them are still kept on the host, the oldest of
 * them keyed `oldest` (`transcriptRowKey`); a `transcriptFetch` gets them.
 */
export const TranscriptTrimmedFrame = z.object({
  t: z.literal("transcriptTrimmed"),
  sessionId: z.string(),
  older: z.number().int().positive(),
  oldest: z.string(),
});
/**
 * Agent → phone: the rows between a `start` and its `end` are a window of the
 * session's transcript as the host keeps it: its newest rows, whole and in
 * order, after a `transcriptTrimmed` when older ones are kept too. Every
 * replay brackets each session's rows so, and so does an agent that has read
 * a session's history again (a Collab snapshot, a bridge's backfill). The
 * order is the host's: a phone takes it as it is, never by time. It applies
 * a window whole, at its `end`: one cut off by a lost link changes nothing.
 * Rows it held from before the window's first row stay when it holds that
 * row, and go otherwise, so that paging can bring what lies between. No
 * bracket comes for a session whose history the agent has not read yet; one
 * that is empty, or cannot be read within a minute, gets an empty window,
 * which drops no row.
 * Absent from older agents; an older phone skips the bracket and takes the
 * rows one by one.
 */
export const TranscriptWindowFrame = z.object({
  t: z.literal("transcriptWindow"),
  sessionId: z.string(),
  phase: z.enum(["start", "end"]),
  /** On an `end`: the agent knows the phone prompts the session's omp holds,
   *  so one this phone sent that neither a row of the window names nor the
   *  agent lists as queued (`promptsQueued`, `replayEnd`) never arrived. An
   *  agent that restarted reads the history before the session's bridge
   *  reports its prompts: the window then comes again with this set. */
  settles: z.literal(true).optional(),
});
/**
 * Bridge → agent → phone: omp's `/clear` (omp 19.0.1+ `session_clear`)
 * emptied the session's conversation at `at`, host epoch ms (when omp wrote
 * its reset boundary), and kept its id. Every row from then or before is
 * gone from omp's own view: the host-agent forgets the rows it keeps and
 * drops any that come later (a Collab snapshot carries the whole session
 * file), and the phone drops the rows it shows, keeping only what it alone
 * holds (prompts not taken in, control errors). The bridge sends the
 * session's latest clear again on every (re)connect, and each replay
 * carries it ahead of the session's rows, so a restarted agent and a phone
 * that missed it catch up; one no newer than the last changes nothing.
 */
export const TranscriptClearedFrame = z.object({
  t: z.literal("transcriptCleared"),
  sessionId: z.string(),
  at: z.number(),
});
/**
 * Bridge or Collab translator → agent → phone: omp moved the session's
 * active branch in place (omp 19.4.9+: a desk rewind, `/tree`, a turn's Edit
 * or Retry keep the session id and file). The rows keyed `dropped`
 * (`transcriptRowKey`) are on no branch omp shows now: the host-agent forgets
 * them, their images and their kept outputs, and the phone drops them,
 * keeping what it alone holds. Rows of the branch omp moved to that the
 * phone may lack follow as ordinary `msg`/`tool` frames. A row sent again
 * later is shown again. The host-agent keeps every dropped key no row has
 * brought back and names them in each replay, ahead of the session's rows,
 * so a phone that missed the move catches up; dropping a row it does not
 * hold changes nothing.
 */
export const TranscriptRewoundFrame = z.object({
  t: z.literal("transcriptRewound"),
  sessionId: z.string(),
  dropped: z.array(z.string()).max(20_000),
});
/**
 * Phone → agent: send the kept rows older than the row keyed `before`
 * (`transcriptRowKey`). A read like `toolOutputFetch`, not a control action.
 * The agent answers with one `transcriptPage`.
 */
export const TranscriptFetchFrame = z.object({
  t: z.literal("transcriptFetch"),
  sessionId: z.string(),
  before: z.string(),
});
/**
 * Agent → phone: the answer to a `transcriptFetch` for `before`. `frames` are
 * the newest of the rows older than it, oldest first, then a `deferred`
 * announcement of each kept image anchored to one of them. `older` rows are
 * still kept before these. A `before` the host does not keep (any more) gets
 * no frames and `older: 0`. Only ever an answer to a `transcriptFetch`.
 */
export const TranscriptPageFrame = z.object({
  t: z.literal("transcriptPage"),
  sessionId: z.string(),
  before: z.string(),
  frames: z.array(
    z.discriminatedUnion("t", [MsgFrame, ToolFrame, MediaInitFrame]),
  ),
  older: z.number().int().nonnegative(),
});
/** The most row JSON, in characters, one transcript reply (`transcriptPage`,
 *  `agentTranscript`) carries; its newest row goes however large. */
export const TRANSCRIPT_PAGE_CHARS = 64 * 1024;

const ModeStatus = z.enum(["inactive", "active", "paused"]);
/** False when omp's settings turn this mode off (`plan.enabled`,
 *  `goal.enabled`); absent means available. */
const ModeAvailable = z.boolean().optional();
/**
 * Bridge → agent → client: the session's built-in omp modes, from
 * `ctx.sessionModes.getState()` and `goal_updated`. Sent on connect and on
 * each change; the host-agent keeps the latest and replays it.
 * `controllable` is false when omp refuses mode changes from an extension
 * (`extensionHandlers.modeControl` off, or not an interactive session): the
 * phone then shows the modes and offers no switch. A mode whose `available`
 * is false offers no switch either, and shows only while it is on.
 * `precise` (omp 19.6+) is exclusive with plan and goal; absent from an
 * older bridge or omp.
 */
export const ModesFrame = z.object({
  t: z.literal("modes"),
  sessionId: z.string(),
  plan: z.object({ status: ModeStatus, available: ModeAvailable }),
  precise: z.object({ status: z.enum(["inactive", "active"]) }).optional(),
  goal: z.object({
    status: ModeStatus,
    available: ModeAvailable,
    objective: z.string().optional(),
    tokenBudget: z.number().optional(),
    tokensUsed: z.number().optional(),
    timeUsedSeconds: z.number().optional(),
  }),
  controllable: z.boolean(),
});
/**
 * Phone → agent: switch a built-in omp mode (`ctx.sessionModes.set`). Goal
 * `enter` needs `objective` and starts the session working on it, as `/goal
 * <objective>` does at the desk. A refusal (busy, conflict, disabled) comes
 * back as a `controlError` with omp's message. Precise mode only leaves
 * (`exit`), and only to a session whose `modes` report it; a plan or goal
 * switch omp refuses while precise mode is on leaves precise mode first.
 * Sent only to a session whose `SessionMeta.controls` lists `setMode`.
 */
export const SetModeFrame = z.object({
  t: z.literal("setMode"),
  sessionId: z.string(),
  request: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("plan"), action: z.enum(["enter", "exit"]) }),
    z.object({ mode: z.literal("precise"), action: z.literal("exit") }),
    z.object({
      mode: z.literal("goal"),
      action: z.enum(["enter", "pause", "resume", "drop"]),
      objective: z.string().min(1).max(GOAL_OBJECTIVE_MAX).optional(),
    }),
  ]),
  clientId: ControlClientId,
});
/**
 * Phone → agent: name the session on the host (`pi.setSessionName`), so the
 * name shows at the desk and in omp's resume picker. The new title comes
 * back in the session list and `state`. Sent only to a session whose
 * `SessionMeta.controls` lists `renameSession`.
 */
export const RenameSessionFrame = z.object({
  t: z.literal("renameSession"),
  sessionId: z.string(),
  name: z.string().min(1).max(200),
  clientId: ControlClientId,
});
/**
 * Phone → agent: stop one running async job of the session
 * (`ctx.cancelAsyncJob`, the call behind `/jobs kill <id>`). `jobId` is a
 * `JobRow.id`. A job that already ended comes back as a `controlError`
 * (`cancelJob`). Sent only to a session whose `SessionMeta.controls` lists
 * `cancelJob`, which the bridge advertises when its omp has the call (19.3+).
 */
export const CancelJobFrame = z.object({
  t: z.literal("cancelJob"),
  sessionId: z.string(),
  jobId: z.string().min(1),
  clientId: ControlClientId,
});
/**
 * Phone → agent → bridge: move the session to an earlier point of its tree, in
 * place, as `/rewind` and `/tree` do at the desk. The left path stays as a
 * branch. A user message's target is the point before it, and its text comes
 * back as {@link RewoundFrame.draft}; any other entry becomes the newest one.
 * The bridge answers with one `rewound`, or a `controlError` (`rewindTo`).
 * Phone prompts omp still queued when the work stopped, and prompts sent while
 * a move runs, are each refused with a `controlError` (`prompt`).
 * Offered only when `SessionMeta.controls` and `replayStart.features` both
 * list `rewind`.
 */
export const RewindToFrame = z.object({
  t: z.literal("rewindTo"),
  sessionId: z.string(),
  target: z.union([
    /** A user row's `transcriptRowKey`. */
    z.object({ row: z.string().min(1) }),
    /** A {@link TreeNode} `id`. */
    z.object({ entry: z.string().min(1) }),
  ]),
  /** Have the model summarize the branch the session leaves (a model call). */
  summarize: z.boolean().optional(),
  /** The user agreed that the running work stops, background jobs too. Without
   *  it the bridge refuses a session that works (a turn, a compaction, queued
   *  messages, loop mode), so work begun since the tap survives. Background
   *  jobs of an idle session are no such work: they run on, as at the desk. */
  stop: z.boolean().optional(),
  clientId: ControlClientId,
});
/** Phone → agent → bridge: give up a `rewindTo` that still summarizes. The
 *  session stays where it is and the move answers with its `controlError`. */
export const RewindCancelFrame = z.object({
  t: z.literal("rewindCancel"),
  sessionId: z.string(),
  clientId: ControlClientId,
});
/** Bridge → agent → phone: the `rewindTo` named by `clientId` is done. In the
 *  IPC feed the rows it dropped and brought in went out before it; in a Collab
 *  session the room tells some of them, so they can follow shortly after. */
export const RewoundFrame = z.object({
  t: z.literal("rewound"),
  sessionId: z.string(),
  clientId: ControlClientId,
  /** The whole text of the user message moved to, for the composer. */
  draft: z.string().optional(),
});
/** Phone → agent → bridge: send the session's tree. A read, not a control
 *  action. Offered as `rewindTo` is; the answer is one `sessionTree`. */
export const TreeFetchFrame = z.object({
  t: z.literal("treeFetch"),
  sessionId: z.string(),
  clientId: ControlClientId,
});
/** One conversation entry of the session's tree. */
export const TreeNode = z.object({
  id: z.string(),
  /** The nearest listed ancestor; null for a first entry. */
  parentId: z.string().nullable(),
  kind: z.enum(["user", "assistant", "tool", "compaction", "summary", "other"]),
  /** Its first words, one line. */
  text: z.string().max(200),
  at: z.number().optional(),
  /** The label the user gave it at the desk. */
  label: z.string().max(200).optional(),
});
export const TREE_NODES_MAX = 2_000;
/**
 * Bridge → agent → phone: the answer to one `treeFetch`. Parents come before
 * their children. Past {@link TREE_NODES_MAX} the oldest entries are left out
 * and `truncated` says so; an entry whose parent is left out has a null one.
 */
export const SessionTreeFrame = z.object({
  t: z.literal("sessionTree"),
  sessionId: z.string(),
  clientId: ControlClientId,
  nodes: z.array(TreeNode).max(TREE_NODES_MAX),
  /** Where the session is: the newest listed entry of its active branch. */
  leaf: z.string().nullable(),
  truncated: z.literal(true).optional(),
});
/** One command the phone can run in a session: a skill or a prompt command
 *  (omp's `pi.getCommands()`). Built-in and extension commands are not
 *  listed: an extension cannot run them. */
export const SessionCommand = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(500).optional(),
  source: z.enum(["skill", "prompt"]),
});
/** Bridge → agent → client: the commands a `PromptFrame.command` may name.
 *  Sent on connect and after a session switch; kept and replayed. */
export const CommandsFrame = z.object({
  t: z.literal("commands"),
  sessionId: z.string(),
  commands: z.array(SessionCommand).max(500),
});
/** One agent of a session (omp's Collab `AgentSnapshot`): the main agent or
 *  a subagent. `name` is the unique name it was spawned under, `type` its
 *  agent definition (`task`, `scout`…), when known. Times are epoch ms.
 *  `activity` is the subagent's latest progress line (its current tool or
 *  intent), when omp reports one. */
export const AgentRow = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().optional(),
  kind: z.enum(["main", "sub"]),
  parentId: z.string().optional(),
  status: z.string(),
  createdAt: z.number(),
  lastActivity: z.number(),
  hasTranscript: z.boolean(),
  activity: z.string().max(300).optional(),
  tokens: z.number().optional(),
  /** How its last run ended when it did not complete; omp's `status` says
   *  `idle` or `parked` then too. Absent while it runs, after a run that
   *  completed, and from older hosts. */
  outcome: z.enum(["failed", "aborted"]).optional(),
  /** While it waits to send a failed model request again: what that failed on
   *  (`turnErrorTitle`), and host epoch ms when it goes again. */
  retryReason: z.string().max(300).optional(),
  retryUntil: z.number().optional(),
});
/** Agent → client: the session's agents, re-sent on each change (Collab
 *  sessions only); kept and replayed. */
export const AgentsFrame = z.object({
  t: z.literal("agents"),
  sessionId: z.string(),
  agents: z.array(AgentRow).max(200),
});
/** Phone → agent: send the newest transcript rows of one subagent. A read
 *  like `transcriptFetch`, not a control action; answered by one
 *  `agentTranscript` naming `reqId`. */
export const AgentTranscriptFetchFrame = z.object({
  t: z.literal("agentTranscriptFetch"),
  sessionId: z.string(),
  agentId: z.string(),
  reqId: z.string(),
});
/** Agent → phone: the answer to an `agentTranscriptFetch`. `frames` are the
 *  subagent's newest rows (at most `AGENT_TRANSCRIPT_MAX_ROWS`), oldest
 *  first, each a settled `msg` or `tool` frame whose `sessionId` is the
 *  parent session's. `older`: earlier rows were left out. `error`: the host
 *  could not read the transcript; `frames` is then empty. */
export const AgentTranscriptFrame = z.object({
  t: z.literal("agentTranscript"),
  sessionId: z.string(),
  agentId: z.string(),
  reqId: z.string(),
  frames: z.array(z.discriminatedUnion("t", [MsgFrame, ToolFrame])),
  older: z.boolean(),
  error: z.string().optional(),
});
/**
 * Phone → agent: a message for one subagent of a Collab session, sent by
 * hand (a {@link ControlFrame}). The agent hands it to omp as Collab
 * `agent-cmd chat`: omp steers a running subagent and revives a parked one
 * first. omp answers only a failure, which the agent sends as a
 * `controlError` (`action` `agentChat`) naming `clientId`. Sent only to an
 * agent whose `replayStart.features` lists `agentChat`; an older agent
 * refuses the frame.
 */
export const AgentChatFrame = z.object({
  t: z.literal("agentChat"),
  sessionId: z.string(),
  agentId: z.string(),
  text: z.string().min(1),
  clientId: ControlClientId,
});
export const AGENT_TRANSCRIPT_MAX_ROWS = 150;
/** One task of the session's todo list; `status` is omp's (`pending`,
 *  `in_progress`, `completed`, `abandoned`, `blocked`). */
export const TodoTask = z.object({
  content: z.string(),
  status: z.string(),
});
/** Agent → client: the session's todo list as omp's `todo` tool last left
 *  it, read-only; kept and replayed. Empty `phases` clears it. */
export const TodosFrame = z.object({
  t: z.literal("todos"),
  sessionId: z.string(),
  phases: z
    .array(z.object({ name: z.string(), tasks: z.array(TodoTask).max(200) }))
    .max(50),
});
export const UplinkFrame = z.discriminatedUnion("t", [
  HelloFrame,
  StateFrame,
  MsgFrame,
  ToolFrame,
  JobsFrame,
  ByeFrame,
  AttentionFrame,
  InteractionFrame,
  InteractionEndFrame,
  ControlErrorFrame,
  ModelCatalogFrame,
  ResourceProgressFrame,
  ResourceReadyFrame,
  ResourceErrorFrame,
  MediaInitFrame,
  MediaChunkFrame,
  MediaErrorFrame,
  ModesFrame,
  CommandsFrame,
  AgentsFrame,
  TodosFrame,
  TranscriptClearedFrame,
  TranscriptRewoundFrame,
  RewoundFrame,
  SessionTreeFrame,
]);
export const DownlinkFrame = z.discriminatedUnion("t", [
  PromptFrame,
  InterruptFrame,
  ServiceTierFrame,
  SpawnFrame,
  SyncFrame,
  InteractionReplyFrame,
  SetModelFrame,
  SetThinkingLevelFrame,
  CompactFrame,
  CloseSessionFrame,
  ResourceInitFrame,
  ResourceChunkFrame,
  ResourceAbortFrame,
  MediaFetchFrame,
  NotifyPolicyFrame,
  NoticeSeenFrame,
  HistoryRequestFrame,
  ToolOutputFetchFrame,
  EmbedFetchFrame,
  EmbedSetFetchFrame,
  TranscriptFetchFrame,
  SetModeFrame,
  RenameSessionFrame,
  CancelJobFrame,
  AgentTranscriptFetchFrame,
  AgentChatFrame,
  RewindToFrame,
  RewindCancelFrame,
  TreeFetchFrame,
]);
/**
 * The state-changing subset of `DownlinkFrame`. The sign-in is the only passkey
 * check; no action asks again. `sync` is deliberately excluded: it is a read
 * (snapshot request), not a command.
 */
export const ControlFrame = z.discriminatedUnion("t", [
  PromptFrame,
  InterruptFrame,
  ServiceTierFrame,
  SpawnFrame,
  InteractionReplyFrame,
  SetModelFrame,
  SetThinkingLevelFrame,
  CompactFrame,
  CloseSessionFrame,
  SetModeFrame,
  RenameSessionFrame,
  CancelJobFrame,
  AgentChatFrame,
  RewindToFrame,
  RewindCancelFrame,
]);
export const AnyFrame = z.union([
  UplinkFrame,
  DownlinkFrame,
  PromptControlReadyFrame,
  FocusFrame,
  PromptExpandedFrame,
  PromptsHeldFrame,
  BranchLeafFrame,
  DeskWaitFrame,
  PromptCacheFrame,
]);
/** Everything the agent may push to a connected client: snapshots, stored
 *  session history, the brackets around a replay, answers to one phone's
 *  request, and relayed uplink frames. */
export const ClientMessage = z.union([
  SessionsFrame,
  HistoryFrame,
  UsageFrame,
  AwayPolicyFrame,
  ProjectIconsFrame,
  ReplayStartFrame,
  ReplayEndFrame,
  ControlAckFrame,
  ToolOutputFrame,
  ToolOutputErrorFrame,
  EmbedDataFrame,
  EmbedErrorFrame,
  EmbedSetFrame,
  TranscriptTrimmedFrame,
  TranscriptWindowFrame,
  TranscriptPageFrame,
  SpawnErrorFrame,
  DeskSeenFrame,
  PromptsQueuedFrame,
  AgentTranscriptFrame,
  UplinkFrame,
]);
/**
 * Everything the sealed phone↔host-agent `SealedChannel` may carry, in either
 * direction: the machine's session snapshot + relayed uplink frames (agent→phone)
 * and control frames (phone→agent). This is the E2E payload contract and is
 * deliberately broader than IPC `Frame`/`AnyFrame`, which the bridge↔agent
 * loopback uses and which never carries a `SessionsFrame`.
 */
export const SealedFrame = z.union([
  SessionsFrame,
  HistoryFrame,
  UsageFrame,
  AwayPolicyFrame,
  ProjectIconsFrame,
  ReplayStartFrame,
  ReplayEndFrame,
  ControlAckFrame,
  ToolOutputFrame,
  ToolOutputErrorFrame,
  EmbedDataFrame,
  EmbedErrorFrame,
  EmbedSetFrame,
  TranscriptTrimmedFrame,
  TranscriptWindowFrame,
  TranscriptPageFrame,
  SpawnErrorFrame,
  DeskSeenFrame,
  PromptsQueuedFrame,
  AgentTranscriptFrame,
  UplinkFrame,
  DownlinkFrame,
]);

export type UplinkFrame = z.infer<typeof UplinkFrame>;
export type DownlinkFrame = z.infer<typeof DownlinkFrame>;
export type FocusFrame = z.infer<typeof FocusFrame>;
export type PromptExpandedFrame = z.infer<typeof PromptExpandedFrame>;
export type ByeFrame = z.infer<typeof ByeFrame>;
export type JobEnd = z.infer<typeof JobEnd>;
export type BranchLeafFrame = z.infer<typeof BranchLeafFrame>;
export type DeskWaitFrame = z.infer<typeof DeskWaitFrame>;
export type HeldPrompt = z.infer<typeof HeldPrompt>;
export type PromptsHeldFrame = z.infer<typeof PromptsHeldFrame>;
export type PromptsQueuedFrame = z.infer<typeof PromptsQueuedFrame>;
export type DeskSeenFrame = z.infer<typeof DeskSeenFrame>;
/** A phone command for a machine or one of its sessions. `sync` is excluded:
 *  it is a backfill request each agent transport answers itself. */
export type DownlinkCommand = Exclude<DownlinkFrame, { t: "sync" }>;
export type ControlFrame = z.infer<typeof ControlFrame>;
export type ApprovalMode = z.infer<typeof ApprovalMode>;
export type Frame = z.infer<typeof AnyFrame>;
export type SessionsFrame = z.infer<typeof SessionsFrame>;
export type HistoryFrame = z.infer<typeof HistoryFrame>;
export type HistoryEntry = z.infer<typeof HistoryEntry>;
export type UsageFrame = z.infer<typeof UsageFrame>;
export type AwayPolicyFrame = z.infer<typeof AwayPolicyFrame>;
export type ProjectIcon = z.infer<typeof ProjectIcon>;
export type ProjectIconEntry = z.infer<typeof ProjectIconEntry>;
export type ProjectIconsFrame = z.infer<typeof ProjectIconsFrame>;
export type UsageReport = z.infer<typeof UsageReport>;
export type UsageLimit = z.infer<typeof UsageLimit>;
export type HistoryRequestFrame = z.infer<typeof HistoryRequestFrame>;
export type SpawnFrame = z.infer<typeof SpawnFrame>;
export type SpawnErrorFrame = z.infer<typeof SpawnErrorFrame>;
export type StateFrame = z.infer<typeof StateFrame>;
export type MsgFrame = z.infer<typeof MsgFrame>;
export type ToolFrame = z.infer<typeof ToolFrame>;
export type ToolDiffLine = z.infer<typeof ToolDiffLine>;
export type ToolDiffFile = z.infer<typeof ToolDiffFile>;
export type ServiceTierFrame = z.infer<typeof ServiceTierFrame>;
export type JobsFrame = z.infer<typeof JobsFrame>;
export type JobRow = z.infer<typeof JobRow>;
export type ClientMessage = z.infer<typeof ClientMessage>;
export type AttentionFrame = z.infer<typeof AttentionFrame>;
export type SealedFrame = z.infer<typeof SealedFrame>;
export type ReplayStartFrame = z.infer<typeof ReplayStartFrame>;
export type ReplayEndFrame = z.infer<typeof ReplayEndFrame>;
export type ControlAckFrame = z.infer<typeof ControlAckFrame>;
export type ControlErrorFrame = z.infer<typeof ControlErrorFrame>;
export type PromptControlReadyFrame = z.infer<typeof PromptControlReadyFrame>;
export type InteractionFrame = z.infer<typeof InteractionFrame>;
export type InteractionEndFrame = z.infer<typeof InteractionEndFrame>;
export type InteractionReplyFrame = z.infer<typeof InteractionReplyFrame>;
export type InteractionQuestion = z.infer<typeof InteractionQuestion>;
export type AskForm = z.infer<typeof AskForm>;
export type FormFieldAnswer = z.infer<typeof FormFieldAnswer>;
export type InteractionPayload = InteractionFrame["payload"];
export type InteractionResponse = InteractionReplyFrame["response"];
export type CatalogModel = z.infer<typeof CatalogModel>;
export type CatalogRole = z.infer<typeof CatalogRole>;
export type ModelCatalogFrame = z.infer<typeof ModelCatalogFrame>;
export type SetModelFrame = z.infer<typeof SetModelFrame>;
export type SetThinkingLevelFrame = z.infer<typeof SetThinkingLevelFrame>;
export type CompactFrame = z.infer<typeof CompactFrame>;
export type CloseSessionFrame = z.infer<typeof CloseSessionFrame>;
export type ResourceInitFrame = z.infer<typeof ResourceInitFrame>;
export type ResourceChunkFrame = z.infer<typeof ResourceChunkFrame>;
export type ResourceAbortFrame = z.infer<typeof ResourceAbortFrame>;
export type ResourceProgressFrame = z.infer<typeof ResourceProgressFrame>;
export type ResourceReadyFrame = z.infer<typeof ResourceReadyFrame>;
export type ResourceErrorFrame = z.infer<typeof ResourceErrorFrame>;
export type MediaInitFrame = z.infer<typeof MediaInitFrame>;
export type MediaChunkFrame = z.infer<typeof MediaChunkFrame>;
export type MediaErrorFrame = z.infer<typeof MediaErrorFrame>;
export type MediaFetchFrame = z.infer<typeof MediaFetchFrame>;
export type ToolOutputFetchFrame = z.infer<typeof ToolOutputFetchFrame>;
export type ToolOutputFrame = z.infer<typeof ToolOutputFrame>;
export type ToolOutputErrorFrame = z.infer<typeof ToolOutputErrorFrame>;
export type EmbedFetchFrame = z.infer<typeof EmbedFetchFrame>;
export type EmbedSetFetchFrame = z.infer<typeof EmbedSetFetchFrame>;
export type EmbedSetFrame = z.infer<typeof EmbedSetFrame>;
export type EmbedOriginal = z.infer<typeof EmbedOriginal>;
export type EmbedDataFrame = z.infer<typeof EmbedDataFrame>;
export type EmbedErrorFrame = z.infer<typeof EmbedErrorFrame>;
export type TranscriptTrimmedFrame = z.infer<typeof TranscriptTrimmedFrame>;
export type TranscriptWindowFrame = z.infer<typeof TranscriptWindowFrame>;
export type TranscriptClearedFrame = z.infer<typeof TranscriptClearedFrame>;
export type TranscriptRewoundFrame = z.infer<typeof TranscriptRewoundFrame>;
export type TranscriptFetchFrame = z.infer<typeof TranscriptFetchFrame>;
export type TranscriptPageFrame = z.infer<typeof TranscriptPageFrame>;
export type ModesFrame = z.infer<typeof ModesFrame>;
export type SetModeFrame = z.infer<typeof SetModeFrame>;
export type RenameSessionFrame = z.infer<typeof RenameSessionFrame>;
export type CancelJobFrame = z.infer<typeof CancelJobFrame>;
export type RewindToFrame = z.infer<typeof RewindToFrame>;
export type RewindCancelFrame = z.infer<typeof RewindCancelFrame>;
export type RewoundFrame = z.infer<typeof RewoundFrame>;
export type TreeFetchFrame = z.infer<typeof TreeFetchFrame>;
export type TreeNode = z.infer<typeof TreeNode>;
export type SessionTreeFrame = z.infer<typeof SessionTreeFrame>;
export type SessionCommand = z.infer<typeof SessionCommand>;
export type CommandsFrame = z.infer<typeof CommandsFrame>;
export type AgentRow = z.infer<typeof AgentRow>;
export type AgentsFrame = z.infer<typeof AgentsFrame>;
export type AgentTranscriptFetchFrame = z.infer<
  typeof AgentTranscriptFetchFrame
>;
export type AgentTranscriptFrame = z.infer<typeof AgentTranscriptFrame>;
export type AgentChatFrame = z.infer<typeof AgentChatFrame>;
export type TodoTask = z.infer<typeof TodoTask>;
export type TodosFrame = z.infer<typeof TodosFrame>;

const DOWNLINK_TAGS: ReadonlySet<string> = new Set(
  DownlinkFrame.options.map((o) => o.shape.t.value),
);
/** Narrow an already-parsed {@link SealedFrame} to the phone→agent direction.
 *  Sound because no `t` tag is shared between the sessions, uplink and downlink
 *  unions (a protocol test guards that). */
export function isDownlinkFrame(f: SealedFrame): f is DownlinkFrame {
  return DOWNLINK_TAGS.has(f.t);
}

const CONTROL_TAGS: ReadonlySet<string> = new Set(
  ControlFrame.options.map((o) => o.shape.t.value),
);
/** Whether a phone command is one the user gives by hand (a
 *  {@link ControlFrame}), not one the app sends of its own accord. */
export function isControlFrame(f: DownlinkFrame): f is ControlFrame {
  return CONTROL_TAGS.has(f.t);
}
