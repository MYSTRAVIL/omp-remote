import { z } from "zod";

/** `localStorage` key holding the pins and names given to sessions on this device. */
export const SESSION_PREFS_KEY = "omp-remote.session-prefs";

/** The most sessions this device remembers a pin or name for; the least
 *  recently changed go first. Ended sessions are never listed again, so their
 *  entries only age out through this cap. */
export const SESSION_PREFS_MAX = 200;

/** Longest name kept; a longer one is cut to this many characters. */
export const SESSION_NAME_MAX = 120;

/** What this device remembers about one session. */
export interface SessionPref {
  /** Listed in its machine's pinned block, above the project groups. */
  pinned?: true;
  /** The name shown here in place of the session's own title. */
  name?: string;
}

const StoredPref = z.object({
  pinned: z.literal(true).optional(),
  name: z.string().optional(),
  /** Epoch ms of the last change, for the {@link SESSION_PREFS_MAX} cap. */
  at: z.number(),
});
type StoredPref = z.infer<typeof StoredPref>;
/** machineId → sessionId → pref. */
const StoredPrefs = z.record(z.string(), z.record(z.string(), StoredPref));

type PrefMap = Map<string, Map<string, StoredPref>>;

/** The slice of `Storage` used here; production passes `localStorage`. */
export interface SessionPrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Sessions pinned or renamed on THIS device. Nothing here leaves the browser:
 * the host, the relay and the user's other devices keep the session's own
 * title and order. Each write merges with what another tab stored, the
 * changed session taking this tab's value. A missing or malformed stored map
 * reads as "nothing pinned or renamed", never a crash.
 */
export class SessionPrefs {
  readonly #storage: SessionPrefStorage;
  readonly #now: () => number;
  #prefs: PrefMap;

  constructor(storage: SessionPrefStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
    this.#prefs = this.#read() ?? new Map();
  }

  /** Every pin and name on this device: machineId → sessionId → pref. */
  get all(): ReadonlyMap<string, ReadonlyMap<string, SessionPref>> {
    return this.#prefs;
  }

  /** The session's pin and name here, or undefined when it has neither. */
  get(machineId: string, sessionId: string): SessionPref | undefined {
    return this.#prefs.get(machineId)?.get(sessionId);
  }

  /**
   * Pin the session to the top of its machine, or unpin it. Returns false when
   * browser storage is unavailable: the change then holds only until the page
   * reloads.
   */
  setPinned(machineId: string, sessionId: string, pinned: boolean): boolean {
    return this.#change(machineId, sessionId, { pinned });
  }

  /**
   * Name the session on this device; a blank name restores its own title.
   * Returns false when browser storage is unavailable (see {@link setPinned}).
   */
  rename(machineId: string, sessionId: string, name: string): boolean {
    return this.#change(machineId, sessionId, { name: clean(name) });
  }

  /** Apply `patch` (a blank name clears it) to the session's stored pref. */
  #change(
    machineId: string,
    sessionId: string,
    patch: { pinned: boolean } | { name: string },
  ): boolean {
    // Start from what is stored now, so another tab's changes survive; with
    // storage unreadable, from what this load holds.
    const prefs =
      this.#read() ??
      new Map([...this.#prefs].map(([id, byId]) => [id, new Map(byId)]));
    const sessions = prefs.get(machineId) ?? new Map<string, StoredPref>();
    const old = sessions.get(sessionId);
    const pinned = "pinned" in patch ? patch.pinned : old?.pinned === true;
    const name = "name" in patch ? patch.name : (old?.name ?? "");
    if (pinned || name)
      sessions.set(sessionId, {
        at: this.#now(),
        ...(pinned ? { pinned: true as const } : {}),
        ...(name ? { name } : {}),
      });
    else sessions.delete(sessionId);
    if (sessions.size > 0) prefs.set(machineId, sessions);
    else prefs.delete(machineId);
    this.#prefs = capped(prefs);
    try {
      this.#storage.setItem(
        SESSION_PREFS_KEY,
        JSON.stringify(
          Object.fromEntries(
            [...this.#prefs].map(([id, byId]) => [
              id,
              Object.fromEntries(byId),
            ]),
          ),
        ),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** The stored prefs, or undefined when storage cannot be read. Malformed
   *  JSON or a map of the wrong shape reads as empty. */
  #read(): PrefMap | undefined {
    const prefs: PrefMap = new Map();
    let raw: string | null;
    try {
      raw = this.#storage.getItem(SESSION_PREFS_KEY);
    } catch {
      return undefined;
    }
    if (raw === null) return prefs;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return prefs;
    }
    const parsed = StoredPrefs.safeParse(json);
    if (!parsed.success) return prefs;
    for (const [machineId, sessions] of Object.entries(parsed.data)) {
      const byId = new Map<string, StoredPref>();
      for (const [sessionId, stored] of Object.entries(sessions)) {
        const name = clean(stored.name ?? "");
        const pref: StoredPref = {
          at: stored.at,
          ...(stored.pinned ? { pinned: true as const } : {}),
          ...(name ? { name } : {}),
        };
        if (pref.pinned || pref.name !== undefined) byId.set(sessionId, pref);
      }
      if (byId.size > 0) prefs.set(machineId, byId);
    }
    return capped(prefs);
  }
}

/** A name as kept: trimmed, at most {@link SESSION_NAME_MAX} characters. */
function clean(name: string): string {
  return name.trim().slice(0, SESSION_NAME_MAX).trim();
}

/** `prefs` without the least recently changed entries past {@link SESSION_PREFS_MAX}. */
function capped(prefs: PrefMap): PrefMap {
  const entries: { machineId: string; sessionId: string; at: number }[] = [];
  for (const [machineId, sessions] of prefs)
    for (const [sessionId, { at }] of sessions)
      entries.push({ machineId, sessionId, at });
  if (entries.length <= SESSION_PREFS_MAX) return prefs;
  entries.sort((a, b) => b.at - a.at);
  for (const { machineId, sessionId } of entries.slice(SESSION_PREFS_MAX)) {
    const sessions = prefs.get(machineId);
    sessions?.delete(sessionId);
    if (sessions?.size === 0) prefs.delete(machineId);
  }
  return prefs;
}
