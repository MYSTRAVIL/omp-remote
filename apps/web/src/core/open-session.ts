import type { PendingOpenStorage } from "./notification-tap";
import type { MachineNode } from "./session-tree";
import { NotificationTarget } from "./sw-push";

/** `sessionStorage` key: the session open in this window, reopened after a reload. */
export const OPEN_SESSION_KEY = "omp-remote.open-session";

/**
 * What a reload does with the session that was open: `open` it (its machine
 * lists it, even from the device's cached rows before the relay answers, or
 * while its machine is offline after being seen online this load: the same
 * rows a tap in the list opens); `wait` while its machine's list is in doubt
 * and does not carry it yet; `drop` when it is gone (its machine is not here,
 * is offline with no rows since the relay's first list left it out, or the
 * current list no longer has it).
 */
export type RestoreOutcome = "open" | "wait" | "drop";

export function decideRestore(
  target: NotificationTarget,
  tree: readonly MachineNode[],
  connecting: boolean,
): RestoreOutcome {
  const machine = tree.find((node) => node.machineId === target.machineId);
  if (machine === undefined) return connecting ? "wait" : "drop";
  const listed = machine.projects.some((project) =>
    project.sessions.some((session) => session.id === target.sessionId),
  );
  if (listed) return "open";
  return machine.syncing === true && machine.offline !== true ? "wait" : "drop";
}

export interface OpenSessionDeps {
  /** `sessionStorage`: it outlives a reload of the window, not the tab. */
  storage: PendingOpenStorage;
  /** The session tree as the store shows it. */
  tree(): readonly MachineNode[];
  /** True until this load's first live data. */
  connecting(): boolean;
  /** Open a session, as a tap in the session list does. */
  open(sessionId: string): void;
}

/**
 * Keeps the session open in this window across a reload, so a reload (a
 * pulled-down refresh, an update, the browser discarding the page) returns to
 * the session instead of the list. The reload reopens it once its machine
 * lists it.
 */
export class OpenSessionMemory {
  readonly #deps: OpenSessionDeps;
  #target: NotificationTarget | undefined;

  constructor(deps: OpenSessionDeps) {
    this.#deps = deps;
    this.#target = read(deps.storage);
  }

  /** The window now shows `target`, or the list when undefined. */
  remember(target: NotificationTarget | undefined): void {
    this.#keep(target);
  }

  /**
   * Reopen the remembered session if its machine lists it. Returns true while
   * one is still waiting for its list. Call with the selection: a window that
   * already shows a session (a tapped notification's, say) is not moved.
   */
  settle(alreadyOpen: boolean): boolean {
    const target = this.#target;
    if (target === undefined) return false;
    if (alreadyOpen) {
      this.#target = undefined;
      return false;
    }
    const outcome = decideRestore(
      target,
      this.#deps.tree(),
      this.#deps.connecting(),
    );
    if (outcome === "wait") return true;
    this.#target = undefined;
    if (outcome === "open") this.#deps.open(target.sessionId);
    else this.#keep(undefined);
    return false;
  }

  #keep(target: NotificationTarget | undefined): void {
    this.#target = target;
    try {
      if (target === undefined) this.#deps.storage.removeItem(OPEN_SESSION_KEY);
      else this.#deps.storage.setItem(OPEN_SESSION_KEY, JSON.stringify(target));
    } catch {
      // Denied storage: a reload goes back to the list.
    }
  }
}

/** The session this window kept; none when absent or unreadable. */
function read(storage: PendingOpenStorage): NotificationTarget | undefined {
  try {
    const raw = storage.getItem(OPEN_SESSION_KEY);
    if (raw === null) return undefined;
    const parsed = NotificationTarget.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
