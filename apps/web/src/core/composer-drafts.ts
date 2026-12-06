import { z } from "zod";

export const COMPOSER_DRAFTS_KEY = "omp-remote.composer.drafts";

/** A draft older than this is dropped; it holds no session end time. */
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const StoredDraft = z.object({ text: z.string(), at: z.number() });
type StoredDraft = z.infer<typeof StoredDraft>;
const StoredDrafts = z.record(z.string(), StoredDraft);

/** The slice of `Storage` the drafts need; reached lazily so denied storage only loses the drafts. */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Where a session's draft is kept: its machine and session ids. */
export interface DraftKey {
  readonly machineId: string;
  readonly sessionId: string;
}

/**
 * The composer text of each session on this device, kept in one `localStorage`
 * key so a reload, or Android killing a backgrounded PWA, does not lose a long
 * prompt. Text only: photos stay in memory. Every call reads the stored map
 * again, so two tabs writing different sessions keep each other's drafts.
 * Malformed or unreadable storage counts as no drafts.
 */
export class ComposerDrafts {
  readonly #storage: DraftStorage;
  readonly #now: () => number;

  constructor(storage: DraftStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
  }

  /** The saved text for a session, or undefined when it has none. */
  get({ machineId, sessionId }: DraftKey): string | undefined {
    return this.#load().get(`${machineId}:${sessionId}`)?.text;
  }

  /**
   * Save a session's text; blank text (a sent message) removes its entry.
   * False when storage refused the write, so the caller knows the text lives
   * only in memory.
   */
  set({ machineId, sessionId }: DraftKey, text: string): boolean {
    const drafts = this.#load();
    const id = `${machineId}:${sessionId}`;
    if (text.trim() !== "") drafts.set(id, { text, at: this.#now() });
    else if (!drafts.delete(id)) return true;
    return this.#write(drafts);
  }

  /** The stored drafts without entries past {@link DRAFT_MAX_AGE_MS}. */
  #load(): Map<string, StoredDraft> {
    const drafts = new Map<string, StoredDraft>();
    let json: unknown;
    try {
      const raw = this.#storage.getItem(COMPOSER_DRAFTS_KEY);
      if (raw === null) return drafts;
      json = JSON.parse(raw);
    } catch {
      return drafts;
    }
    const parsed = StoredDrafts.safeParse(json);
    if (!parsed.success) return drafts;
    const oldest = this.#now() - DRAFT_MAX_AGE_MS;
    for (const [id, draft] of Object.entries(parsed.data))
      if (draft.at >= oldest) drafts.set(id, draft);
    return drafts;
  }

  #write(drafts: Map<string, StoredDraft>): boolean {
    try {
      if (drafts.size === 0) this.#storage.removeItem(COMPOSER_DRAFTS_KEY);
      else
        this.#storage.setItem(
          COMPOSER_DRAFTS_KEY,
          JSON.stringify(Object.fromEntries(drafts)),
        );
      return true;
    } catch {
      // Quota or denied storage: the text stays in the composer.
      return false;
    }
  }
}
