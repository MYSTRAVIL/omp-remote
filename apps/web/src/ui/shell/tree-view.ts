import type { PendingClock, PendingSchedule } from "@mystravil/hardpoint";
import type { ProjectIcon, SessionMeta } from "@omp-remote/protocol";
import type { Activity } from "../../core/omp-orbs";
import type { SessionPulse } from "../../core/session-activity";
import {
  type MachineNode,
  type ProjectNode,
  filterTree,
  liveSessionCount,
  sessionGroup,
} from "../../core/session-tree";
import { timeAgo } from "../../core/time-format";

/** The rail shows its filter box once more sessions than this are listed. */
export const FILTER_MIN_SESSIONS = 8;

/** Under an "Unreachable" row: the host knows the session runs but cannot stream it. */
export const UNREACHABLE_HINT =
  "Not reachable from here. Restart that omp session, or run /collab in it.";

/** What a resting row's pulse means, in words beside its model. */
const PULSE_LABEL: Record<SessionPulse, string> = {
  done: "Finished",
  question: "Needs your answer",
  desk: "Waiting at the desk",
  error: "Error",
};

/**
 * `SessionTree`'s props: the rail's machines, projects and sessions. Only
 * machines with a session to show are listed (an offline one keeps its
 * place), and above them each machine this phone has to pair with again.
 */
export interface SessionTreeProps {
  /**
   * The tree as `AppStore.tree()` builds it, a new array per store change:
   * every change reads `sessionPulse` and `orbState` again for each row.
   */
  tree: readonly MachineNode[];
  /** No live data yet this load: an empty tree means "wait", not "pair". */
  connecting: boolean;
  /** The session open beside the rail; its row is `aria-current="page"`. */
  selectedId: string | undefined;
  /** A resting session's pulse (done, waiting on you, error), or null. */
  sessionPulse(sessionId: string): SessionPulse | null;
  /** The orb a session's row shows, or null for none. */
  orbState(sessionId: string): Activity | null;
  /** What holds a session while no pulse shows, in a word or two (it
   *  compacts, waits to retry, is dialled again; `sessionRowText`). */
  sessionNote?: ((session: SessionMeta) => string | undefined) | undefined;
  /** When this browser last saw a machine online (epoch ms); an offline machine says it. */
  machineLastSeen?(machineId: string): number | undefined;
  /** The icon of the project a machine lists under `name`; undefined for none. */
  projectIcon?(machineId: string, name: string): ProjectIcon | undefined;
  /** A row was tapped: open its session. */
  onselect(sessionId: string): void;
  /**
   * A project heading's + was tapped: New session on that machine, in the
   * project's own directory, or with the project list open when the machine
   * did not name one (`root` undefined).
   */
  onnewsession(machineId: string, root: string | undefined): void;
  /** Pair a machine, or pair with one again: open Settings at pairing. */
  onpair(): void;
  /**
   * The rail's first-load entrance is over: the first render that lists
   * machines staggered its headings and rows in (expressive tier) and they
   * have settled, or that render came in the quiet tier. Called once.
   */
  onentered?(): void;
  /** Times the wait lines and "Updating…" (`ControlHandlers.schedule`); the window's timer when undefined. */
  schedule?: PendingSchedule | undefined;
  /** The clock `schedule` runs on (`ControlHandlers.now`). */
  now?: PendingClock | undefined;
}

/** What `railView` reads from the props. */
export type RailSource = Pick<
  SessionTreeProps,
  | "tree"
  | "connecting"
  | "selectedId"
  | "sessionPulse"
  | "orbState"
  | "sessionNote"
  | "machineLastSeen"
  | "projectIcon"
>;

/** One session row as the rail draws it. */
export interface RowView {
  readonly id: string;
  readonly title: string;
  /** The worktree chip; undefined outside a worktree. */
  readonly worktree: string | undefined;
  /** The line under the title: the model, or where the row comes from. */
  readonly meta: string;
  /** The row's state in words; empty for none. */
  readonly status: string;
  /** `status` says what the pulse's colour means, or what omp does on the
   *  session itself: it shows beside the model. Else it is read out beside
   *  the row, and shown there for an ended or unreachable one. */
  readonly statusInline: boolean;
  readonly pulse: SessionPulse | null;
  readonly orb: Activity | null;
  /** `status` says in words what the orb shows. */
  readonly orbSaid: boolean;
  readonly selected: boolean;
  readonly unreachable: boolean;
  readonly ended: boolean;
  /** Its omp died with its run open: its state reads as an error. */
  readonly unexpected: boolean;
  /** Show {@link UNREACHABLE_HINT} under the title. */
  readonly hint: boolean;
}

/** A machine's project group, or its pinned block. */
export interface ProjectView {
  /** {@link projectKey}, so a project named "Pinned" stays its own. */
  readonly key: string;
  readonly name: string;
  readonly pinned: boolean;
  /** Beside the name; undefined for none, and for the pinned block. */
  readonly icon: ProjectIcon | undefined;
  /** Where its + starts New session; see {@link ProjectNode.root}. Undefined
   *  for the pinned block, which has no +. */
  readonly root: string | undefined;
  readonly rows: readonly RowView[];
}

/** One listed machine. */
export interface MachineView {
  readonly machineId: string;
  readonly label: string;
  /** Live sessions listed: the heading's count, hidden at 0. */
  readonly total: number;
  /** Rows await a live snapshot. */
  readonly syncing: boolean;
  /** "Updating…" beside the count: syncing and not offline. */
  readonly updating: boolean;
  /** Just paired and not heard from yet: `updating` reads "Connecting…". */
  readonly connecting: boolean;
  /** "Offline", with when this browser last saw it; undefined while online
   *  or connecting. */
  readonly offline: string | undefined;
  readonly projects: readonly ProjectView[];
  /** "Recently ended", newest first; empty when none. */
  readonly ended: readonly RowView[];
  /** Whether "Recently ended" is unfolded. */
  readonly endedOpen: boolean;
}

/** What the rail says under the machines when it has nothing else to show. */
export type RailState =
  /** The filter text finds nothing. */
  | { readonly kind: "miss"; readonly query: string }
  /** No machine yet, and the first live list is on its way. */
  | { readonly kind: "connecting" }
  /** Nothing paired. */
  | { readonly kind: "pair" }
  /** Online machines, none with a session: `syncing` while a list is in doubt. */
  | { readonly kind: "idle"; readonly syncing: boolean };

export interface RailView {
  /** The filter box: shown for a long list, and while it holds text. */
  readonly showFilter: boolean;
  /** Machines this phone has to pair with again, for their notices. */
  readonly repairs: readonly { machineId: string; label: string }[];
  readonly machines: readonly MachineView[];
  readonly state: RailState | undefined;
}

/** A machine's project group's key: the pinned block's key no project's is. */
export function projectKey(project: ProjectNode): string {
  return project.pinned === true ? "pinned" : `project:${project.project}`;
}

/**
 * The rail for `source`, narrowed by the filter's trimmed `query`.
 * `endedOpen` holds the machines whose "Recently ended" the user unfolded;
 * `now` dates the ended rows and an offline machine's last sighting.
 */
export function railView(
  source: RailSource,
  query: string,
  endedOpen: ReadonlySet<string>,
  now: number,
): RailView {
  const { tree, selectedId } = source;
  const filtering = query !== "";
  const machines: MachineView[] = [];
  for (const machine of filtering ? filterTree(tree, query) : tree) {
    const total = liveSessionCount([machine]);
    const ended = machine.ended ?? [];
    // Nothing to open there: New session still lists the machine. An offline
    // machine keeps its place, so a paired desktop that is off is not gone.
    if (total === 0 && ended.length === 0 && machine.offline !== true) continue;
    const connecting = machine.connecting === true;
    const offline = machine.offline === true && !connecting;
    const syncing = machine.syncing === true;
    const seen = offline
      ? source.machineLastSeen?.(machine.machineId)
      : undefined;
    machines.push({
      machineId: machine.machineId,
      label: machine.label,
      total,
      syncing,
      // An offline machine is not about to report in, so it is not "updating".
      updating: syncing && !offline,
      connecting,
      offline: offline
        ? seen === undefined
          ? "Offline"
          : `Offline · ${timeAgo(seen, now)}`
        : undefined,
      projects: machine.projects.map((project) => {
        const pinned = project.pinned === true;
        return {
          key: projectKey(project),
          name: project.project,
          pinned,
          icon: pinned
            ? undefined
            : source.projectIcon?.(machine.machineId, project.project),
          root: project.root,
          rows: project.sessions.map((session) =>
            liveRow(source, session, pinned, offline),
          ),
        };
      }),
      ended: ended.map(({ session, endedAt, unexpected }) => ({
        ...rowBase(session, selectedId),
        meta: `${sessionGroup(session)} · ended ${timeAgo(endedAt, now)}`,
        status: unexpected ? "Cut off" : "Ended",
        statusInline: false,
        pulse: null,
        orb: null,
        orbSaid: false,
        unreachable: false,
        ended: true,
        unexpected: unexpected === true,
        hint: false,
      })),
      // Folded by default; open while it holds the open session or a filter hit.
      endedOpen:
        filtering ||
        endedOpen.has(machine.machineId) ||
        ended.some(({ session }) => session.id === selectedId),
    });
  }
  return {
    showFilter: filtering || liveSessionCount(tree) > FILTER_MIN_SESSIONS,
    repairs: tree
      .filter((machine) => machine.unpaired === true)
      .map(({ machineId, label }) => ({ machineId, label })),
    machines,
    state: railState(source, filtering ? query : undefined, machines.length),
  };
}

/**
 * No machine at all: connecting, or the pair empty state. Machines but no
 * row of an online one to list: one status line (an offline machine says so
 * under its own heading, and a machine to pair again in its notice). While
 * filtering, only a miss is said.
 */
function railState(
  { tree, connecting }: RailSource,
  query: string | undefined,
  listed: number,
): RailState | undefined {
  if (query !== undefined)
    return listed === 0 ? { kind: "miss", query } : undefined;
  if (tree.length === 0) return { kind: connecting ? "connecting" : "pair" };
  const online = tree.filter(
    (machine) => machine.offline !== true && machine.unpaired !== true,
  );
  if (
    online.length === 0 ||
    online.some((machine) =>
      machine.projects.some((project) => project.sessions.length > 0),
    )
  )
    return undefined;
  // Rows on their way are not "no sessions".
  return {
    kind: "idle",
    syncing: online.some((machine) => machine.syncing === true),
  };
}

/** What every row shows the same way, live or ended. */
function rowBase(
  session: SessionMeta,
  selectedId: string | undefined,
): Pick<RowView, "id" | "title" | "worktree" | "selected"> {
  return {
    id: session.id,
    title: session.title || "Untitled session",
    worktree: session.worktree,
    selected: session.id === selectedId,
  };
}

function liveRow(
  source: RailSource,
  session: SessionMeta,
  pinned: boolean,
  offline: boolean,
): RowView {
  const pulse = source.sessionPulse(session.id);
  // What waits on the user comes first.
  const word = pulse
    ? PULSE_LABEL[pulse]
    : (source.sessionNote?.(session) ?? "");
  const unreachable = session.reachable === false;
  const statusInline = word !== "" && !offline && !unreachable;
  return {
    ...rowBase(session, source.selectedId),
    // The pinned block has no project heading, so each row names its own.
    meta: pinned
      ? `${sessionGroup(session)} · ${session.model}`
      : session.model,
    status: offline ? "Offline" : unreachable ? "Unreachable" : word,
    statusInline,
    pulse,
    // Its last word is old while its machine is offline or dials it again.
    orb: offline || session.relinking ? null : source.orbState(session.id),
    // How a turn ended is not what the session does now.
    orbSaid: statusInline && pulse !== "done" && pulse !== "error",
    unreachable,
    ended: false,
    unexpected: false,
    // The hint says what to do; an offline machine has nothing to say yet.
    hint: unreachable && !offline,
  };
}
