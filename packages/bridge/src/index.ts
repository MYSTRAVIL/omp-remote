import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { startSessionCore } from "@mystravil/omp-session-core";
import type {
  AutoRetryEndEvent,
  AutoRetryStartEvent,
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  MessageUpdateEvent,
  PlanReviewRequestedEvent,
  PlanReviewResolvedEvent,
  SessionTreeEvent,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
  ToolDefinition,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  ToolExecutionUpdateEvent,
} from "@oh-my-pi/pi-coding-agent";
import {
  type CatalogRole,
  FailedTurn,
  FeedMsgIds,
  JOBS_ENDED_MAX,
  JOB_STATUS,
  type MediaInitFrame,
  type MediaTransfer,
  type PromptCache,
  type SessionMeta,
  type ToolCard,
  askResultCard,
  describeToolCall,
  imageBlocks,
  jobState,
  mediaTransfer,
  normalizePromptText,
  toolEndStatus,
  toolPreview,
  transcriptRowKey,
  turnErrorTitle,
  withAttachedFiles,
} from "@omp-remote/protocol";
import { ipcPath, resolveIpcToken } from "@omp-remote/protocol/ipc";
import { replyImages } from "@omp-remote/protocol/local-image";
import { PromptTracker } from "@omp-remote/protocol/prompt-tracker";
import { worktreeNames } from "@omp-remote/protocol/worktree";
import { ASK_DESCRIPTION } from "./ask-description";
import {
  type ExpandedCommand,
  type OmpCommandHost,
  SessionCommands,
  loadOmpCommandHost,
} from "./commands";
import { DeskWaitWatch } from "./desk-wait";
import {
  type BridgeDiagnosticSink,
  type PromptDispatchRoute,
  bridgeLoggerDiagnostic,
} from "./diagnostics";
import { withEmbedGuide } from "./embed-guide";
import { FastMode } from "./fast-mode";
import {
  SKILL_PROMPT_MESSAGE_TYPE,
  type TranscriptRow,
  type UserCustomRow,
  branchLeft,
  branchMove,
  historyFrames,
  jobsNotice,
  lastClearAt,
  textOf,
  userCustomRow,
} from "./history";
import {
  type RoleConfig,
  readModelPresets,
  sessionModelRoles,
} from "./model-roles";
import { ModeControl, type OmpSettingsLayers } from "./modes";
import {
  type OmpMessage,
  ompQueue,
  ompSession,
  userWaits,
} from "./omp-session";
import { PlanReviewRelay } from "./plan-review";
import { readPromptCache } from "./prompt-cache";
import {
  type AssembledResource,
  ResourceAssembler,
} from "./resource-assembler";
import { RewindControl, branchLeaf, rewindSession } from "./rewind";
import {
  type PhonePrompt,
  type PublishedCatalog,
  SessionBridge,
} from "./session-bridge";
import { shadowAsk } from "./shadow-ask";
import { isSubagentSession } from "./subagent";
import { ToolApprovalRelay } from "./tool-approvals";
import { markEndedFromPhone } from "./vscode-ended";
import { WithdrawnPrompts } from "./withdrawn-prompts";

/**
 * The title the phone shows. A name the user gave (`/rename` at the desk, or
 * from the phone) shows as it is now. A name omp generated pins the first
 * one, so omp's later re-titles do not churn the phone's.
 */
export function sessionTitle(
  pinned: string | undefined,
  current: string | undefined,
  userNamed: boolean,
): string | undefined {
  if (userNamed && current) return current;
  return pinned ?? (current && current.length > 0 ? current : undefined);
}

/** omp's session manager reports renames (`onSessionNameChanged`), which the
 *  extension API's read-only type of it leaves out. */
function reportsRenames(
  manager: object,
): manager is { onSessionNameChanged(cb: () => void): () => void } {
  return (
    "onSessionNameChanged" in manager &&
    typeof manager.onSessionNameChanged === "function"
  );
}

/**
 * Run an omp operation the phone triggered so that a sync throw or a rejection
 * calls `onFailure` (with what was thrown) instead of escaping as an unhandled
 * rejection, which can take down the user's omp session. A throwing
 * `onFailure` is contained too.
 */
export async function containFailure(
  op: () => Promise<unknown>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    await op();
  } catch (error) {
    try {
      onFailure(error);
    } catch {
      // Reporting the failure failed as well; nothing further is safe to do.
    }
  }
}

/** omp's reasons for not compacting, in words for the phone. */
const COMPACT_REFUSALS: readonly (readonly [RegExp, string])[] = [
  [/^compaction already in progress/i, "The session is compacting already."],
  [/^already compacted/i, "The session is compacted already."],
  [/^nothing to (?:compact|shake)/i, "There is nothing to compact yet."],
  [/^compaction cancelled$/i, "The compaction was cancelled."],
  [/^no model selected/i, "The session has no model to compact with."],
];
/** The most of omp's own words a failed compaction shows. */
const COMPACT_REASON_MAX = 300;

/** Why omp did not compact, from what it threw. */
function compactFailure(error: unknown): string {
  const reason = (error instanceof Error ? error.message : "")
    .trim()
    .split("\n", 1)[0];
  if (!reason) return "Compaction failed.";
  const known = COMPACT_REFUSALS.find(([pattern]) => pattern.test(reason))?.[1];
  return known ?? `Compaction failed: ${reason.slice(0, COMPACT_REASON_MAX)}`;
}

/**
 * Wire the phone's `compact` control. A failed compaction is logged and
 * reported to the phone, with omp's reason, as a `control-failed`
 * `controlError`; it never escapes as an unhandled rejection.
 */
export function wireCompact(
  bridge: SessionBridge,
  compact: (instructions?: string) => Promise<void>,
  diagnostic: BridgeDiagnosticSink,
): void {
  bridge.onCompact((instructions, clientId) => {
    void containFailure(
      () => compact(instructions),
      (error) => {
        diagnostic({
          event: "bridge_operation_failed",
          code: "compact-failed",
        });
        bridge.emitControlFailed("compact", compactFailure(error), clientId);
      },
    );
  });
}

/** The session's model as its listing and footer name it: its id within its
 *  provider (what phones from before `modelId` show), its catalog id
 *  (`provider/id`, as the catalog names it: two providers can serve one id)
 *  and its display name. */
function reportedModel(
  ctx: ExtensionContext,
): Pick<SessionMeta, "model" | "modelId" | "modelName"> {
  const model = ctx.models.current();
  return model
    ? {
        model: model.id,
        modelId: `${model.provider}/${model.id}`,
        modelName: model.name,
      }
    : { model: "unknown" };
}

/** Where the session runs now. A context kept from an earlier event holds the
 *  folder of that time (`/move` changes it); its session manager is live. */
function currentCwd(ctx: ExtensionContext): string {
  // The oldest omp this runs on may have no `getCwd`.
  return ctx.sessionManager.getCwd?.() ?? ctx.cwd;
}

/** Where a session listing says the session runs. */
function folderMeta(
  cwd: string,
): Pick<SessionMeta, "cwd" | "project" | "repo" | "worktree"> {
  return { ...worktreeNames(cwd), cwd, project: basename(cwd) };
}

function sessionMeta(
  ctx: ExtensionContext,
  title: string,
  movedFrom: string | undefined,
): SessionMeta {
  const folder = folderMeta(currentCwd(ctx));
  return {
    ...folder,
    id: ctx.sessionManager.getSessionId() ?? `sess-${process.pid}`,
    ...reportedModel(ctx),
    title: title || folder.project,
    pid: process.pid,
    startedAt: Date.now(),
    spawnId: process.env.OMP_REMOTE_SPAWN_ID,
    ...(movedFrom === undefined ? {} : { movedFrom }),
    // No TUI (`omp -p`, rpc): the phone hides it once it is unreachable.
    ...(ctx.hasUI ? {} : { headless: true as const }),
  };
}

/** What omp's `PromptDroppedError` says when it names no reason. */
const NO_DROP_REASON = "Prompt dropped before provider dispatch.";

/**
 * Whether `error` is omp's `PromptDroppedError`, which `pi.sendUserMessage()`
 * rejects with (omp 18.18.2+) when omp drops the message before a turn begins:
 * an abort, or the cost cap, whose reason is the error's message. The class
 * belongs to omp and an older omp has none, so it is told by its name.
 */
function isPromptDropped(error: unknown): error is Error {
  return error instanceof Error && error.name === "PromptDroppedError";
}

/**
 * What the phone reads under a prompt omp rejected: omp's reason when it names
 * one. Any other rejection (no model or credential, a session that stayed busy)
 * is told plainly, without omp's own text.
 */
function notDeliveredMessage(error: unknown): string {
  if (!isPromptDropped(error)) return "omp did not take the message.";
  const reason = error.message.trim();
  const dropped = "omp dropped the message before the agent got it.";
  return reason === "" || reason === NO_DROP_REASON
    ? dropped
    : `${dropped} ${reason}`;
}

/** What omp was handed for a phone prompt. */
interface PromptDispatch {
  route: PromptDispatchRoute;
  /**
   * omp's answer to the send. Since omp 18.18.2 it rejects when omp drops the
   * message. Watch it, never await it: for an idle session it settles only
   * when the turn the message starts ends. An older omp, and `sendMessage`,
   * which carries a skill, answer nothing: undefined.
   */
  answer: Promise<void> | undefined;
}

/**
 * Hand omp a phone's prompt, or a command the bridge expanded, with its
 * attachments, as `mode` asks. Models take text and images only: any other
 * file goes as a note naming the file the host saved, for the agent to open
 * with its own tools.
 */
function deliverPrompt(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: ExpandedCommand,
  mode: PhonePrompt["mode"],
  resources: AssembledResource[],
): PromptDispatch {
  const images = resources.filter((r) => r.kind === "image");
  const noted = withAttachedFiles(
    prompt.kind === "skill" ? prompt.message : prompt.text,
    resources.filter((r) => r.kind !== "image"),
  );
  const content =
    images.length > 0
      ? [
          { type: "text" as const, text: noted },
          ...images.map((image) => ({
            type: "image" as const,
            data: image.data,
            mimeType: image.mimeType,
          })),
        ]
      : noted;
  // Plain sends start idle sessions. Active turns need the explicit destination
  // so Queue waits for the boundary while Steer redirects the current turn.
  const idle = ctx.isIdle();
  let answer: Promise<void> | undefined;
  if (prompt.kind === "skill")
    // The entry omp's own `/skill:` writes: a user-invoked skill message,
    // which the model reads as the user's turn and the desk shows as a skill.
    // `triggerTurn` starts an idle session (and covers one gone idle since).
    pi.sendMessage(
      {
        customType: SKILL_PROMPT_MESSAGE_TYPE,
        content,
        display: true,
        details: prompt.details,
        attribution: "user",
      },
      idle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: mode },
    );
  else if (idle) answer = pi.sendUserMessage(content);
  else answer = pi.sendUserMessage(content, { deliverAs: mode });
  const route: PromptDispatchRoute = idle
    ? "idle-start"
    : mode === "steer"
      ? "active-steer"
      : mode === "aside"
        ? "active-aside"
        : "active-follow-up";
  return { route, answer };
}

// JSON Schema for the shadow `ask`: omp 19.4.3's own `{ html }` (one HTML <form>).
// omp accepts a plain JSON Schema here (verified against the live 18.1.14 binary); its
// public `ToolDefinition` types the field as TypeBox `TSchema`, hence the boundary cast.
const ASK_PARAMETERS = {
  type: "object",
  properties: { html: { type: "string", description: "one HTML <form>" } },
  required: ["html"],
} as unknown as ToolDefinition["parameters"];

/** The one key of the bridge's own prompt record: it holds what this omp
 *  process was handed, whatever session id omp runs under by then. */
const OWN_OMP = "omp";
/** What the phone reads under a prompt that left omp's queue without a turn. */
const PROMPT_WITHDRAWN =
  "Taken back at the desk, or dropped, before the agent got it.";
/** How long omp gets to close on the phone's End, ms. */
const END_SESSION_MS = 10_000;

/** The user message omp's `message` shows as in the feed (`userCustomRow` for
 *  a custom one); undefined for any other. */
function userRow(message: OmpMessage): UserCustomRow | undefined {
  if (message.role === "user") return { text: textOf(message.content) };
  return message.role === "custom" ? userCustomRow(message) : undefined;
}

/** How often the bridge re-reads the async-job snapshot while jobs run. */
const JOBS_POLL_MS = 2000;
/** How often the bridge looks whether the desk switched the model, the effort
 *  or fast mode. */
const SELECTION_POLL_MS = 3000;
/** Most row keys a branch move's `transcriptRewound` names, and the bridge
 *  keeps to name again on a reconnect: the newest go. */
const REWOUND_KEYS_MAX = 10_000;

/** Thinking levels a phone may request or a role spec may carry as a suffix. */
const THINKING_LEVELS: Record<string, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  inherit: true,
};

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : [];
}

function asStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      if (typeof v === "string") out[k] = v;
  return out;
}

/** The slice of omp's config the model picker curates from. */
interface OmpConfig extends RoleConfig {
  enabledModels: string[];
  agentModelOverrides: Record<string, string>;
}

/**
 * Memoized successful config read. omp may load this extension in more than one
 * context (an early probe load can run before the config file is readable),
 * so we cache the first non-empty read and reuse it. This guarantees the model
 * catalog never regresses to the unfiltered fallback once the curated config
 * has been seen — later emits stay on the real 10-model set + roles.
 */
let configCache: OmpConfig | null = null;

/**
 * Read `~/.omp/agent/config.yml` for the user's curated model set + roles. Best
 * effort: a missing file or absent YAML runtime yields empties, and the catalog
 * falls back to the full authenticated set and a probe of well-known role aliases.
 */
function readOmpConfig(): OmpConfig {
  if (configCache) return configCache;
  const empty: OmpConfig = {
    enabledModels: [],
    modelRoles: {},
    modelPresets: {},
    agentModelOverrides: {},
  };
  try {
    const text = readFileSync(
      join(homedir(), ".omp", "agent", "config.yml"),
      "utf8",
    );
    const yaml = (
      globalThis as { Bun?: { YAML?: { parse(s: string): unknown } } }
    ).Bun?.YAML;
    if (!yaml) return empty;
    const root = yaml.parse(text);
    if (!root || typeof root !== "object") return empty;
    const r = root as Record<string, unknown>;
    const task = r.task as Record<string, unknown> | undefined;
    const result: OmpConfig = {
      enabledModels: asStringArray(r.enabledModels),
      modelRoles: asStringMap(r.modelRoles),
      ...(typeof r.modelPreset === "string"
        ? { modelPreset: r.modelPreset }
        : {}),
      modelPresets: readModelPresets(r.modelPresets),
      agentModelOverrides: asStringMap(task?.agentModelOverrides),
    };
    if (
      result.enabledModels.length > 0 ||
      Object.keys(result.modelRoles).length > 0 ||
      Object.keys(result.modelPresets).length > 0
    ) {
      configCache = result;
    }
    return result;
  } catch {
    return empty;
  }
}

/** Split a spec like `provider/id:xhigh` into its model spec + trailing level. */
function splitSpec(spec: string): { modelSpec: string; effort?: string } {
  const cut = spec.lastIndexOf(":");
  if (cut > 0 && THINKING_LEVELS[spec.slice(cut + 1)])
    return { modelSpec: spec.slice(0, cut), effort: spec.slice(cut + 1) };
  return { modelSpec: spec };
}

/** Resolve a role's raw spec, following `@alias` chains through the
 *  session's `roles` ({@link sessionModelRoles}). */
function roleSpec(
  role: string,
  roles: Record<string, string>,
  overrides: Record<string, string>,
): string | undefined {
  let spec = roles[role] ?? overrides[role];
  let depth = 0;
  while (spec?.startsWith("@") && depth < 5) {
    const next = roles[spec.slice(1)];
    if (!next) break;
    spec = next;
    depth += 1;
  }
  return spec;
}

/**
 * The omp extension. `loadCommandHost` is omp's own exports, which run the
 * phone's session commands; omp passes only `pi`, tests pass a stand-in.
 */
export default function ompRemoteBridge(
  pi: ExtensionAPI,
  loadCommandHost: () => Promise<OmpCommandHost> = loadOmpCommandHost,
): void {
  // The shared session core (`@mystravil/omp-session-core`) goes first, before
  // any handler of the bridge's own: then its state is current inside each.
  // It owns the terminal's focus reports (DECSET 1004) for every extension.
  const core = startSessionCore(pi);
  pi.setLabel("omp-remote");
  const ompConfig = readOmpConfig();
  const mediaEmitted = new Map<string, number>(); // msgId → images already sent
  // callId → the card its start described, for its end: the end event
  // carries no args (an `xd://` write keeps its device name, the card its
  // title and argument).
  const toolCards = new Map<string, ToolCard>();
  // callId → the arguments of an `ask` call waiting for its answer: its end
  // (no args) leaves one card with the question and the answer.
  const askArgs = new Map<string, unknown>();
  // callId → the card of a finished call whose background job runs on.
  const detachedCards = new Map<string, ToolCard>();
  // callId → the result of a background job that settled before its call
  // returned: that call's own result still says it runs.
  const settledEarly = new Map<string, unknown>();
  let bridge: SessionBridge | undefined;
  /** A Collab room carries the transcript; the bridge only controls. */
  const collab = process.env.OMP_REMOTE_MODE === "collab";
  const diagnostic = bridgeLoggerDiagnostic(pi.logger);
  // The phone prompts omp was handed. The host-agent forgets its own record
  // when it restarts; this one outlives it, so a resend is never run twice
  // and the phone hears which prompts still wait.
  const handed = new PromptTracker();
  // The ones of them the desk took out of omp's queue: they never run, and
  // omp tells nobody.
  const withdrawn = new WithdrawnPrompts({
    waiting: () => handed.held(OWN_OMP).filter((prompt) => !prompt.taken),
    queue: () =>
      announced ? ompQueue(ompSession(pi, announced.ctx)) : undefined,
    textOf: (message) => {
      const row = userRow(message);
      return row === undefined || row.kind !== undefined
        ? undefined
        : normalizePromptText(row.text);
    },
    idle: () =>
      announced?.ctx.isIdle() === true && !announced.ctx.hasPendingMessages(),
    schedule: (ms, run) => after(announced?.ctx, ms, run),
    withdrawn: (clientId) => {
      handed.refused(OWN_OMP, clientId);
      bridge?.emitControlFailed("prompt", PROMPT_WITHDRAWN, clientId);
    },
  });
  // The IPC token, read from the per-install ipc-token file for every dial.
  // Something may rewrite the file while this session runs; a token read once
  // at load was then refused for good once the host-agent restarted on the
  // new file. An unreadable file is logged once per failure streak, and the
  // bridge retries as it does for an agent that is down.
  let tokenUnreadable = false;
  const readIpcToken = async (): Promise<string> => {
    try {
      const token = await resolveIpcToken(process.env, {
        onAclFailure: () =>
          diagnostic({
            event: "bridge_operation_failed",
            code: "ipc-token-acl-failed",
          }),
      });
      tokenUnreadable = false;
      return token;
    } catch (err) {
      if (!tokenUnreadable)
        diagnostic({
          event: "bridge_operation_failed",
          code: "ipc-token-unavailable",
        });
      tokenUnreadable = true;
      throw err;
    }
  };
  // The session's title for the phone (`sessionTitle`): a name the user gave
  // as it is now, else omp's first generated name, pinned per session so the
  // phone keeps a stable title as omp re-titles the session mid-run. It stays
  // `""` until omp names the session, so the phone never pins the cwd
  // fallback the way it would if we sent basename early.
  let pinnedTitle: string | undefined;
  const currentTitle = (ctx: ExtensionContext): string => {
    const userNamed = ctx.sessionManager.getHeader()?.titleSource === "user";
    pinnedTitle = sessionTitle(pinnedTitle, pi.getSessionName(), userNamed);
    return pinnedTitle ?? "";
  };

  const guard =
    <A extends unknown[]>(fn: (...a: A) => void) =>
    (...a: A): void => {
      try {
        fn(...a);
      } catch {
        diagnostic({
          event: "bridge_operation_failed",
          code: "callback-failed",
        });
      }
    };
  /** Run `run` after `ms` on the session's own timers, which omp clears when
   *  it ends; returns the cancel. Never throws: what it watches over goes on
   *  without it. */
  const after = (
    ctx: ExtensionContext | undefined,
    ms: number,
    run: () => void,
  ): (() => void) => {
    let timer: Timer | undefined;
    guard(() => {
      timer = ctx?.setTimeout(guard(run), ms);
    })();
    return () => {
      if (timer !== undefined) ctx?.clearTimer(timer);
    };
  };

  // omp takes a prompt in when its user message enters the conversation.
  pi.on(
    "message_end",
    guard((event: MessageEndEvent) => {
      const row = userRow(event.message);
      if (row === undefined || row.kind !== undefined) return;
      if (handed.claim(OWN_OMP, row.text) === undefined) withdrawn.unclaimed();
    }),
  );

  // The skills and prompt commands a phone may run (commands.ts).
  const commands = new SessionCommands(loadCommandHost, () =>
    diagnostic({
      event: "bridge_operation_failed",
      code: "commands-unavailable",
    }),
  );
  // omp's settings, from the same exports: they say which built-in modes
  // omp's settings turn off (modes.ts). Unreadable leaves them unknown.
  let ompSettings: Promise<OmpSettingsLayers | undefined> | undefined;
  const loadOmpSettings = (): Promise<OmpSettingsLayers | undefined> => {
    ompSettings ??= Promise.resolve()
      .then(loadCommandHost)
      .then(
        (host) => host.settings,
        () => undefined,
      );
    return ompSettings;
  };
  /** List the session's commands to the phone, discovered afresh. */
  const publishCommands = (next: SessionBridge, ctx: ExtensionContext): void =>
    void containFailure(
      async () => {
        const listed = await commands.refresh(
          () => pi.getCommands(),
          currentCwd(ctx),
        );
        if (bridge === next) next.emitCommands(listed);
      },
      () =>
        diagnostic({
          event: "bridge_operation_failed",
          code: "callback-failed",
        }),
    );
  // The built-in modes of the attached session (modes.ts).
  let modeControl: ModeControl | undefined;
  const fastMode = new FastMode(pi);
  /** The phone's rewinds of the attached session; undefined when its omp
   *  offers none. */
  let rewind: RewindControl | undefined;

  // Role aliases probed for the catalog; only those that resolve to a model are
  // surfaced, so a role without a configured model never appears.
  const KNOWN_ROLES = [
    "default",
    "task",
    "scout",
    "sonic",
    "reviewer",
    "security-reviewer",
    "heavy",
    "design",
    "slow",
    "fast",
    "oracle",
    "plan",
  ];
  let lastCatalogKey: string | undefined;

  // What omp does on the session itself (IPC feed; the Collab room's state
  // says it there). A compaction started at the desk has no start event an
  // extension may watch for free: a `session_before_compact` handler turns
  // off omp's background compaction, so that one stays unsaid.
  let compacting = false;
  /** omp sends a failed request again: what it failed on, and when it goes
   *  (epoch ms), until it has gone. */
  let retry: { reason: string; until?: number } | undefined;
  /** The dialog omp waits in that only the desk shows (desk-wait.ts). */
  let deskDialog: string | undefined;
  let deskWatch: DeskWaitWatch | undefined;
  /** The prompt cache as last told (prompt-cache.ts). */
  let promptCache: PromptCache | undefined;
  // The last reply's error (IPC feed), until omp retries, goes on or leaves
  // it at that.
  const failed = new FailedTurn();

  const publishState = guard((ctx: ExtensionContext) => {
    if (!bridge) return;
    const usage = ctx.getContextUsage();
    bridge.emitState({
      ...reportedModel(ctx),
      thinkingLevel: pi.getThinkingLevel(),
      contextPct: usage?.percent,
      contextTokens: usage?.tokens,
      contextWindow: usage?.contextWindow,
      streaming: !ctx.isIdle(),
      title: currentTitle(ctx),
      fastMode: fastMode.on(ctx.models.current()),
      ...(compacting
        ? { busy: "compacting" as const }
        : retry
          ? {
              busy: "retrying" as const,
              busyReason: retry.reason,
              busyUntil: retry.until,
            }
          : {}),
      deskWait: deskDialog,
      promptCache,
    });
  });

  /** How the session's jobs ended, by id, the last one last. omp forgets one
   *  soon after the agent got its result. */
  const jobEnds = new Map<string, string>();
  /** Publish the async-job snapshot; returns how many jobs are still running
   *  (0 when there is no bridge or omp reports no snapshot). */
  const emitJobs = (ctx: ExtensionContext): number => {
    if (!bridge) return 0;
    // The context's snapshot lists the five jobs that started last, so one
    // that ran long would end unseen; the session's lists all (an older omp's
    // may have none).
    const snap =
      ompSession(pi, ctx)?.getAsyncJobSnapshot?.({
        recentLimit: Number.POSITIVE_INFINITY,
      }) ?? ctx.getAsyncJobSnapshot();
    if (!snap) return 0;
    // An id omp uses again names the job that runs now.
    for (const { id } of snap.running) jobEnds.delete(id);
    for (const job of snap.recent.toSorted(
      (a, b) => (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime),
    )) {
      jobEnds.delete(job.id);
      jobEnds.set(job.id, job.status);
    }
    for (const id of jobEnds.keys()) {
      if (jobEnds.size <= JOBS_ENDED_MAX) break;
      jobEnds.delete(id);
    }
    bridge.emitJobs({
      running: snap.running.map((job) => ({
        id: job.id,
        type: job.type,
        label: job.label,
        status: job.status,
        startMs: job.startTime,
      })),
      recent: snap.recent.length,
      ended: [...jobEnds].map(([id, status]) => ({ id, status })),
    });
    return snap.running.length;
  };
  // Published at each turn, and polled while jobs run, so the phone sees them
  // end between turns. The contained timer is cleared once nothing runs, and
  // when the session goes.
  let jobsPoll: { ctx: ExtensionContext; timer: Timer } | undefined;
  const stopJobsPoll = (): void => {
    jobsPoll?.ctx.clearTimer(jobsPoll.timer);
    jobsPoll = undefined;
  };
  const publishJobs = guard((ctx: ExtensionContext) => {
    if (emitJobs(ctx) === 0) stopJobsPoll();
    else if (!jobsPoll)
      jobsPoll = {
        ctx,
        timer: ctx.setInterval(() => publishJobs(ctx), JOBS_POLL_MS),
      };
  });

  /** Stop everything the session does, as the desk's rewind does: the turn,
   *  its background jobs and the queue. omp ends no session that still has
   *  any of them. */
  const stopWork = async (ctx: ExtensionContext): Promise<void> => {
    const session = ompSession(pi, ctx);
    if (typeof session?.abortForRewind === "function")
      await session.abortForRewind();
    else {
      ctx.abort();
      for (const { id } of ctx.getAsyncJobSnapshot()?.running ?? [])
        ctx.cancelAsyncJob?.(id);
    }
    // The loop would send its prompt again.
    if (ctx.sessionModes?.getState().loop?.status === "active")
      await ctx.sessionModes.set({ mode: "loop", action: "exit" });
  };

  /** End the session for the phone: stop its work, then close omp. The phone
   *  hears of a session still open after {@link END_SESSION_MS}. */
  const endSession = async (
    next: SessionBridge,
    ctx: ExtensionContext,
    clientId: string | undefined,
  ): Promise<void> => {
    after(ctx, END_SESSION_MS, () => {
      if (bridge === next)
        next.emitControlFailed(
          "closeSession",
          ctx.isIdle()
            ? "omp did not close. Something at the desk may hold it open."
            : "omp did not stop its work, so the session is still open. Try again, or close it at the desk.",
          clientId,
        );
    });
    try {
      markEndedFromPhone(core.state()?.terminal);
    } catch {
      diagnostic({
        event: "bridge_operation_failed",
        code: "callback-failed",
      });
    }
    try {
      await stopWork(ctx);
      for (const dropped of handed.drop(OWN_OMP))
        next.emitControlFailed(
          "prompt",
          "The session was ended before the agent got this message.",
          dropped,
        );
    } finally {
      ctx.shutdown();
    }
  };

  // The selectable-model snapshot for the phone's picker: every authenticated
  // model (grouped client-side by provider) plus the role aliases that resolve,
  // with the current model/effort tagged. Throttled to changes unless forced.
  const buildRoles = (ctx: ExtensionContext): CatalogRole[] => {
    // A session on a model preset (omp 19.6+) runs on the preset's roles.
    const roles = sessionModelRoles(ompConfig, () =>
      ctx.sessionManager.getBranch(),
    );
    const names = new Set<string>([
      ...Object.keys(roles),
      ...Object.keys(ompConfig.agentModelOverrides),
    ]);
    if (names.size === 0)
      return KNOWN_ROLES.flatMap((role) => {
        const m = ctx.models.resolve(`@${role}`);
        return m
          ? [
              {
                role,
                modelId: `${m.provider}/${m.id}`,
                modelName: m.name,
                provider: m.provider,
              },
            ]
          : [];
      });
    const out: CatalogRole[] = [];
    for (const role of names) {
      const spec = roleSpec(role, roles, ompConfig.agentModelOverrides);
      if (!spec) continue;
      const { modelSpec, effort } = splitSpec(spec);
      const m = ctx.models.resolve(modelSpec);
      if (!m) continue;
      out.push({
        role,
        modelId: `${m.provider}/${m.id}`,
        modelName: m.name,
        provider: m.provider,
        effort,
      });
    }
    return out;
  };

  /** The session's catalog as `publishCatalog` sends it. */
  const buildCatalog = (ctx: ExtensionContext): PublishedCatalog => {
    const current = ctx.models.current();
    const currentId = current ? `${current.provider}/${current.id}` : undefined;
    const currentEffort = pi.getThinkingLevel();
    const configured =
      ompConfig.enabledModels.length > 0 ||
      Object.keys(ompConfig.modelRoles).length > 0 ||
      Object.keys(ompConfig.modelPresets).length > 0 ||
      Object.keys(ompConfig.agentModelOverrides).length > 0;
    const enabledSet =
      ompConfig.enabledModels.length > 0
        ? new Set(ompConfig.enabledModels)
        : undefined;
    const models = ctx.models
      .list()
      .filter((m) => !enabledSet || enabledSet.has(`${m.provider}/${m.id}`))
      .map((m) => ({
        id: `${m.provider}/${m.id}`,
        name: m.name ?? m.id,
        provider: m.provider,
        efforts: [...(m.thinking?.efforts ?? [])],
        acceptsImages: m.input?.includes("image") ?? false,
      }));
    return {
      models,
      roles: buildRoles(ctx),
      currentId,
      currentEffort,
      currentFast: fastMode.on(current),
      configured,
    };
  };

  const publishCatalog = guard((ctx: ExtensionContext, force = false) => {
    if (!bridge) return;
    let catalog: PublishedCatalog;
    try {
      catalog = buildCatalog(ctx);
    } catch {
      diagnostic({
        event: "bridge_operation_failed",
        code: "catalog-unavailable",
      });
      // A (re)connect's catalog is what the phone waits for: an empty one
      // tells it the session has none.
      if (!force) return;
      catalog = { models: [], roles: [], configured: false };
    }
    const { models, roles, currentId, currentEffort, currentFast, configured } =
      catalog;
    // Key on set sizes too, so a late-populated list re-emits even when the
    // current selection has not changed, and on each role's model: a preset
    // switch (omp 19.6+) changes them in place.
    const roleKey = roles
      .map((r) => `${r.role}=${r.modelId}:${r.effort ?? ""}`)
      .join(",");
    const key = `${currentId ?? ""}|${currentEffort ?? ""}|${currentFast ?? ""}|${models.length}|${roleKey}|${configured}`;
    if (!force && key === lastCatalogKey) return;
    lastCatalogKey = key;
    bridge.emitCatalog(catalog);
  });

  // omp raises no event when the desk switches the model, the effort or fast
  // mode, so the attached session's are read again on a timer: cheap reads,
  // and nothing is sent until one of them changed.
  let unwatchSelection: (() => void) | undefined;
  const watchSelection = (
    ctx: ExtensionContext,
    afterChange: () => void,
  ): void => {
    const read = (): string => {
      const model = ctx.models.current();
      return `${model?.provider}/${model?.id}|${pi.getThinkingLevel()}|${fastMode.on(model)}`;
    };
    let last = read();
    let watching = true;
    const check = guard(() => {
      if (!watching) return;
      const now = read();
      if (now === last) return;
      last = now;
      afterChange();
    });
    const timer = ctx.setInterval(check, SELECTION_POLL_MS);
    unwatchSelection = () => {
      watching = false;
      ctx.clearTimer(timer);
    };
    // Until omp's rules are loaded, no model is known to have fast mode.
    void fastMode.ready().then(check);
  };

  // omp raises no event as the prompt cache is written, kept or lost, so an
  // idle session's is read on the same kind of timer. A session at work writes
  // it with every request: nothing is told until it rests.
  let unwatchCache: (() => void) | undefined;
  const watchPromptCache = (ctx: ExtensionContext, tell: () => void): void => {
    let last: string | undefined;
    const timer = ctx.setInterval(
      guard(() => {
        promptCache = ctx.isIdle()
          ? readPromptCache(
              ompSession(pi, ctx),
              ctx.getContextUsage()?.tokens ?? undefined,
            )
          : undefined;
        const now = promptCache && JSON.stringify(promptCache);
        if (now === last) return;
        last = now;
        tell();
      }),
      SELECTION_POLL_MS,
    );
    unwatchCache = () => ctx.clearTimer(timer);
  };

  // Wire the model / thinking / fast mode / close / mode / rename controls a
  // phone can send. `afterChange` re-publishes whatever the mode surfaces
  // (state + catalog on the IPC feed, catalog only on the collab
  // prompt-control path) once a change lands, made here or at the desk.
  const wireControls = (
    next: SessionBridge,
    ctx: ExtensionContext,
    afterChange: () => void,
  ): void => {
    watchSelection(ctx, afterChange);
    next.onSetModel((spec, clientId) => {
      const refuse = (message: string): void =>
        next.emitControlFailed("setModel", message, clientId);
      void containFailure(
        async () => {
          const model = ctx.models.resolve(spec);
          if (!model) {
            refuse(`omp does not know the model "${spec}" on this machine.`);
            return;
          }
          if (!(await pi.setModel(model))) {
            refuse(`omp has no sign-in or key for ${model.name ?? model.id}.`);
            return;
          }
          afterChange();
        },
        () => {
          diagnostic({
            event: "bridge_operation_failed",
            code: "set-model-failed",
          });
          refuse("omp could not switch the model.");
        },
      );
    });
    next.onSetThinkingLevel((level, clientId) => {
      const refuse = (message: string): void =>
        next.emitControlFailed("setThinkingLevel", message, clientId);
      if (!THINKING_LEVELS[level]) {
        refuse(`omp has no effort level "${level}".`);
        return;
      }
      void containFailure(
        async () => {
          // Validated against THINKING_LEVELS above; the extension API types
          // the argument as its ThinkingLevel union.
          pi.setThinkingLevel(
            level as unknown as Parameters<typeof pi.setThinkingLevel>[0],
          );
          afterChange();
        },
        () => {
          diagnostic({
            event: "bridge_operation_failed",
            code: "set-thinking-level-failed",
          });
          refuse("omp could not switch the effort.");
        },
      );
    });
    next.onServiceTier((enabled, clientId) => {
      const refuse = (message: string): void =>
        next.emitControlFailed("serviceTier", message, clientId);
      void containFailure(
        async () => {
          await fastMode.ready();
          if (!fastMode.set(ctx.models.current(), enabled)) {
            diagnostic({
              event: "bridge_operation_failed",
              code: "service-tier-unsupported",
            });
            refuse("This model has no fast mode.");
            return;
          }
          afterChange();
        },
        () => {
          diagnostic({
            event: "bridge_operation_failed",
            code: "callback-failed",
          });
          refuse("omp could not switch fast mode.");
        },
      );
    });
    next.onCloseSession(
      (clientId) =>
        void containFailure(
          () => endSession(next, ctx, clientId),
          () =>
            diagnostic({
              event: "bridge_operation_failed",
              code: "end-session-failed",
            }),
        ),
    );
    // omp before 19.3 has no `ctx.cancelAsyncJob`: the hello then leaves
    // `cancelJob` out, so the phone never offers the control.
    if (typeof ctx.cancelAsyncJob === "function")
      next.onCancelJob(({ jobId, clientId }) => {
        let stopped = false;
        try {
          stopped = ctx.cancelAsyncJob(jobId);
        } catch {
          diagnostic({
            event: "bridge_operation_failed",
            code: "callback-failed",
          });
          next.emitControlFailed(
            "cancelJob",
            "omp could not cancel that job.",
            clientId,
          );
          return;
        }
        if (!stopped)
          next.emitControlFailed(
            "cancelJob",
            "That job already ended.",
            clientId,
          );
        // The job leaves the running list at once; a stale phone list would
        // keep offering a cancel for it.
        publishJobs(ctx);
      });
    if (rewindSession(pi, ctx) !== undefined) {
      const control = new RewindControl({
        session: () => rewindSession(pi, ctx),
        ctx,
        collab,
        rewound: (clientId, draft) => next.emitRewound(clientId, draft),
        tree: (clientId, tree) => next.emitSessionTree(clientId, tree),
        refuse: (action, message, clientId) =>
          next.emitControlFailed(action, message, clientId),
        stopped: () => {
          // omp says nothing of a queued message it dropped.
          for (const clientId of handed.drop(OWN_OMP))
            next.emitControlFailed(
              "prompt",
              "The session was rewound before the agent got this message.",
              clientId,
            );
          publishJobs(ctx);
        },
        failed: () =>
          diagnostic({
            event: "bridge_operation_failed",
            code: "rewind-failed",
          }),
      });
      rewind = control;
      next.onRewindTo((frame) => void control.to(frame));
      next.onRewindCancel(() => control.cancel());
      next.onTreeFetch((frame) => control.tree(frame));
    }
    const modes = new ModeControl({
      modes: () => ctx.sessionModes,
      emit: (payload) => next.emitModes(payload),
      settings: loadOmpSettings,
      refuse: (message, clientId) =>
        next.emitControlFailed("setMode", message, clientId),
      // Watched, not awaited, as a prompt's send is: it settles only when
      // the turn it starts ends, or at once when omp drops the objective.
      startGoal: (objective, clientId) =>
        void containFailure(
          async () => pi.sendUserMessage(objective),
          (error) => {
            diagnostic({
              event: "bridge_operation_failed",
              code: "goal-start-failed",
            });
            next.emitControlFailed(
              "setMode",
              `The goal is set, but no work started on it: ${notDeliveredMessage(error)}`,
              clientId,
            );
          },
        ),
      schedule: (ms, run) => {
        const timer = ctx.setTimeout(run, ms);
        return () => ctx.clearTimer(timer);
      },
      failed: () =>
        diagnostic({
          event: "bridge_operation_failed",
          code: "set-mode-failed",
        }),
    });
    modeControl = modes;
    next.onSetMode((frame) => void modes.request(frame));
    next.onRenameSession(({ name, clientId }) => {
      const refuse = (message: string): void =>
        next.emitControlFailed("renameSession", message, clientId);
      if (name.trim() === "") {
        refuse("A session name cannot be blank.");
        return;
      }
      void containFailure(
        async () => {
          await pi.setSessionName(name);
          afterChange();
        },
        () => {
          diagnostic({
            event: "bridge_operation_failed",
            code: "rename-failed",
          });
          refuse("omp could not rename the session.");
        },
      );
    });
  };

  // A per-session chunked-upload assembler plus the prompt handler that resolves
  // a message's attachment ids into model image content and file notes, and
  // expands a session command. A missing id or an unknown command refuses the
  // send rather than sending something else. Prompts reach omp in the order
  // they came, a command's expansion included.
  const wirePromptAndResources = (
    next: SessionBridge,
    ctx: ExtensionContext,
  ): void => {
    const assembler = new ResourceAssembler({
      onProgress: (transferId, received) =>
        next.emitResourceProgress(transferId, received),
      onReady: (transferId, resourceId) =>
        next.emitResourceReady(transferId, resourceId),
      onError: (transferId, code) => next.emitResourceError(transferId, code),
    });
    next.onResourceInit((frame) => assembler.init(frame));
    next.onResourceChunk((frame) => assembler.chunk(frame));
    next.onResourceAbort((transferId) => assembler.abort(transferId));
    /** `clientId`'s prompt will not run: the phone is told why, and a resend
     *  of it goes through. */
    const refuse = (message: string, clientId: string | undefined): void => {
      if (clientId !== undefined) handed.refused(OWN_OMP, clientId);
      next.emitControlFailed("prompt", message, clientId);
    };
    /** Whether omp may get `clientId`'s prompt now; refused while the session
     *  moves to another point of its tree, where it would run on the branch
     *  the move leaves. */
    const steady = (clientId: string | undefined): boolean => {
      if (!rewind?.moving) return true;
      refuse(
        "The session was moving to another point, so the message was not sent. Send it again.",
        clientId,
      );
      return false;
    };
    const send = async (
      { text, mode, clientId, command }: PhonePrompt,
      ids: string[],
      resources: AssembledResource[],
    ): Promise<void> => {
      const expanded = command
        ? await commands.expand(command.name, command.args, text)
        : { ok: true as const, command: { kind: "prompt" as const, text } };
      if (bridge !== next || !steady(clientId)) return;
      for (const id of ids) assembler.release(id);
      if (!expanded.ok) {
        diagnostic({
          event: "bridge_operation_failed",
          code: "command-failed",
        });
        refuse(expanded.message, clientId);
        return;
      }
      // omp's user message carries the expansion, not what the phone typed:
      // the host-agent names it by this text. A skill's keeps the typed text.
      if (
        clientId !== undefined &&
        expanded.command.kind === "prompt" &&
        command
      ) {
        handed.expanded(OWN_OMP, clientId, expanded.command.text);
        next.emitPromptExpanded(clientId, expanded.command.text);
      }
      const dispatch = deliverPrompt(
        pi,
        ctx,
        expanded.command,
        mode,
        resources,
      );
      // Contained: a failure here must not refuse a prompt omp has.
      if (clientId !== undefined)
        guard(() =>
          withdrawn.handedOver(
            clientId,
            dispatch.answer,
            dispatch.route === "idle-start",
          ),
        )();
      next.reportPromptDispatch(mode, dispatch.route);
      // omp rejects the send when it drops the message before a turn begins.
      // Watched, not awaited: an idle send settles only when its turn ends,
      // and the prompts behind this one must not wait for that.
      void containFailure(
        async () => dispatch.answer,
        (error) => {
          // A rewind that stopped the work told the phone already.
          if (
            clientId !== undefined &&
            handed.repeat(OWN_OMP, clientId) === undefined
          )
            return;
          if (isPromptDropped(error))
            next.reportPromptDropped(mode, dispatch.route);
          else
            diagnostic({
              event: "bridge_operation_failed",
              code: "callback-failed",
            });
          refuse(notDeliveredMessage(error), clientId);
        },
      );
    };
    let sent = Promise.resolve();
    next.onPrompt(
      guard((prompt) => {
        const { clientId } = prompt;
        if (clientId !== undefined) {
          // Sent again through a host-agent that restarted: omp has it. The
          // report tells the agent, whose record holds later repeats back.
          if (handed.repeat(OWN_OMP, clientId) !== undefined) {
            next.reportHeld();
            return;
          }
          handed.delivered(
            OWN_OMP,
            clientId,
            prompt.text,
            prompt.command !== undefined,
          );
        }
        const ids = prompt.attachments ?? [];
        const resolved =
          ids.length > 0
            ? assembler.resolve(ids)
            : { ok: true as const, resources: [] as AssembledResource[] };
        if (!resolved.ok) {
          diagnostic({
            event: "bridge_operation_failed",
            code: "attachment-unresolved",
          });
          refuse(
            "An attachment never reached this machine, so the message was not sent.",
            clientId,
          );
          return;
        }
        sent = sent.then(() =>
          containFailure(
            () => send(prompt, ids, resolved.resources),
            () => {
              diagnostic({
                event: "bridge_operation_failed",
                code: "callback-failed",
              });
              refuse("omp did not take the message.", clientId);
            },
          ),
        );
      }),
    );
  };

  // omp keeps one extension instance across `/new`, `/fork` and `/resume`, which
  // swap the session under it and emit `session_switch` (not `session_start`).
  // The bridge is keyed on the session id, so each switch re-keys it: `bye` on
  // the old id, then `hello` with fresh meta. `generation` lets a later attach
  // or a shutdown supersede an attach still awaiting its connect.
  // Every (re)connect then re-sends what the agent may have lost with a restart
  // (it keeps nothing on disk): the feed's recent transcript and, through
  // `publish`, the mode's current state, forced past the catalog's dedup.
  let attachedId: string | undefined;
  // What the attached session's bridge announced, and the context it runs on.
  let announced: { meta: SessionMeta; ctx: ExtensionContext } | undefined;
  // The rows the attached session's branch moves dropped that no move has
  // brought back (IPC feed), named again on each (re)connect.
  const rewound = new Set<string>();
  // Its session file: a branch names its parent by file path, not by id.
  let attachedFile: string | undefined;
  let generation = 0;
  // omp's plan review (18.10.4+) is a TUI overlay: the phone is asked through
  // this bridge, in both modes (plan-review.ts). In Collab the host-agent
  // relays the question and routes the answer back here, and the translator
  // leaves omp 19.4.10+'s mirror of it to guests unanswered.
  const planReviews = new PlanReviewRelay(() =>
    diagnostic({ event: "bridge_operation_failed", code: "callback-failed" }),
  );
  pi.on(
    "plan_review_requested",
    guard((event: PlanReviewRequestedEvent, ctx: ExtensionContext) => {
      if (bridge) planReviews.ask(event, bridge, ctx);
    }),
  );
  pi.on(
    "plan_review_resolved",
    guard((event: PlanReviewResolvedEvent) =>
      planReviews.resolved(event.reviewId),
    ),
  );
  // Whether this terminal has the keyboard focus: the host-agent takes a wait
  // the user had in front of them as seen, and pushes nothing for it. The
  // session core asks the terminal for the reports and publishes each settled
  // state on omp's extension bus.
  core.onFocus((f) => {
    if (f.sessionId === attachedId) bridge?.emitFocus(f.focused);
  });
  // Undoes the attached session's rename watch (feed only).
  let unwatchName: (() => void) | undefined;
  // Undoes the watch of the attached session's queue.
  let unwatchQueue: (() => void) | undefined;
  // The bridge of the session the process just moved off, still connected
  // while the new session's bridge connects (see `attach`).
  let leaving: SessionBridge | undefined;
  const release = (): void => {
    leaving?.stop();
    leaving = undefined;
  };
  const detach = (): void => {
    generation++;
    modeControl?.stop();
    modeControl = undefined;
    unwatchSelection?.();
    unwatchSelection = undefined;
    unwatchCache?.();
    unwatchCache = undefined;
    promptCache = undefined;
    unwatchName?.();
    unwatchName = undefined;
    unwatchQueue?.();
    unwatchQueue = undefined;
    withdrawn.stop();
    deskWatch?.stop();
    deskWatch = undefined;
    deskDialog = undefined;
    stopJobsPoll();
    release();
    bridge?.stop();
    bridge = undefined;
    announced = undefined;
  };
  const attach = async (
    ctx: ExtensionContext,
    role: "prompt-control" | undefined,
    wire: (next: SessionBridge) => void,
    publish: () => void,
    movedFrom: string | undefined,
  ): Promise<void> => {
    // A move keeps the old session's bridge connected until the new one has
    // said hello. The host-agent then lists both for a moment, and the phone
    // follows the move instead of first seeing the session end. Any other
    // attach drops the old bridge first.
    const left = movedFrom === undefined ? undefined : bridge;
    if (left) bridge = undefined;
    detach();
    leaving = left;
    const current = generation;
    pinnedTitle = undefined;
    mediaEmitted.clear();
    toolCards.clear();
    askArgs.clear();
    detachedCards.clear();
    settledEarly.clear();
    jobEnds.clear();
    rewound.clear();
    compacting = false;
    retry = undefined;
    failed.reset();
    // omp drops its queue with the session it leaves; a move takes it along.
    if (movedFrom === undefined) handed.drop(OWN_OMP);
    attachedId = ctx.sessionManager.getSessionId();
    attachedFile = ctx.sessionManager.getSessionFile();
    // A subagent is part of its parent's run: the parent's task card and job
    // list already show it. Announced, every `task` fan-out would add sessions
    // the phone can only list as unreachable (a subagent hosts no Collab room).
    if (isSubagentSession(ctx)) {
      release();
      return;
    }
    const meta = sessionMeta(ctx, currentTitle(ctx), movedFrom);
    const next: SessionBridge = new SessionBridge({
      token: readIpcToken,
      path: ipcPath(),
      meta,
      role,
      title: () => currentTitle(ctx),
      diagnostic,
      extraCapabilities: [
        ...(typeof ctx.cancelAsyncJob === "function" ? ["cancelJob"] : []),
        ...(rewindSession(pi, ctx) === undefined ? [] : ["rewind"]),
      ],
      held: () => {
        withdrawn.look();
        return handed.held(OWN_OMP);
      },
      // Only the IPC feed carries the transcript; Collab re-sends its own
      // when the agent's guest rejoins the room.
      backfill: (): TranscriptRow[] => {
        if (role !== undefined || bridge !== next) return [];
        try {
          return historyFrames(
            meta.id,
            ctx.sessionManager.getBranch(),
            undefined,
            undefined,
            new Set(ctx.getAsyncJobSnapshot()?.running.map(({ id }) => id)),
          );
        } catch {
          diagnostic({
            event: "bridge_operation_failed",
            code: "callback-failed",
          });
          return [];
        }
      },
      onConnected: () => {
        if (bridge !== next) return;
        publishClear(next, ctx);
        // A restarted host-agent has forgotten the rows a move dropped, and
        // a phone that missed it still shows them (feed only: in Collab the
        // translator follows the branch).
        if (role === undefined && rewound.size > 0)
          next.emitTranscriptRewound([...rewound]);
        publish();
        void modeControl?.publish();
        publishCommands(next, ctx);
        const known = core.focus();
        if (known?.sessionId === meta.id) next.emitFocus(known.focused);
      },
      onControlReady: guard(() => {
        if (bridge !== next) return;
        next.emitBranchLeaf(branchLeaf(ctx.sessionManager));
        if (deskDialog !== undefined) next.emitDeskWait(deskDialog);
        if (promptCache !== undefined) next.emitPromptCache(promptCache);
      }),
    });
    bridge = next;
    rewind = undefined;
    announced = { meta, ctx };
    wire(next);
    unwatchQueue = ompQueue(ompSession(pi, ctx))?.onChange(
      guard(() => withdrawn.look()),
    );
    watchPromptCache(ctx, () => {
      if (role === undefined) publishState(ctx);
      else next.emitPromptCache(promptCache);
    });
    const waits = userWaits(pi);
    if (waits)
      deskWatch = new DeskWaitWatch({
        waits,
        asked: () => {
          const { open, raised } = next.asked;
          // One the desk alone may answer is told as an attention.
          const approvals = ctx.getPendingToolApprovals?.().length ?? 0;
          return { open: open + approvals, raised };
        },
        schedule: (ms, run) => after(ctx, ms, run),
        tell: (dialog) => {
          deskDialog = dialog;
          if (role === undefined) publishState(ctx);
          else next.emitDeskWait(dialog);
        },
      });
    // A review that opened before this bridge attached (omp without plan
    // review has no `getPendingPlanReview`).
    const review = ctx.getPendingPlanReview?.();
    if (review) planReviews.ask(review, next, ctx);
    await next.start();
    if (current === generation) release();
  };
  // omp 19.0.1+ `/clear` empties the conversation in place and keeps the
  // session id; a Collab room never tells its guests. In both modes the
  // bridge tells the phone, naming the reset boundary omp just wrote, and
  // names that same clear again on every (re)connect: a restarted agent has
  // forgotten it, and a Collab snapshot re-sends the rows from before it.
  const publishClear = guard((next: SessionBridge, ctx: ExtensionContext) => {
    const at = lastClearAt(ctx.sessionManager.getBranch());
    if (at !== undefined) next.emitTranscriptCleared(at);
  });
  pi.on(
    "session_clear",
    guard((_event: unknown, ctx: ExtensionContext) => {
      bridge?.emitTranscriptCleared(
        lastClearAt(ctx.sessionManager.getBranch()) ?? Date.now(),
      );
    }),
  );
  // True when omp now runs a session other than the one the bridge announced:
  // a `session_switch` to a new id, a switch omp rolled back after emitting it,
  // an entry fork, or a move off a session file another live omp holds.
  const switched = (ctx: ExtensionContext): boolean =>
    ctx.sessionManager.getSessionId() !== attachedId;
  // Since 18.4.9 omp leases a session to the live process that writes it. A
  // process that resumed a session another live omp holds moves, at its first
  // write, to a sibling file with a new id whose header names the old id: in
  // `continuationOf` since 18.13.2 (a fork never sets it), before that only
  // in `parentSession` (which a fork sets too). No event reports it, and that
  // first write (the turn's prompt) lands after `agent_start`, so the id is
  // checked again as each message starts and each turn ends.
  //
  // omp 19.2+ also moves the session to a new file under a new id, holding
  // the conversation up to the cut, and emits `session_branch` (not
  // `session_switch`) with `branched` set here: reason `fork` for a fork at
  // an entry, `btw` for a promoted `/btw` answer, and RPC `branch` or
  // `ctx.branch()`. omp 19.2 to 19.4.8 did the same for a desk rewind (Esc
  // Esc, `/branch`, `/rewind`, a turn's Edit and Retry); since 19.4.9 those
  // move the branch in place (`session_tree`, below). Each time this process
  // goes on in the new session and leaves the old one stored, so every
  // reason is followed. Its header names the old session by file path in
  // `parentSession`, which links a late check too.
  //
  // The new hello names the id the session moved from, so the phone moves its
  // open view there instead of showing the session as ended. A failure is
  // logged, never left as an unhandled rejection that could take down the omp
  // session.
  const follow =
    (run: (ctx: ExtensionContext, movedFrom?: string) => Promise<void>) =>
    (ctx: ExtensionContext, branched = false): void => {
      if (!switched(ctx)) return;
      const header = ctx.sessionManager.getHeader();
      const from = header?.continuationOf ?? header?.parentSession;
      const moved =
        branched ||
        (from !== undefined && (from === attachedId || from === attachedFile));
      run(ctx, moved ? attachedId : undefined).catch(() =>
        diagnostic({
          event: "bridge_operation_failed",
          code: "callback-failed",
        }),
      );
    };
  /**
   * Follow the moves omp raises no extension event for, as the session core
   * reports them: `/move` or `omp mv` gives the session another folder under
   * the same id, and a move off a file another live omp holds gives it a new
   * id (`run`, {@link follow}'s, which else waits for the next message).
   */
  const followMoves = (run: (ctx: ExtensionContext) => void): void => {
    core.onState(
      guard((state) => {
        const now = announced;
        if (!now || !bridge || attachedId === undefined) return;
        if (state.sessionId !== attachedId) {
          // Any other change of session raises its own event.
          const header = now.ctx.sessionManager.getHeader();
          if (header?.continuationOf === attachedId) run(now.ctx);
          return;
        }
        if (state.cwd === now.meta.cwd) return;
        const { repo: _repo, worktree: _worktree, ...kept } = now.meta;
        const meta = { ...kept, ...folderMeta(state.cwd) };
        announced = { ctx: now.ctx, meta };
        bridge.relocate(meta);
        // The project's own commands are the new folder's.
        publishCommands(bridge, now.ctx);
      }),
    );
  };

  // Hosts before 2026-12-04 spawned IPC-feed sessions with omp's approval off
  // (`--approval-mode yolo`) and the bridge's own gate on through this flag.
  // omp's `/restart`, `/fork` and resume reports replay a launch's flags, and
  // omp refuses a flag no extension registers, so it is still accepted. Such
  // a relaunch has no approval left, so it fails closed: every tool call is
  // refused. Remove this once no session launched before 2026-12-04 can be
  // restarted.
  const LEGACY_APPROVAL_FLAG = "omp-remote-approval";
  pi.registerFlag(LEGACY_APPROVAL_FLAG, {
    type: "string",
    description: "Retired. A session launched with it runs no tools",
  });
  pi.on("tool_call", (event) => {
    const legacy = pi.getFlag(LEGACY_APPROVAL_FLAG);
    if (legacy === undefined || legacy === "yolo") return undefined;
    return {
      block: true,
      reason: `omp-remote: ${event.toolName} blocked. This session was launched with the retired --${LEGACY_APPROVAL_FLAG} flag and runs with omp's tool approval off. Ask the user to start a new session.`,
    };
  });

  // omp's built-in modes, in both modes: each change and goal update goes to
  // the phone, and omp going idle retries a switch it refused as busy. The
  // mode control's methods never reject.
  pi.on("mode_changed", () => {
    void modeControl?.publish();
    void modeControl?.retry();
  });
  pi.on("goal_updated", ({ goal }) => {
    void modeControl?.goalUpdated(
      goal
        ? {
            objective: goal.objective,
            tokensUsed: goal.tokensUsed,
            timeUsedSeconds: goal.timeUsedSeconds,
          }
        : undefined,
    );
  });
  /** How many entries the session held when omp began the move it is making. */
  let entriesBeforeMove: number | undefined;
  pi.on("session_before_tree", (_event, ctx) => {
    entriesBeforeMove = ctx.sessionManager.getEntries().length;
    return rewind?.beforeTree();
  });
  pi.on(
    "agent_end",
    guard(() => {
      void modeControl?.retry();
      withdrawn.look();
    }),
  );
  pi.on("session_compact", () => void modeControl?.retry());
  pi.on("before_agent_start", ({ systemPrompt }, ctx) => {
    const guided = withEmbedGuide(systemPrompt, ctx);
    return guided && { systemPrompt: guided };
  });

  if (collab) {
    diagnostic({
      event: "bridge_mode_selected",
      mode: "collab-prompt-control",
    });
    // Collab owns the transcript, but it carries no async-job snapshot:
    // publish it here.
    const attachCollab = (
      ctx: ExtensionContext,
      movedFrom?: string,
    ): Promise<void> =>
      attach(
        ctx,
        "prompt-control",
        (next) => {
          wirePromptAndResources(next, ctx);
          wireControls(next, ctx, () => publishCatalog(ctx));
          wireCompact(
            next,
            (instructions) => ctx.compact(instructions),
            diagnostic,
          );
        },
        () => {
          publishCatalog(ctx, true);
          publishJobs(ctx);
        },
        movedFrom,
      );
    pi.on("session_start", (_e, ctx) => attachCollab(ctx));
    pi.on("session_switch", async (_e, ctx) => {
      if (switched(ctx)) await attachCollab(ctx);
    });
    const followCollab = follow(attachCollab);
    followMoves(followCollab);
    pi.on(
      "session_branch",
      guard((_event: unknown, ctx: ExtensionContext) =>
        followCollab(ctx, true),
      ),
    );
    // The room tells its guests of a move within the session tree only with
    // the next entry, so the bridge tells the host-agent now.
    pi.on(
      "session_tree",
      guard((_event: SessionTreeEvent, ctx: ExtensionContext) => {
        if (!switched(ctx))
          bridge?.emitBranchLeaf(branchLeaf(ctx.sessionManager));
      }),
    );
    pi.on(
      "agent_start",
      guard((_event: unknown, ctx: ExtensionContext) => {
        followCollab(ctx);
        bridge?.reportModelExecutionStarted();
        publishCatalog(ctx);
        publishJobs(ctx);
      }),
    );
    pi.on(
      "message_start",
      guard((_event: unknown, ctx: ExtensionContext) => followCollab(ctx)),
    );
    pi.on(
      "turn_end",
      guard((_event: unknown, ctx: ExtensionContext) => {
        followCollab(ctx);
        publishJobs(ctx);
      }),
    );
    pi.on("agent_end", (_event: unknown, ctx) => publishJobs(ctx));
    pi.on("session_shutdown", guard(detach));
    return;
  }

  diagnostic({ event: "bridge_mode_selected", mode: "ipc-feed" });

  // omp's own tool approvals (19.4.3+) on the phone (tool-approvals.ts). Only
  // the IPC feed asks: under Collab omp mirrors its dialog to the room.
  const toolApprovals = new ToolApprovalRelay(() =>
    diagnostic({ event: "bridge_operation_failed", code: "callback-failed" }),
  );
  // Approvals omp opened before this bridge attached (omp before 19.4.3 has
  // no `getPendingToolApprovals`).
  const askPendingApprovals = guard(
    (next: SessionBridge, ctx: ExtensionContext) => {
      for (const approval of ctx.getPendingToolApprovals?.() ?? [])
        toolApprovals.ask(approval, next, ctx);
    },
  );

  const attachFeed = (
    ctx: ExtensionContext,
    movedFrom?: string,
  ): Promise<void> =>
    attach(
      ctx,
      undefined,
      (next) => {
        wirePromptAndResources(next, ctx);
        next.onInterrupt(guard(() => ctx.abort()));
        wireControls(next, ctx, () => {
          publishState(ctx);
          publishCatalog(ctx);
        });
        wireCompact(
          next,
          async (instructions) => {
            compacting = true;
            publishState(ctx);
            try {
              await ctx.compact(instructions);
            } finally {
              compacting = false;
              publishState(ctx);
            }
          },
          diagnostic,
        );
        // A rename at the desk (`/rename`) raises no extension event, but
        // omp's session manager reports it: the phone's title follows at once.
        const manager: object = ctx.sessionManager;
        if (reportsRenames(manager))
          unwatchName = manager.onSessionNameChanged(() => publishState(ctx));
        askPendingApprovals(next, ctx);
      },
      () => {
        publishState(ctx);
        publishJobs(ctx);
        publishCatalog(ctx, true);
      },
      movedFrom,
    );
  pi.on("session_start", (_e, ctx) => attachFeed(ctx));
  pi.on("session_switch", async (_e, ctx) => {
    if (switched(ctx)) await attachFeed(ctx);
  });
  const followFeed = follow(attachFeed);
  followMoves(followFeed);
  pi.on(
    "session_branch",
    guard((_event: unknown, ctx: ExtensionContext) => followFeed(ctx, true)),
  );
  // omp 19.4.9+ moves the active branch in place for a desk rewind (Esc Esc,
  // `/branch`, `/rewind`), `/tree` and a turn's Edit and Retry: same id, same
  // file, the old path kept as a branch. The phone drops the rows only the
  // old path held, as the desk does, and gets the rows only the new one holds.
  pi.on(
    "session_tree",
    guard((event: SessionTreeEvent, ctx: ExtensionContext) => {
      if (!bridge || switched(ctx) || attachedId === undefined) return;
      const manager = ctx.sessionManager;
      const { dropped, added } = branchMove(
        attachedId,
        branchLeft(manager, event, entriesBeforeMove),
        manager.getBranch(),
      );
      entriesBeforeMove = undefined;
      for (const key of dropped) rewound.add(key);
      for (const row of added) rewound.delete(transcriptRowKey(row));
      // The oldest go first past the frame's cap; a phone holds far fewer.
      for (const key of rewound) {
        if (rewound.size <= REWOUND_KEYS_MAX) break;
        rewound.delete(key);
      }
      if (dropped.length > 0)
        bridge.emitTranscriptRewound(dropped.slice(-REWOUND_KEYS_MAX));
      // A phone skips the end of a call it does not hold while older rows are
      // still to come: each call starts here first.
      bridge.emitRows(
        added.flatMap((row) =>
          row.t === "tool" && row.phase === "end"
            ? [{ ...row, phase: "start" as const, status: "running" }, row]
            : [row],
        ),
      );
    }),
  );
  pi.on(
    "message_start",
    guard((_event: unknown, ctx: ExtensionContext) => followFeed(ctx)),
  );

  // Shadow the built-in `ask`: when the agent asks the user something, race the desk
  // terminal (native `ask` via `ctx.invokeTool`) against the phone (a sealed `interaction`
  // frame). First answer wins; an unanswered question blocks the tool indefinitely —
  // exactly what lets a phone answer hours later. Registering it never removes local
  // answering, so a desk user is unaffected.
  const askTool: ToolDefinition & { lenientArgValidation: boolean } = {
    name: "ask",
    label: "Ask",
    description: ASK_DESCRIPTION,
    parameters: ASK_PARAMETERS,
    approval: "read",
    loadMode: "essential",
    // As omp's own `ask`: a call that fails the schema still reaches `execute`
    // with its raw arguments, so a bare string or a legacy `questions` list asks.
    lenientArgValidation: true,
    execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
      const active = bridge;
      const native = ctx.invokeTool?.bind(ctx);
      // Forwarded unchanged: native `ask` reads `html`, a bare string or a
      // legacy `questions` list itself; `invokeTool` merely types it a record.
      const raw = params as Record<string, unknown>;
      return shadowAsk({
        id: `ask-${randomUUID()}`,
        toolCallId,
        params,
        cwd: ctx.cwd,
        raiser: active,
        invokeLocal: native
          ? (childSignal) => native(raw, { signal: childSignal })
          : undefined,
        signal,
      });
    },
  };
  pi.registerTool(askTool);

  // omp gives a message no id, but every event for one message shares its
  // `timestamp`: role + timestamp key its row (`FeedMsgIds`), the same keys the
  // history re-send uses, and a later message with the same millisecond gets
  // its own row. `streamed` is the reply row last sent and its text.
  const feedIds = new FeedMsgIds();
  let streamed: { msgId: string; text: string } | undefined;
  const sendFailure = (): void => {
    const row = failed.take();
    if (row !== undefined)
      bridge?.emitMsg({
        phase: "end",
        msgId: row.msgId,
        role: "system",
        kind: row.kind,
        text: row.text,
      });
  };
  // An image's init and chunks, or its init and the error the phone shows in
  // its place.
  const sendImage = (transfer: MediaTransfer | undefined): void => {
    if (!transfer) return;
    bridge?.emitMediaInit(transfer.init);
    if (!transfer.ok)
      bridge?.emitMediaError(transfer.init.mediaId, transfer.code);
    else for (const chunk of transfer.chunks) bridge?.emitMediaChunk(chunk);
  };
  // The images in `content` from the `from`-th on, under `anchor`. Returns how
  // many `content` holds.
  const sendImages = (
    content: unknown,
    anchor: MediaInitFrame["anchor"],
    from = 0,
    name?: string,
  ): number => {
    const key = anchor.kind === "tool" ? anchor.callId : anchor.msgId;
    const images = imageBlocks(content);
    for (let i = from; i < images.length; i++) {
      const image = images[i];
      if (!image) continue;
      sendImage(mediaTransfer(`${key}:${i}`, anchor, image, name));
    }
    return images.length;
  };
  pi.on(
    "message_update",
    guard((event: MessageUpdateEvent) => {
      const message = event.message;
      if (message.role !== "assistant") return;
      const text = textOf(message.content);
      // omp's trailing snapshot after `message_end` repeats the ended reply.
      if (feedIds.repeatsEnded("assistant", message.timestamp, text)) return;
      failed.resumed();
      const msgId = feedIds.id("assistant", message.timestamp);
      // Thinking and tool-call deltas leave the text empty or unchanged; a
      // frame for each would only churn the sealed channel and the phone.
      const unchanged = streamed?.msgId === msgId && streamed.text === text;
      if (text !== "" && !unchanged) {
        const phase = streamed?.msgId === msgId ? "update" : "start";
        streamed = { msgId, text };
        bridge?.emitMsg({ phase, msgId, role: "assistant", text });
      }
      const count = sendImages(
        message.content,
        { kind: "message", msgId },
        mediaEmitted.get(msgId) ?? 0,
      );
      if (count > 0) mediaEmitted.set(msgId, count);
    }),
  );

  // A reply's last snapshot finishes its row, so the phone stops showing it as
  // streaming; one that streamed no text (tool calls only) has no row. omp
  // streams no update for a user message: it starts and ends it once the
  // message enters the conversation (at once when idle, a steer at the next
  // step boundary, a follow-up when its turn begins). Echo it then, so the
  // phone confirms its send and shows prompts typed at the desk, with the
  // photos sent along in its bubble. A skill the user ran (omp's `skill-prompt`
  // custom message, whose content is the whole skill) shows as what they typed;
  // a request a `/btw` side answer passed on (omp 19.8.2+ `btw-inject`), as
  // its text labelled as one (`userCustomRow`); the results of background jobs
  // that ended, as a notice that says how (`jobsNotice`).
  pi.on(
    "message_end",
    guard((event: MessageEndEvent, ctx: ExtensionContext) => {
      const message = event.message;
      if (message.role === "assistant") {
        const text = textOf(message.content);
        const msgId = feedIds.end("assistant", message.timestamp, text);
        failed.ended(msgId, message, message.timestamp);
        if (text !== "" || streamed?.msgId === msgId)
          bridge?.emitMsg({ phase: "end", msgId, role: "assistant", text });
        // The image files the reply embeds, read now that its text is whole.
        const files = replyImages(ctx.cwd, text);
        for (const [i, { src, image }] of files.entries())
          sendImage(
            mediaTransfer(
              `${msgId}:src${i}`,
              { kind: "message", msgId },
              image,
              image.name,
              src,
            ),
          );
        return;
      }
      if (message.role !== "user" && message.role !== "custom") return;
      const notice =
        message.role === "custom" ? jobsNotice(message) : undefined;
      if (notice !== undefined) {
        bridge?.emitMsg({
          phase: "end",
          msgId: feedIds.end("system", message.timestamp, notice.text),
          role: "system",
          ...notice,
        });
        return;
      }
      const row = userRow(message);
      if (row === undefined) return;
      const msgId = feedIds.end("user", message.timestamp, row.text);
      // A queued prompt starts right after the turn before it failed.
      sendFailure();
      bridge?.emitMsg({ phase: "end", msgId, role: "user", ...row });
      sendImages(message.content, { kind: "message", msgId });
    }),
  );

  // A card per tool call (`ask` shows as a question while open, then as a card
  // of the question and its answer), named, titled
  // and described by its start, the one event with the call's args; its end
  // adds the head of the output and sends the images the call returned.
  // omp 19.6.1 has no `out://` reply channel any more: a live call is always
  // a card (a stored transcript's replies come back as prose, `history.ts`).
  pi.on(
    "tool_execution_start",
    guard((event: ToolExecutionStartEvent) => {
      if (event.toolName === "ask") {
        // The question shows as an interaction; the card comes at its end.
        askArgs.set(event.toolCallId, event.args);
        return;
      }
      const card = describeToolCall(event.toolName, event.args, event.intent);
      toolCards.set(event.toolCallId, card);
      bridge?.emitTool({
        phase: "start",
        callId: event.toolCallId,
        name: card.name,
        status: "running",
        title: card.title,
        preview: card.argument,
      });
    }),
  );
  pi.on(
    "tool_execution_end",
    guard((event: ToolExecutionEndEvent) => {
      if (event.toolName === "ask") {
        const card = askResultCard(askArgs.get(event.toolCallId), event.result);
        askArgs.delete(event.toolCallId);
        bridge?.emitTool({
          phase: "end",
          callId: event.toolCallId,
          name: "ask",
          status: event.isError ? "error" : "done",
          title: card.title,
          preview: card.preview,
        });
        return;
      }
      const { toolCallId: callId, result } = event;
      const card = toolCards.get(callId);
      toolCards.delete(callId);
      const running = jobState(result) === "running";
      const shown = (running && settledEarly.get(callId)) || result;
      settledEarly.delete(callId);
      // Its job runs on: the update below ends the card.
      if (card && running && shown === result) detachedCards.set(callId, card);
      bridge?.emitTool({
        phase: "end",
        callId,
        name: card?.name ?? event.toolName,
        status: toolEndStatus(shown, event.isError),
        title: card?.title ?? "",
        preview: toolPreview(card, shown),
      });
      // An image read from a file is named after it (a selector cut off).
      const file = card?.file.split(/[\\/]/).pop()?.split(":")[0];
      sendImages(
        typeof result === "object" && result !== null && "content" in result
          ? result.content
          : undefined,
        { kind: "tool", callId },
        0,
        file,
      );
    }),
  );

  // A call's updates go unsent while it runs. After its end they are those of
  // the background job it left, and the one the job settled in ends the card;
  // a job that settles sooner ends it with the call.
  pi.on(
    "tool_execution_update",
    guard((event: ToolExecutionUpdateEvent) => {
      const { toolCallId: callId, partialResult } = event;
      const card = detachedCards.get(callId);
      const state = jobState(partialResult);
      if (state === undefined || state === "running") return;
      if (toolCards.has(callId)) settledEarly.set(callId, partialResult);
      if (!card) return;
      detachedCards.delete(callId);
      bridge?.emitTool({
        phase: "end",
        callId,
        name: card.name,
        status: JOB_STATUS[state] ?? "done",
        title: card.title,
        preview: toolPreview(card, partialResult),
      });
    }),
  );

  // "Needs input" attention: the agent loop settled idle awaiting
  // the user, or a tool waits on approval. Emitting an attention frame drives
  // the phone badge (sealed) and a sealed push notice (via the host-agent uplink).
  // `willContinue` guards against pinging mid auto-retry/continuation. omp also
  // sets it while a session waits only on a background job: that session sends
  // no "idle" push on purpose (user, 2026-12-23).
  pi.on(
    "agent_start",
    guard((_event: unknown, ctx) => {
      followFeed(ctx);
      bridge?.reportModelExecutionStarted();
      // The wait is over: the failed request goes out now.
      if (retry) retry = { reason: retry.reason };
      publishState(ctx);
      publishJobs(ctx);
      publishCatalog(ctx);
    }),
  );
  const follows = (change: () => void) =>
    guard((_event: unknown, ctx: ExtensionContext) => {
      change();
      publishState(ctx);
    });
  pi.on(
    "auto_compaction_start",
    follows(() => {
      compacting = true;
    }),
  );
  pi.on(
    "auto_compaction_end",
    follows(() => {
      compacting = false;
    }),
  );
  pi.on(
    "auto_retry_start",
    guard((event: AutoRetryStartEvent, ctx: ExtensionContext) => {
      retry = {
        reason: turnErrorTitle(event.errorMessage),
        until: Math.round(Date.now() + event.delayMs),
      };
      failed.retryStarted();
      publishState(ctx);
    }),
  );
  pi.on(
    "auto_retry_end",
    guard((event: AutoRetryEndEvent, ctx: ExtensionContext) => {
      retry = undefined;
      failed.retryEnded(event.success, event.finalError);
      publishState(ctx);
    }),
  );
  pi.on("turn_start", (_event: unknown, ctx) => {
    // The model runs again: a compaction whose end got lost is over.
    compacting = false;
    publishState(ctx);
    publishJobs(ctx);
    publishCatalog(ctx);
  });
  pi.on("turn_end", (_event: unknown, ctx) => {
    followFeed(ctx);
    publishState(ctx);
    publishJobs(ctx);
    publishCatalog(ctx);
  });
  // The cleared context leaves the footer's context use near zero.
  pi.on("session_clear", (_event: unknown, ctx) => publishState(ctx));

  pi.on(
    "agent_end",
    guard((event: unknown, ctx) => {
      const ev = event as {
        willContinue?: boolean;
        awaitingAsyncWork?: boolean;
      };
      if (!ev.willContinue) retry = undefined;
      if (!ev.willContinue || ev.awaitingAsyncWork) sendFailure();
      publishState(ctx);
      publishJobs(ctx);
      if (!ev.willContinue) bridge?.emitAttention("idle");
    }),
  );
  // A tool waits on omp's approval. One the phone may answer (omp 19.4.3+)
  // gets the approval card, which also drives the phone's badge and push; one
  // only the desk can answer (or an older omp's) gets the attention alone.
  pi.on(
    "tool_approval_requested",
    guard((event: ToolApprovalRequestedEvent, ctx: ExtensionContext) => {
      if (!bridge) return;
      if (event.answerable) toolApprovals.ask(event, bridge, ctx);
      else bridge.emitAttention("approval");
    }),
  );
  // Answered at the desk or on the phone, or aborted: withdraw the card.
  pi.on(
    "tool_approval_resolved",
    guard((event: ToolApprovalResolvedEvent) =>
      toolApprovals.resolved(event.approvalId),
    ),
  );

  pi.on("session_shutdown", guard(detach));
}
