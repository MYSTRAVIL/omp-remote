import { z } from "zod";

/** `localStorage` key holding the waits the user saw on this device. */
export const SEEN_WAITS_KEY = "omp-remote.seen-waits";

/** A wait the user saw: its machine and the host's `at`, which names it. */
export interface SeenWait {
  machineId: string;
  at: number;
}

const StoredSeenWaits = z.record(
  z.string().min(1),
  z.object({ machineId: z.string().min(1), at: z.number() }),
);

/** The slice of `Storage` used here; production passes `localStorage`. */
export interface SeenWaitsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The waits the user saw here (opened, or flagged while open), by session.
 * Kept on the device: the host keeps a wait until the session moves on and
 * re-sends it in every replay, and the page reloads often (a tapped
 * notification's navigation finds a new deploy, Android discards a hidden
 * page), so a record lost with the page would flag a wait already read.
 */
export class SeenWaits {
  readonly #storage: SeenWaitsStorage;
  readonly #seen = new Map<string, SeenWait>();

  constructor(storage: SeenWaitsStorage) {
    this.#storage = storage;
    try {
      const raw = storage.getItem(SEEN_WAITS_KEY);
      if (raw === null) return;
      const parsed = StoredSeenWaits.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const [sessionId, seen] of Object.entries(parsed.data))
        this.#seen.set(sessionId, seen);
    } catch {
      // Denied storage or malformed JSON: no wait has been seen yet.
    }
  }

  get(sessionId: string): SeenWait | undefined {
    return this.#seen.get(sessionId);
  }

  set(sessionId: string, seen: SeenWait): void {
    const last = this.#seen.get(sessionId);
    if (last?.machineId === seen.machineId && last.at === seen.at) return;
    this.#seen.set(sessionId, { machineId: seen.machineId, at: seen.at });
    this.#persist();
  }

  /** Drop `machineId`'s entries whose session `gone` matches. */
  forget(machineId: string, gone: (sessionId: string) => boolean): void {
    let changed = false;
    for (const [sessionId, seen] of this.#seen)
      if (seen.machineId === machineId && gone(sessionId)) {
        this.#seen.delete(sessionId);
        changed = true;
      }
    if (changed) this.#persist();
  }

  #persist(): void {
    try {
      this.#storage.setItem(
        SEEN_WAITS_KEY,
        JSON.stringify(Object.fromEntries(this.#seen)),
      );
    } catch {
      // The in-memory record still serves this page load.
    }
  }
}
