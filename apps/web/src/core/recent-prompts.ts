import { z } from "zod";

export const RECENT_PROMPTS_KEY = "omp-remote.composer.recent";

/** How many sent prompts this device keeps for recall. */
export const RECENT_PROMPTS_MAX = 20;

/**
 * A longer prompt (a pasted log) is not kept: the composer reads the list on
 * every keystroke, so its size stays small.
 */
export const RECENT_PROMPT_MAX_CHARS = 8000;

const StoredRecent = z.array(z.string());

/** The slice of `Storage` the list needs; reached lazily so denied storage only loses the list. */
export interface RecentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The last {@link RECENT_PROMPTS_MAX} prompts sent from this device, newest
 * first, across every session, kept in one `localStorage` key. Sending a text
 * already in the list moves it to the front instead of adding a copy. Every
 * call reads storage again, so two tabs keep each other's prompts. Malformed or
 * unreadable storage counts as an empty list.
 */
export class RecentPrompts {
  readonly #storage: RecentStorage;

  constructor(storage: RecentStorage) {
    this.#storage = storage;
  }

  /** The kept prompts, newest first. */
  list(): string[] {
    let json: unknown;
    try {
      const raw = this.#storage.getItem(RECENT_PROMPTS_KEY);
      if (raw === null) return [];
      json = JSON.parse(raw);
    } catch {
      return [];
    }
    const parsed = StoredRecent.safeParse(json);
    if (!parsed.success) return [];
    return parsed.data
      .filter((text) => text.trim() !== "")
      .slice(0, RECENT_PROMPTS_MAX);
  }

  /** Record a sent prompt; blank text (a photo-only send) and over-long text are not kept. */
  add(text: string): void {
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.length > RECENT_PROMPT_MAX_CHARS) return;
    const kept = [
      trimmed,
      ...this.list().filter((prompt) => prompt !== trimmed),
    ].slice(0, RECENT_PROMPTS_MAX);
    try {
      this.#storage.setItem(RECENT_PROMPTS_KEY, JSON.stringify(kept));
    } catch {
      // Quota or denied storage: recall just misses this prompt.
    }
  }
}
