import { ASK_DRAFTS_KEY } from "./ask-drafts";
import { COMPOSER_DRAFTS_KEY } from "./composer-drafts";
import { EMBED_NOTES_KEY } from "./embed-notes";
import { LAUNCH_PROJECT_KEYS } from "./launch-preferences";
import { RECENT_PROMPTS_KEY } from "./recent-prompts";
import { UNSENT_PROMPTS_KEY } from "./unsent-prompts";

/** The slice of `Storage` these clean-ups need. */
export interface RemovableStorage {
  removeItem(key: string): void;
}

/** Keys earlier builds wrote and nothing reads now: held asks, unread marks. */
export const ORPHAN_KEYS: readonly string[] = [
  "omp-remote.attention.held",
  "omp-remote.unread.seen",
];

/** What writing to a session leaves on the device: the prompts' text, the
 *  answers half-filled into its questions, the notes on its embeds, and the
 *  project paths. */
export const PROMPT_DATA_KEYS: readonly string[] = [
  RECENT_PROMPTS_KEY,
  UNSENT_PROMPTS_KEY,
  COMPOSER_DRAFTS_KEY,
  ASK_DRAFTS_KEY,
  EMBED_NOTES_KEY,
  ...LAUNCH_PROJECT_KEYS,
];

/** Removes each key; one the browser refuses does not stop the rest. */
function removeAll(storage: RemovableStorage, keys: readonly string[]): void {
  for (const key of keys)
    try {
      storage.removeItem(key);
    } catch {
      // Denied storage holds nothing to remove.
    }
}

/**
 * A signed-out device keeps no prompt text or project paths: the recent
 * prompts, the ones not delivered, the composer drafts, the answers left in
 * questions, the notes on embeds and the saved, removed, hidden and default project paths all go.
 */
export function clearPromptData(storage: RemovableStorage): void {
  removeAll(storage, PROMPT_DATA_KEYS);
}

/** Boot-time clean-up of keys nothing reads any more. */
export function removeOrphanKeys(storage: RemovableStorage): void {
  removeAll(storage, ORPHAN_KEYS);
}
