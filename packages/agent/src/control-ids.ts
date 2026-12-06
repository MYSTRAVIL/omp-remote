/** Most control ids the record holds before the oldest is forgotten. */
const MAX_RECORDED = 1024;
/** How long a recorded id holds a repeat back, ms. A phone sends a control
 *  frame again only until its hold runs out, a minute at most. */
const RECORD_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * The `clientId`s of the control frames (other than prompts, which
 * `PromptTracker` records) this host-agent acted on, oldest first. A phone
 * sends a frame again under the same id when its ack was lost with the link;
 * the record makes sure the host acts on it once. In memory only, so a
 * host-agent restart forgets it.
 */
export class ControlIds {
  /** clientId → when it was first recorded, by `now`. */
  readonly #seen = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Record `clientId`: true the first time, false for a repeat of an id
   *  still recorded. */
  first(clientId: string): boolean {
    const now = this.#now();
    for (const [id, at] of this.#seen) {
      if (at >= now - RECORD_MAX_AGE_MS) break;
      this.#seen.delete(id);
    }
    if (this.#seen.has(clientId)) return false;
    this.#seen.set(clientId, now);
    if (this.#seen.size > MAX_RECORDED) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    return true;
  }
}
