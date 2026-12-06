import type { NotifyLog } from "./notify-log";
import type { MachineNode } from "./session-tree";
import { NotificationTarget, sessionTag } from "./sw-push";

/**
 * What a tapped notification does now: `open` its session; `ended`, stay on
 * the list and say so, since its machine's current list no longer has it;
 * `offline`, stay on the list, since its machine is off the relay (or, with
 * live data in, never listed); `wait` while its machine's list is in doubt
 * (still connecting, or syncing), deciding again when it lands.
 */
export type TapOutcome = "open" | "ended" | "offline" | "wait";

/**
 * Decide a tapped notification against the session tree as the store shows
 * it. A list in doubt never opens or ends anything: the tree may hold the
 * device's cached rows, or rows the relay link may have missed changes to.
 */
export function decideTap(
  target: NotificationTarget,
  tree: readonly MachineNode[],
  connecting: boolean,
): TapOutcome {
  const machine = tree.find((node) => node.machineId === target.machineId);
  if (machine === undefined) return connecting ? "wait" : "offline";
  if (machine.offline === true) return "offline";
  if (machine.syncing === true) return "wait";
  const listed = machine.projects.some((project) =>
    project.sessions.some((session) => session.id === target.sessionId),
  );
  return listed ? "open" : "ended";
}

/** `sessionStorage` key: the session this window opens once its list is current. */
export const PENDING_OPEN_KEY = "omp-remote.pending-open";

/** The slice of `Storage` the waiting session is kept in; production passes `sessionStorage`. */
export interface PendingOpenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface NotificationTapDeps {
  /** Keeps the waiting session across a reload of this window. */
  storage: PendingOpenStorage;
  /** The machines paired here; a tap for any other is ignored. */
  pairedMachineIds(): readonly string[];
  /** Signed in with a client running; until then a tap waits, for sign-in too. */
  ready(): boolean;
  /** The session tree as the store shows it. */
  tree(): readonly MachineNode[];
  /** True until this load's first live data. */
  connecting(): boolean;
  /** The page is off screen: a tap is bringing a backgrounded app forward. */
  hidden(): boolean;
  /** Check the relay link; every list shows in doubt until it answers. */
  probe(): void;
  /** The session open in this window, if any. */
  openSession(): NotificationTarget | undefined;
  /** Open a session, as a tap in the session list does; the one already open stays as it is. */
  open(sessionId: string): void;
  /** Show the session list. */
  back(): void;
  /** Say the tapped session has ended; `target` is the session, for an Open action. */
  ended(target: NotificationTarget): void;
  /** Say the tapped session's machine is offline, so it cannot open now. */
  offline(machineId: string): void;
  /** Say the tapped session's machine is not paired on this device. */
  notPaired(machineId: string): void;
  /** Diagnostics: each tap, decision and drop (see core/notify-log). */
  log: NotifyLog;
}

/**
 * The session a tapped notification asks this window to open, held until its
 * machine's list is current (see `decideTap`). It is kept in `sessionStorage`
 * too: the window a tap opens navigates, the browser checks for a new service
 * worker on every navigation, and after a deploy the new one takes over and
 * the page reloads into it, most often before the list has landed. The
 * session open when that reload runs is carried the same way.
 */
export class NotificationTaps {
  readonly #deps: NotificationTapDeps;
  #target: NotificationTarget | undefined;
  /**
   * The decision logged last for the waiting tap, with what it rested on,
   * so a wait logs once per reason.
   */
  #logged: string | undefined;
  /** The waiting tap's session was open here when tapped, and the tap left it showing. */
  #stayed = false;

  constructor(deps: NotificationTapDeps) {
    this.#deps = deps;
    this.#target = readPendingOpen(deps.storage);
    if (this.#target !== undefined)
      deps.log("pending open kept across a reload", {
        tag: sessionTag(this.#target.machineId, this.#target.sessionId),
      });
  }

  /**
   * A notification was tapped, or a window opened on one. With the app
   * running, the list shows while the tap waits, and when the session ended
   * or its machine is offline. A tap on the session already open here stays
   * on it while it waits: leaving for the list would flash the list and
   * reopen it, and when the list is current the tap re-opens it as a no-op,
   * or leaves it for the list if it ended or its machine is offline. A tap
   * that brings a backgrounded app forward checks the relay link first: the
   * page may have been frozen while its link died, and the list it last saw
   * would call a session started since then ended.
   */
  tapped(target: NotificationTarget): void {
    const paired = this.#deps.pairedMachineIds().includes(target.machineId);
    const ready = this.#deps.ready();
    const hidden = this.#deps.hidden();
    this.#deps.log("tap", {
      tag: sessionTag(target.machineId, target.sessionId),
      paired,
      ready,
      hidden,
    });
    if (!paired) {
      this.#deps.notPaired(target.machineId);
      return;
    }
    this.#keep(target);
    if (!ready) return;
    if (hidden) this.#deps.probe();
    const current = this.#deps.openSession();
    const open =
      current?.machineId === target.machineId &&
      current.sessionId === target.sessionId;
    this.#stayed = open;
    // `settle` forgets `#stayed` once it decides, so the local answers here.
    if (this.settle() !== "open" && !open) this.#deps.back();
  }

  /**
   * Decide the waiting tap once its machine's list is current: open its
   * session, or stay on the list, saying so when the session ended; a tapped
   * session open here leaves for the list in that case. What it decided;
   * undefined when there is nothing to decide yet.
   */
  settle(): TapOutcome | undefined {
    const target = this.#target;
    if (target === undefined || !this.#deps.ready()) return undefined;
    const tree = this.#deps.tree();
    const connecting = this.#deps.connecting();
    const outcome = decideTap(target, tree, connecting);
    const machine = machineState(target, tree);
    const logged = `${outcome}/${connecting}/${machine}`;
    if (logged !== this.#logged) {
      this.#logged = logged;
      this.#deps.log("tap decided", {
        tag: sessionTag(target.machineId, target.sessionId),
        outcome,
        connecting,
        machine,
      });
    }
    if (outcome === "wait") return outcome;
    // An ended session stays selected, but its machine no longer lists it, so
    // what was open is remembered from the tap rather than asked again.
    const stayed = this.#stayed;
    this.#keep(undefined);
    if (outcome === "open") {
      this.#deps.open(target.sessionId);
      return outcome;
    }
    if (stayed) this.#deps.back();
    if (outcome === "ended") this.#deps.ended(target);
    else this.#deps.offline(target.machineId);
    return outcome;
  }

  /** A tapped session is still waiting for its machine's list. */
  pending(): boolean {
    return this.#target !== undefined;
  }

  /** The user opened a session: a tap still waiting is dropped. */
  drop(): void {
    if (this.#target !== undefined)
      this.#deps.log("tap dropped: a session was opened", {
        tag: sessionTag(this.#target.machineId, this.#target.sessionId),
      });
    this.#keep(undefined);
  }

  /**
   * This window is about to reload into a new deploy: the session open now
   * opens again once the new build's list is current. A tap still waiting
   * is kept already, and wins.
   */
  carry(open: NotificationTarget | undefined): void {
    if (this.#target === undefined && open !== undefined) {
      this.#deps.log("open session carried across the update reload", {
        tag: sessionTag(open.machineId, open.sessionId),
      });
      this.#keep(open);
    }
  }

  #keep(target: NotificationTarget | undefined): void {
    this.#target = target;
    this.#stayed = false;
    this.#logged = undefined;
    try {
      if (target === undefined) this.#deps.storage.removeItem(PENDING_OPEN_KEY);
      else this.#deps.storage.setItem(PENDING_OPEN_KEY, JSON.stringify(target));
    } catch {
      // Denied storage: the tap still opens in this load; a reload loses it.
    }
  }
}

/** The waiting session this window kept; none when absent or unreadable. */
function readPendingOpen(
  storage: PendingOpenStorage,
): NotificationTarget | undefined {
  try {
    const raw = storage.getItem(PENDING_OPEN_KEY);
    if (raw === null) return undefined;
    const parsed = NotificationTarget.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** How the tapped session's machine shows in the tree, for the log. */
function machineState(
  target: NotificationTarget,
  tree: readonly MachineNode[],
): "absent" | "offline" | "syncing" | "current" {
  const machine = tree.find((node) => node.machineId === target.machineId);
  if (machine === undefined) return "absent";
  if (machine.offline === true) return "offline";
  if (machine.syncing === true) return "syncing";
  return "current";
}
