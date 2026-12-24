import { type SessionMeta, displayTitle } from "@omp-remote/protocol";
import { z } from "zod";
import type { SessionListStorage } from "./session-list-cache";

export const RECENT_ENDED_KEY = "omp-remote.recently-ended";
/** How many ended sessions the device keeps. */
export const RECENT_ENDED_MAX = 10;
/** How long an ended session stays findable. */
export const RECENT_ENDED_MS = 24 * 60 * 60 * 1000;

/** The row labels an ended session needs to be listed and continued; no transcript. */
const StoredEnded = z.object({
  machineId: z.string().min(1),
  id: z.string().min(1),
  title: z.string(),
  project: z.string(),
  cwd: z.string(),
  repo: z.string().optional(),
  worktree: z.string().optional(),
  model: z.string(),
  modelId: z.string().optional(),
  modelName: z.string().optional(),
  startedAt: z.number(),
  endedAt: z.number(),
  unexpected: z.literal(true).optional(),
});
export type EndedRecord = z.infer<typeof StoredEnded>;

/** The session an ended record stands for; its process is unknown (pid 0). */
export function endedMeta(record: EndedRecord): SessionMeta {
  return {
    id: record.id,
    cwd: record.cwd,
    project: record.project,
    model: record.model,
    ...(record.modelId === undefined ? {} : { modelId: record.modelId }),
    ...(record.modelName === undefined ? {} : { modelName: record.modelName }),
    title: displayTitle(record.title),
    pid: 0,
    startedAt: record.startedAt,
    ...(record.repo === undefined ? {} : { repo: record.repo }),
    ...(record.worktree === undefined ? {} : { worktree: record.worktree }),
  };
}

/**
 * The sessions that ended lately, per machine, so one can be found and
 * continued after its row is gone from the host's list (and after a reload):
 * the newest {@link RECENT_ENDED_MAX}, each for {@link RECENT_ENDED_MS}. It
 * holds only row labels (ids, titles, project paths, model, times), never
 * transcript content, and is kept on this device only for a remembered
 * sign-in, as the session list cache is.
 */
export class RecentlyEnded {
  readonly #storage: SessionListStorage;
  readonly #now: () => number;
  #records: EndedRecord[];
  #persist = true;

  constructor(storage: SessionListStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
    this.#records = this.#load();
  }

  /** Keep the list on this device (a remembered sign-in) or not; off also removes what is stored. */
  persist(on: boolean): void {
    this.#persist = on;
    if (!on) this.#remove();
    else this.#save();
  }

  /** The ended sessions still findable, newest first. */
  list(): readonly EndedRecord[] {
    const cutoff = this.#now() - RECENT_ENDED_MS;
    const fresh = this.#records.filter((record) => record.endedAt > cutoff);
    if (fresh.length !== this.#records.length) {
      this.#records = fresh;
      this.#save();
    }
    return fresh;
  }

  /** `session` ended on `machineId` just now, `unexpected` when omp died
   *  with its run open. */
  record(machineId: string, session: SessionMeta, unexpected?: true): void {
    const record: EndedRecord = {
      machineId,
      id: session.id,
      title: session.title,
      project: session.project,
      cwd: session.cwd,
      ...(session.repo === undefined ? {} : { repo: session.repo }),
      ...(session.worktree === undefined ? {} : { worktree: session.worktree }),
      model: session.model,
      ...(session.modelId === undefined ? {} : { modelId: session.modelId }),
      ...(session.modelName === undefined
        ? {}
        : { modelName: session.modelName }),
      startedAt: session.startedAt,
      endedAt: this.#now(),
      ...(unexpected ? { unexpected } : {}),
    };
    this.#records = [
      record,
      ...this.#records.filter(
        (other) => !(other.machineId === machineId && other.id === session.id),
      ),
    ]
      .sort((a, b) => b.endedAt - a.endedAt)
      .slice(0, RECENT_ENDED_MAX);
    this.#save();
  }

  /** The session is running again (or never existed here): stop listing it. */
  forget(sessionId: string): boolean {
    const kept = this.#records.filter((record) => record.id !== sessionId);
    if (kept.length === this.#records.length) return false;
    this.#records = kept;
    this.#save();
    return true;
  }

  /** The machine is no longer paired here: nothing of it stays. */
  forgetMachine(machineId: string): void {
    const kept = this.#records.filter(
      (record) => record.machineId !== machineId,
    );
    if (kept.length === this.#records.length) return;
    this.#records = kept;
    this.#save();
  }

  /** Sign-out: drop everything, stored and in memory. */
  clear(): void {
    this.#records = [];
    this.#remove();
  }

  #load(): EndedRecord[] {
    try {
      const raw = this.#storage.getItem(RECENT_ENDED_KEY);
      if (raw === null) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const cutoff = this.#now() - RECENT_ENDED_MS;
      const records: EndedRecord[] = [];
      for (const item of parsed) {
        const record = StoredEnded.safeParse(item);
        if (record.success && record.data.endedAt > cutoff)
          records.push(record.data);
      }
      return records
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, RECENT_ENDED_MAX);
    } catch {
      return [];
    }
  }

  #save(): void {
    if (!this.#persist) return;
    try {
      this.#storage.setItem(RECENT_ENDED_KEY, JSON.stringify(this.#records));
    } catch {
      // Denied or full storage: the list lasts only this page load.
    }
  }

  #remove(): void {
    try {
      this.#storage.removeItem(RECENT_ENDED_KEY);
    } catch {
      // Nothing more to do; the entry is unreadable anyway.
    }
  }
}
