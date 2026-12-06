/**
 * The session notification the user tapped last, which the worker records in
 * the prefs cache the page shares. Android delivers a tap unreliably by the
 * other two routes: `clients.openWindow` can bring an existing app task
 * forward (its renderer discarded) without loading the URL it was given, and
 * `postMessage` to a window it lists may reach a page that is gone. The page
 * takes the record when it loads, comes on screen, or hears from the worker,
 * so whichever runs first opens the session, once.
 */

import { z } from "zod";
import type { NotifyLog } from "./notify-log";
import { type CacheStorageLike, PREFS_CACHE } from "./sw-caches";
import { NotificationTarget, sessionTag } from "./sw-push";

const PENDING_TAP_URL = "/__prefs/pending-tap";

/**
 * How long a tap stays good for. A page that takes it later belongs to a
 * launch the user made since, which must not jump to an old session.
 */
export const PENDING_TAP_MAX_AGE_MS = 120_000;

const StoredTap = NotificationTarget.extend({ at: z.number() });
type StoredTap = z.infer<typeof StoredTap>;

/**
 * The record, as one context sees it. Reads and writes run one at a time
 * per context. Storage that can't be read or written loses the record; the
 * tap then opens only by the worker's message or the window's address. Each
 * record, take and storage failure is logged (see core/notify-log).
 */
export class PendingTap {
  readonly #caches: CacheStorageLike;
  readonly #now: () => number;
  readonly #log: NotifyLog;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(caches: CacheStorageLike, now: () => number, log: NotifyLog) {
    this.#caches = caches;
    this.#now = now;
    this.#log = log;
  }

  /** The worker: the user tapped this session's notification. */
  record(target: NotificationTarget): Promise<void> {
    return this.#run(
      "record",
      async () => {
        await this.#write({
          machineId: target.machineId,
          sessionId: target.sessionId,
          at: this.#now(),
        });
        this.#log("pending tap recorded", {
          tag: sessionTag(target.machineId, target.sessionId),
        });
      },
      undefined,
    );
  }

  /**
   * The page: the tapped session, once. Taking it clears the record, so a
   * later take finds none. None when absent, damaged, or older than
   * {@link PENDING_TAP_MAX_AGE_MS}.
   */
  take(): Promise<NotificationTarget | undefined> {
    return this.#run(
      "take",
      async () => {
        const prefs = await this.#caches.open(PREFS_CACHE);
        const saved = await (await prefs.match(PENDING_TAP_URL))?.text();
        if (saved === undefined || saved === "null") {
          this.#log("pending tap take: none");
          return undefined;
        }
        await this.#write(null);
        const tap = parseTap(saved);
        if (tap === undefined) {
          this.#log("pending tap take: damaged");
          return undefined;
        }
        const tag = sessionTag(tap.machineId, tap.sessionId);
        const age = this.#now() - tap.at;
        if (age < 0 || age > PENDING_TAP_MAX_AGE_MS) {
          this.#log("pending tap take: stale", { tag, ageMs: age });
          return undefined;
        }
        this.#log("pending tap take: taken", { tag, ageMs: age });
        return { machineId: tap.machineId, sessionId: tap.sessionId };
      },
      undefined,
    );
  }

  #run<T>(what: string, change: () => Promise<T>, lost: T): Promise<T> {
    const run = this.#queue.then(change).catch((error: unknown) => {
      this.#log(`pending tap ${what} failed`, { error: String(error) });
      return lost;
    });
    this.#queue = run;
    return run;
  }

  async #write(value: StoredTap | null): Promise<void> {
    const prefs = await this.#caches.open(PREFS_CACHE);
    await prefs.put(PENDING_TAP_URL, new Response(JSON.stringify(value)));
  }
}

/** A saved record; none when damaged. */
function parseTap(saved: string): StoredTap | undefined {
  try {
    const parsed = StoredTap.safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Not JSON: a damaged record counts as none.
    return undefined;
  }
}
