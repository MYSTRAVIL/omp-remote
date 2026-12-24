import type { AgentRow, JobRow } from "@omp-remote/protocol";
import type {
  TodoPhase,
  TranscriptEntry,
  TranscriptState,
} from "../../core/transcript";
import type { ControlHandlers } from "../handlers";
import type { AgentViewState } from "./agent-view.svelte";

/** One piece of work still running: an async job, a subagent, or a `task`
 *  call the agent is waiting on (a synchronous subagent its host does not
 *  list as an agent). */
export interface RunningWork {
  /** Stable per job, subagent or call: `job:<id>`, `agent:<id>` or `tool:<callId>`. */
  key: string;
  label: string;
  type: string;
  /** Host epoch ms it started; undefined when the host does not say. */
  startMs: number | undefined;
  /** What a subagent is doing now (its current tool or intent), when its host says. */
  activity?: string;
  /** An async job's id (`JobRow.id`): the host can stop it (`cancelJob`). */
  jobId?: string;
  /** A subagent's id: its tile opens the agents view. */
  agentId?: string;
}

/**
 * What a session runs now; an ended session runs nothing. A key the host
 * repeats shows once. A host that lists the session's agents names each
 * running subagent; then the `task` calls and `task` jobs that started them
 * are the same work and do not show again. Until it lists one (an older
 * host, or a call it has not reported yet), the call or job stands for it.
 * `activityOf` says what a subagent does (`agentActivityText`).
 */
export function runningWork(
  jobs: readonly JobRow[],
  entries: readonly TranscriptEntry[],
  agents: readonly AgentRow[] | undefined,
  ended: boolean,
  activityOf: (agent: AgentRow) => string | undefined = (agent) =>
    agent.activity,
): RunningWork[] {
  if (ended) return [];
  const items = new Map<string, RunningWork>();
  const subs = (agents ?? []).filter(
    (a) => a.kind === "sub" && a.status === "running",
  );
  const folded = subs.length > 0;
  for (const agent of subs) {
    const key = `agent:${agent.id}`;
    const activity = activityOf(agent);
    if (!items.has(key))
      items.set(key, {
        key,
        label: agent.name,
        type: "subagent",
        startMs: agent.createdAt,
        ...(activity ? { activity } : {}),
        agentId: agent.id,
      });
  }
  for (const job of jobs) {
    if (folded && job.type === "task") continue;
    const key = `job:${job.id}`;
    if (!items.has(key))
      items.set(key, {
        key,
        label: job.label || job.type,
        type: job.type,
        startMs: job.startMs,
        jobId: job.id,
      });
  }
  if (!folded)
    for (const entry of entries) {
      if (entry.kind !== "tool" || entry.name !== "task" || entry.done)
        continue;
      const key = `tool:${entry.callId}`;
      if (!items.has(key))
        items.set(key, {
          key,
          label: entry.title || "Subagent",
          type: "task",
          startMs: undefined,
        });
    }
  return [...items.values()];
}

/** How a piece of work ended. */
export type WorkOutcome = "done" | "failed" | "stopped";

/**
 * How the work of tile `key` ended, as far as its host said: a job by its
 * last `JobsFrame.ended` entry, a subagent by its row. `stopped` holds the
 * jobs this phone asked to stop, for a host that lists no ended ones.
 */
export function workOutcome(
  key: string,
  transcript: TranscriptState | undefined,
  stopped: ReadonlySet<string>,
): WorkOutcome {
  if (key.startsWith("agent:")) {
    const id = key.slice("agent:".length);
    const agent = transcript?.agents?.find((row) => row.id === id);
    if (agent?.outcome === "failed") return "failed";
    return agent?.outcome === "aborted" || agent?.status === "aborted"
      ? "stopped"
      : "done";
  }
  if (!key.startsWith("job:")) return "done";
  const id = key.slice("job:".length);
  const status = transcript?.jobs?.ended?.findLast(
    (job) => job.id === id,
  )?.status;
  if (status === "failed") return "failed";
  if (status === "cancelled") return "stopped";
  return status === undefined && stopped.has(id) ? "stopped" : "done";
}

/** A strip tile: work running now, or finished a moment ago. */
export interface WorkTile extends RunningWork {
  /** Set once it left the running work: how it ended, and this phone's clock then. */
  finished?: { outcome: WorkOutcome; at: number };
}

/** How long a finished tile stays, marked with its end, before it fades out. */
export const DONE_LINGER_MS = 1_500;
/** How long its fade may take (Hardpoint's `--dur-expand` is shorter): then it goes. */
export const DONE_FADE_MS = 200;

/** Where a tile is in its life at `now`. */
export function tilePhase(
  tile: WorkTile,
  now: number,
): "running" | "done" | "fading" | "gone" {
  if (tile.finished === undefined) return "running";
  const age = now - tile.finished.at;
  if (age < DONE_LINGER_MS) return "done";
  return age < DONE_LINGER_MS + DONE_FADE_MS ? "fading" : "gone";
}

/**
 * The strip's tiles over time: work that leaves the running list stays a
 * moment, marked done, failed or stopped, then fades and goes, so a finished
 * row never just vanishes. Work that runs again runs again. Pure but for its
 * memory of the last tiles; `now` is the caller's clock.
 */
export class WorkTiles {
  #tiles: WorkTile[] = [];

  /** The tiles for `running` at `now`: those, in order, then the finished
   *  ones still lingering. `outcome` says how a finished one ended; its host
   *  may say so only after it left, so a lingering one is asked again. */
  update(
    running: readonly RunningWork[],
    now: number,
    outcome: (key: string) => WorkOutcome = () => "done",
  ): WorkTile[] {
    const live = new Set(running.map((item) => item.key));
    const finished: WorkTile[] = [];
    for (const tile of this.#tiles) {
      if (live.has(tile.key)) continue;
      const at = tile.finished?.at ?? now;
      const kept: WorkTile =
        tile.finished === undefined || tile.finished.outcome === "done"
          ? { ...tile, finished: { outcome: outcome(tile.key), at } }
          : tile;
      if (tilePhase(kept, now) !== "gone") finished.push(kept);
    }
    this.#tiles = [...running, ...finished];
    return this.#tiles;
  }

  /** Ms until a lingering tile next changes phase; undefined while none lingers. */
  nextChange(now: number): number | undefined {
    let next: number | undefined;
    for (const tile of this.#tiles) {
      if (tile.finished === undefined) continue;
      const age = now - tile.finished.at;
      const at =
        age < DONE_LINGER_MS
          ? DONE_LINGER_MS - age
          : DONE_LINGER_MS + DONE_FADE_MS - age;
      const wait = Math.max(0, at);
      next = next === undefined ? wait : Math.min(next, wait);
    }
    return next;
  }
}

/** A todo list's progress: tasks done of those still meant to be done, and
 *  the text of the one in progress. Undefined for a list with no tasks. */
export interface TodoProgress {
  done: number;
  total: number;
  current?: string;
}

/**
 * The progress the strip shows for `phases`. An abandoned task is no longer
 * part of the work, so it counts in neither number; the first task in
 * progress is the current one.
 */
export function todoProgress(
  phases: readonly TodoPhase[] | undefined,
): TodoProgress | undefined {
  let tasks = 0;
  let done = 0;
  let total = 0;
  let current: string | undefined;
  for (const phase of phases ?? [])
    for (const task of phase.tasks) {
      tasks += 1;
      if (task.status === "abandoned") continue;
      total += 1;
      if (task.status === "completed") done += 1;
      if (task.status === "in_progress" && current === undefined)
        current = task.content;
    }
  if (tasks === 0) return undefined;
  return current === undefined ? { done, total } : { done, total, current };
}

/** One agent in the tree, and how deep it sits under the session's roots. */
export interface AgentTreeRow {
  agent: AgentRow;
  depth: number;
}

/**
 * The session's agents as a tree, flattened in reading order: each root (the
 * main agent, or one whose parent is not listed), then its children by when
 * they started, depth first. An agent listed as its own ancestor is cut off
 * where the loop would close, so every agent shows once.
 */
export function agentTree(agents: readonly AgentRow[]): AgentTreeRow[] {
  const ids = new Set(agents.map((a) => a.id));
  const children = new Map<string | undefined, AgentRow[]>();
  for (const agent of agents) {
    const parent =
      agent.parentId !== undefined &&
      agent.parentId !== agent.id &&
      ids.has(agent.parentId)
        ? agent.parentId
        : undefined;
    const list = children.get(parent) ?? [];
    list.push(agent);
    children.set(parent, list);
  }
  const byStart = (a: AgentRow, b: AgentRow): number =>
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const rows: AgentTreeRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | undefined, depth: number): void => {
    for (const agent of [...(children.get(parent) ?? [])].sort(byStart)) {
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      rows.push({ agent, depth });
      walk(agent.id, depth + 1);
    }
  };
  walk(undefined, 0);
  // Agents only reachable through a loop of parents: shown as roots.
  for (const agent of [...agents].sort(byStart))
    if (!seen.has(agent.id)) {
      seen.add(agent.id);
      rows.push({ agent, depth: 0 });
      walk(agent.id, 1);
    }
  return rows;
}

/** How an agent's status reads: by how its last run ended, where that did not
 *  complete, since omp then calls it `idle` or `parked` too. */
export function agentStatusText({
  status,
  outcome,
}: Pick<AgentRow, "status" | "outcome">): string {
  if (status !== "running" && outcome !== undefined)
    return outcome === "failed" ? "Failed" : "Stopped";
  switch (status) {
    case "running":
      return "Running";
    case "idle":
      return "Done";
    case "parked":
      return "Parked";
    case "aborted":
      return "Stopped";
    default:
      return status;
  }
}

const SECOND = 1000;

/** "8s", "3m 05s", "1h 02m": how long something has been running. */
export function elapsedText(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / SECOND);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** Props of `JobsStrip.svelte`. */
export interface JobsStripProps {
  /** The session as drawn: its jobs, task calls, agents and todo list. */
  transcript: TranscriptState | undefined;
  /** The session has ended: the strip shows nothing. */
  ended: boolean;
  /** A turn is running: once shown, the strip keeps its place until it ends. */
  turn: boolean;
  /** False while the view is hidden: elapsed times stop ticking and the
   *  strip's views close. */
  visible: boolean;
  /** Where a subagent picked in the agent tree shows its transcript. */
  agentView: AgentViewState;
  sessionId: string;
  /** What the session's bridge handles (`SessionMeta.controls`): a running
   *  job shows Cancel when this lists `cancelJob`. */
  controls: ReadonlySet<string>;
  handlers: Pick<ControlHandlers, "onOverlay" | "onCancelJob" | "appearance">;
}
