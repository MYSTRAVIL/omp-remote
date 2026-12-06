import { type Scheduler, defaultScheduler } from "@omp-remote/protocol";
import { hostIdleMs } from "./host-idle";

/** How often a focused session's unseen wait is looked at again: the user's
 *  next input, or their return to the desk, shows it to them. */
const RECHECK_MS = 5_000;

/** What a session waits on the user for, as the desk rule needs it. */
export interface DeskWait {
  /** Names the wait: another key is another wait. */
  key: string;
  /** The `at` of its attention; `undefined` when it waits only on an
   *  interaction. */
  at: number | undefined;
  /** When it began to wait (epoch ms): only input later than this shows the
   *  user was there for it. */
  since: number;
}

export interface DeskSeenConfig {
  /** The session's wait now; `undefined` when it waits on nothing. */
  wait: (sessionId: string) => DeskWait | undefined;
  /** The user had the session's wait in front of them. Once per wait. */
  seen: (sessionId: string, wait: DeskWait) => void;
  /** Milliseconds since this machine's last keyboard or mouse input, `null`
   *  when unknown; defaults to {@link hostIdleMs}. */
  idleMs?: () => number | null;
  /** The clock `since` is read against; injected in tests. */
  now?: () => number;
  scheduler?: Scheduler;
}

/**
 * Decides when the user saw a session's wait at the desk: its terminal has
 * the keyboard focus (the bridge reports it) and they used the machine after
 * the wait began. That holds for a session that settles in front of them
 * (their next input), for one they switch to later, and for one they come
 * back to. Input from before the wait says nothing: they may have left just
 * ahead of it, and a terminal left in front shows the wait to nobody.
 *
 * Where the machine's idle time is unknown, only the user switching to the
 * terminal counts: that takes input.
 */
export class DeskSeen {
  readonly #cfg: DeskSeenConfig;
  readonly #idleMs: () => number | null;
  readonly #now: () => number;
  readonly #scheduler: Scheduler;
  /** Each session's terminal focus, once its bridge has reported it. */
  readonly #focus = new Map<string, boolean>();
  /** Per session, the key of the wait last seen. */
  readonly #seen = new Map<string, string>();
  #cancelRecheck: (() => void) | undefined;

  constructor(cfg: DeskSeenConfig) {
    this.#cfg = cfg;
    this.#idleMs = cfg.idleMs ?? hostIdleMs;
    this.#now = cfg.now ?? Date.now;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
  }

  /** The session's terminal gained or lost the focus. */
  focus(sessionId: string, focused: boolean): void {
    // A bridge states its focus again on a reconnect: only a change from
    // unfocused is the user switching to it.
    const switched = focused && this.#focus.get(sessionId) === false;
    this.#focus.set(sessionId, focused);
    if (focused) this.#check(sessionId, switched);
    this.#watch();
  }

  /** The session's wait may have begun, changed or ended. */
  changed(sessionId: string): void {
    if (this.#focus.get(sessionId) === true) this.#check(sessionId, false);
    this.#watch();
  }

  /** The user had the session's wait on screen somewhere else (the app). */
  seenElsewhere(sessionId: string): void {
    const wait = this.#unseen(sessionId);
    if (wait !== undefined) this.#mark(sessionId, wait);
    this.#watch();
  }

  /** The session's bridge is gone: its terminal reports nothing more. */
  forget(sessionId: string): void {
    this.#focus.delete(sessionId);
    this.#seen.delete(sessionId);
    this.#watch();
  }

  stop(): void {
    this.#cancelRecheck?.();
    this.#cancelRecheck = undefined;
    this.#focus.clear();
    this.#seen.clear();
  }

  /** The session's wait, when the user has yet to see it. */
  #unseen(sessionId: string): DeskWait | undefined {
    const wait = this.#cfg.wait(sessionId);
    if (wait === undefined) {
      this.#seen.delete(sessionId);
      return undefined;
    }
    return this.#seen.get(sessionId) === wait.key ? undefined : wait;
  }

  #check(sessionId: string, switched: boolean): void {
    const wait = this.#unseen(sessionId);
    if (wait === undefined) return;
    const idle = this.#idleMs();
    if (idle === null ? !switched : this.#now() - idle <= wait.since) return;
    this.#mark(sessionId, wait);
  }

  #mark(sessionId: string, wait: DeskWait): void {
    this.#seen.set(sessionId, wait.key);
    this.#cfg.seen(sessionId, wait);
  }

  /** Look again, at intervals, while a focused session has an unseen wait. */
  #watch(): void {
    let waiting = false;
    for (const [sessionId, focused] of this.#focus)
      if (focused && this.#unseen(sessionId) !== undefined) waiting = true;
    if (!waiting) {
      this.#cancelRecheck?.();
      this.#cancelRecheck = undefined;
      return;
    }
    this.#cancelRecheck ??= this.#scheduler.setInterval(() => {
      for (const [sessionId, focused] of this.#focus)
        if (focused) this.#check(sessionId, false);
      this.#watch();
    }, RECHECK_MS);
  }
}
