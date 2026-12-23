import type { SessionBusy } from "@omp-remote/protocol";
import type { OrbState } from "thinking-orbs/engine";
import type { ConnectionStatus } from "../../core/connection-state";
import type { SessionPulse } from "../../core/session-activity";
import type { MachineNode } from "../../core/session-tree";
import type {
  AppStore,
  PendingSpawn,
  SpawnFailureCode,
} from "../../core/store";
import type { ControlHandlers } from "../handlers";
import type { UpdateReload } from "../notices/update-reload.svelte";
import type { Subscribable } from "../tracker.svelte";

/** What the workspace reads from the app's state. `AppStore` is one; a test may pass its own. */
export type WorkspaceStore = Pick<
  AppStore,
  | "tree"
  | "connecting"
  | "selectedSession"
  | "pendingSpawn"
  | "transcriptFor"
  | "transcriptKnown"
  | "pendingInteractions"
  | "catalogFor"
  | "sessionPref"
  | "heldPrompts"
>;

/** The new build waiting to load, as the rail offers it. `UpdateReload` is one. */
export type WorkspaceUpdate = Pick<UpdateReload, "waiting" | "reloadNow">;

/**
 * `WorkspaceShell.svelte`: the rail (brand, relay link, session tree, New
 * session, Usage, Settings, and "Update now" while a new build waits) beside
 * the open session, its pending start or the landing, in a Hardpoint
 * `ListDetail`. Below 900px one shows at a time: the detail while a session
 * is open or starting, else the rail. Opening and leaving a session go
 * through `handlers.onSelect`/`onBack` (history-backed in main.ts), and the
 * store's selection picks the pane.
 */
export interface WorkspaceProps {
  /** The app's state, read again on each `changes` notice. */
  store: WorkspaceStore;
  /**
   * When `store` changed. main.ts passes the store's changes at most once a
   * frame (`PerFrame`); a test passes the store itself.
   */
  changes: Subscribable;
  handlers: ControlHandlers;
  /** A row's pulse: a read of the store, like `orbState`. */
  sessionPulse(sessionId: string): SessionPulse | null;
  /** A row's orb. */
  orbState(sessionId: string): OrbState | null;
  /** What omp does on a row's session itself; none when left out. */
  sessionBusy?(sessionId: string): SessionBusy | undefined;
  /** The relay link, as the rail's dot shows it; undefined hides it (local dev). */
  connection: ConnectionStatus | undefined;
  /** A new build waiting to load; main.ts passes its `UpdateReload`. A test may leave it out. */
  update?: WorkspaceUpdate;
}

/** What the landing says: its title, copy, action and meta line. */
export interface LandingText {
  title: string;
  copy: string;
  /** The action's label; undefined offers none (still connecting). */
  action: "Pair a machine" | "New session" | undefined;
  meta: string;
  /** The words wait on a source (the relay's first answer, a machine's list): shown only once
   *  the wait has lasted (`pendingValue`), never before it. */
  pending: boolean;
}

/** The landing while its wait is too short to say anything: no words, no action. */
export const QUIET_LANDING: LandingText = {
  title: "",
  copy: "",
  action: undefined,
  meta: "",
  pending: true,
};

const noun = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

/** The landing's words for the tree as it is now. */
export function landingText(
  tree: readonly MachineNode[],
  connecting: boolean,
): LandingText {
  const count = tree.reduce(
    (total, machine) =>
      total +
      machine.projects.reduce(
        (subtotal, project) => subtotal + project.sessions.length,
        0,
      ),
    0,
  );
  const unpaired = tree.length === 0;
  const waiting = unpaired && connecting;
  // Paired, but none is on the relay: a desktop that is asleep, not lost.
  const offline = tree.filter((machine) => machine.offline === true);
  const allOffline = offline.length > 0 && offline.length === tree.length;
  const first = offline[0];
  // No rows yet while a machine's list is on its way: not "0 sessions", and
  // not "No live sessions" either.
  const syncing =
    count === 0 &&
    tree.some(
      (machine) => machine.syncing && (!machine.offline || machine.connecting),
    );
  const title = waiting
    ? "Connecting to your machines…"
    : unpaired
      ? "Your workspace starts here."
      : count > 0
        ? "Pick up where you left off."
        : syncing
          ? "Syncing sessions…"
          : allOffline
            ? first !== undefined && offline.length === 1
              ? `${first.label} is offline.`
              : "Your machines are offline."
            : `No live sessions on ${noun(tree.length, "machine", "machines")}.`;
  const copy =
    waiting || syncing
      ? "Your sessions appear in the sidebar as soon as your paired machines report in."
      : unpaired
        ? "Pair a machine to see its OMP sessions, follow the work, and answer from wherever you are."
        : count > 0
          ? allOffline
            ? "Their last known sessions are listed. They reconnect on their own when the machines are on."
            : "Choose a session from the sidebar to open its conversation. Your terminal and this workspace stay in step."
          : allOffline
            ? "Machines reconnect on their own when they are on."
            : "Start one, or reopen a past one, with New session.";
  const machines = noun(tree.length, "machine", "machines");
  return {
    title,
    copy,
    pending: waiting || syncing,
    action: waiting ? undefined : unpaired ? "Pair a machine" : "New session",
    meta: unpaired
      ? "End-to-end encrypted"
      : syncing
        ? `Syncing sessions · ${machines}`
        : `${noun(count, "session", "sessions")} · ${machines}`,
  };
}

/** New session's tooltip: why it is off, or what it does. */
export function newSessionTitle(
  tree: readonly MachineNode[],
  connecting: boolean,
): string {
  if (tree.length > 0) return "Start a session on a machine in this workspace.";
  return connecting
    ? "Connecting to your machines…"
    : "Pair a machine first: open Settings and enter its pairing code.";
}

/** What the pending-spawn screen says in each state. Absent: the eyebrow says
 *  starting or resuming, the title is the project, and the copy the launch. */
const SPAWN_PENDING_TEXT: Record<
  PendingSpawn["status"],
  { eyebrow?: string; title?: string; copy?: string }
> = {
  waiting: {},
  live: {
    eyebrow: "Already open on the desk",
    copy: "It runs in omp on the desk, with the bridge. It opens here as soon as the desk lists it.",
  },
  held: {
    eyebrow: "Already open on the desk",
    title: "Open in another omp on the desk (not bridged)",
    copy: "That omp has no omp-remote bridge, so this phone cannot show it. Resuming it here would fork it into a new session. Close it on the desk to resume this one, or open a fork.",
  },
  failed: {
    eyebrow: "Start failed",
    title: "No answer from the host",
    copy: "The host didn't report a session in time. It may still be starting, and it opens here if it does. Check the machine, or try again.",
  },
};

/** What the screen says when the host refused a spawn, by the reason it gave. */
const SPAWN_FAILURE_TEXT: Record<
  SpawnFailureCode,
  { title: string; copy: string }
> = {
  "resume-not-found": {
    title: "That session is gone",
    copy: "The host has no stored session with that id. Start a new session in the project instead.",
  },
  "spawn-failed": {
    title: "The host couldn't start omp",
    copy: "The host tried to launch omp and it failed.",
  },
  "no-terminal": {
    title: "The host has no terminal",
    copy: "There is no terminal app on the host to open omp in. Install one there, then try again.",
  },
  "bad-cwd": {
    title: "That folder doesn't work",
    copy: "The host can't use that folder. Check that the path is an existing folder on that machine.",
  },
};

/** The pending-spawn screen's words: the host's reason plus its own detail
 *  when it refused, else the status's, else the launch's. */
export function pendingText(pending: PendingSpawn): {
  eyebrow: string;
  title: string;
  copy: string;
} {
  const { failure } = pending;
  const text =
    pending.status === "failed" && failure !== undefined
      ? {
          eyebrow:
            pending.resume === undefined ? "Start failed" : "Resume failed",
          title: SPAWN_FAILURE_TEXT[failure.code].title,
          copy:
            failure.detail === undefined
              ? SPAWN_FAILURE_TEXT[failure.code].copy
              : `${SPAWN_FAILURE_TEXT[failure.code].copy} The host said: ${failure.detail}`,
        }
      : SPAWN_PENDING_TEXT[pending.status];
  return {
    eyebrow:
      text.eyebrow ??
      (pending.resume === undefined ? "Starting session" : "Resuming session"),
    title: text.title ?? pending.project,
    copy:
      text.copy ??
      `Launching omp in ${pending.project}. It opens here as soon as the host reports it.`,
  };
}
