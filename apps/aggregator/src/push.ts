import { type Scheduler, defaultScheduler } from "@omp-remote/protocol";
import type {
  PushSubscriptionStore,
  StoredPushSubscription,
} from "./push-store";
import {
  PUSH_TTL_SEC,
  type PushRequest,
  type PushSubscription,
  type VapidKeys,
  buildPushRequest,
  importSigningKey,
} from "./vapid";

/** The slice of a push service's answer the push sender reads. */
export interface PushResponse {
  status: number;
  headers?: { get(name: string): string | null };
}

/** The slice of `fetch` the push sender needs. Injected so tests never hit the network. */
export type FetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: Uint8Array<ArrayBuffer>;
    signal?: AbortSignal;
  },
) => Promise<PushResponse>;

/** The wait before each further try of a push the push service did not take
 *  (429, 5xx) or that did not reach it; after the last one it is given up. */
const RETRY_DELAYS_MS = [2_000, 15_000, 60_000, 240_000] as const;
/** The longest a push service's `Retry-After` holds a push back: the pushes
 *  behind it wait too. */
const RETRY_AFTER_MAX_MS = 15 * 60_000;
/** How long a push service has to answer: one that never does would hold back
 *  every later push to the device. */
const SEND_TIMEOUT_MS = 30_000;

export interface PushServiceOptions {
  keys: VapidKeys;
  store: PushSubscriptionStore;
  /** Defaults to the global `fetch`; injected in tests. */
  fetch?: FetchFn;
  /** Defaults to `Date.now`; injected in tests. */
  now?: () => number;
  /** Timer source for the retries and the send timeout; injected in tests. */
  scheduler?: Scheduler;
}

/** One push on its way to one subscription. */
interface QueuedPush {
  readonly endpoint: string;
  readonly epoch: number | undefined;
  readonly device: string | undefined;
  readonly payload: Uint8Array | undefined;
  /** Epoch ms its TTL ends: it is not sent any more from then on. */
  readonly deadline: number;
}

/** What came of one try: `problem` says why to try again. */
type SendResult =
  | { retry: false }
  | { retry: true; problem: string; retryAfterMs?: number };

/** Whether an attention of token epoch `epoch` for `device` wakes `sub`. */
function wakes(
  sub: StoredPushSubscription,
  epoch: number | undefined,
  device: string | undefined,
): boolean {
  if (epoch !== undefined && sub.ep !== undefined && sub.ep !== epoch)
    return false;
  return device === undefined || sub.device === device;
}

/** A `Retry-After` header in milliseconds from `now`: seconds or an HTTP date. */
function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  if (/^\s*\d+\s*$/.test(value)) return Number(value) * 1_000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Log a push's trouble. It names the push service's origin only: the rest of
 * the endpoint is what lets anyone wake the device, and an error's own text
 * may quote it.
 */
function report(endpoint: string, text: string): void {
  const { origin } = new URL(endpoint);
  console.error(
    `omp-remote push: ${origin}: ${text.replaceAll(endpoint, origin)}`,
  );
}

/**
 * Fans "needs attention" Web Pushes to every stored subscription. A push is
 * either payloadless or carries the agent's SEALED notice — an envelope sealed
 * with a key the aggregator never holds, which it only RFC 8291-wraps per
 * subscription (see `buildPushRequest`) so the push service will deliver it.
 * So a fully compromised push service or VPS learns only that *a* device was
 * pinged, and roughly how big the notice was. A subscription the push service
 * reports gone (404/410) is pruned. A push it is too busy for (429, 5xx), or
 * that did not reach it, is tried again a few times within the push's TTL; any
 * other refusal is logged and final. No failure rejects: one dead endpoint can
 * neither break the fan-out nor crash the content-blind aggregator.
 *
 * Each subscription's pushes go out one at a time in the order they came, so
 * a notice tried again never lands after the clear that followed it. Which
 * session a push is for is sealed, so a later one cannot replace it here.
 * Subscriptions do not wait for each other.
 */
export class PushService {
  readonly #keys: VapidKeys;
  readonly #store: PushSubscriptionStore;
  readonly #fetch: FetchFn;
  readonly #now: () => number;
  readonly #scheduler: Scheduler;
  #signingKey: Promise<CryptoKey> | undefined;
  /** By endpoint, its last push still under way: the next starts after it. */
  readonly #lanes = new Map<string, Promise<void>>();
  /** Ends each wait before a retry early. */
  readonly #waits = new Set<() => void>();
  #stopped = false;

  constructor(opts: PushServiceOptions) {
    this.#keys = opts.keys;
    this.#store = opts.store;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#scheduler = opts.scheduler ?? defaultScheduler;
  }

  /** The app-server public key the PWA passes as `applicationServerKey`. */
  vapidPublicKey(): string {
    return this.#keys.publicKey;
  }

  /**
   * Persist a device's push subscription (replacing any prior one for its
   * endpoint), made by a sign-in of token epoch `epoch` — none without a gate
   * — for the device tagged `device`, if it names one.
   */
  async subscribe(
    sub: PushSubscription,
    epoch?: number,
    device?: string,
  ): Promise<void> {
    await this.#store.add(sub, epoch, device);
  }

  /** Drop every subscription made before token epoch `epoch` (a sign-out-everywhere). */
  async retireBefore(epoch: number): Promise<void> {
    await this.#store.retireBefore(epoch);
  }

  /** Drop every push still waiting for its next try. */
  stop(): void {
    this.#stopped = true;
    for (const end of [...this.#waits]) end();
  }

  /**
   * Push an attention signal to every subscribed device — with a token `epoch`
   * given, only to those subscribed under it (or untagged): a device signed out
   * everywhere is never woken, even while its subscription awaits retiring.
   * With `device` given, only to the subscriptions registered for that device
   * (the notice is sealed for it alone); without, to every one, as an agent
   * that predates devices expects.
   * `notice`, when given, is the agent's opaque sealed envelope, sent verbatim
   * (as UTF-8) as each push's encrypted payload; absent, pushes are payloadless.
   * Resolves once each push was taken, refused or given up.
   */
  async notifyAll(
    epoch?: number,
    notice?: string,
    device?: string,
  ): Promise<void> {
    const deadline = this.#now() + PUSH_TTL_SEC * 1_000;
    const payload =
      notice === undefined ? undefined : new TextEncoder().encode(notice);
    // Queued before anything is awaited: two calls keep their order.
    await Promise.all(
      this.#store
        .list()
        .filter((sub) => wakes(sub, epoch, device))
        .map(({ endpoint }) =>
          this.#enqueue({ endpoint, epoch, device, payload, deadline }),
        ),
    );
  }

  #enqueue(push: QueuedPush): Promise<void> {
    const { endpoint } = push;
    const before = this.#lanes.get(endpoint) ?? Promise.resolve();
    const run = before.then(() => this.#deliver(push));
    this.#lanes.set(endpoint, run);
    return run.then(() => {
      if (this.#lanes.get(endpoint) === run) this.#lanes.delete(endpoint);
    });
  }

  /** Send one push, again while the push service cannot take it. Never rejects. */
  async #deliver(push: QueuedPush): Promise<void> {
    const { endpoint, epoch, device, payload, deadline } = push;
    for (let tries = 0; !this.#stopped; tries++) {
      // Looked up for each try: it may have been pruned, signed out or
      // registered again meanwhile.
      const sub = this.#store
        .list()
        .find((s) => s.endpoint === endpoint && wakes(s, epoch, device));
      if (sub === undefined) return;
      const ttlSec = Math.ceil((deadline - this.#now()) / 1_000);
      if (ttlSec <= 0) {
        report(endpoint, "a push waited past its time to live, given up");
        return;
      }
      const result = await this.#send(sub, payload, ttlSec);
      if (!result.retry || this.#stopped) return;
      const backoff = RETRY_DELAYS_MS[tries];
      if (backoff !== undefined) {
        const delay = Math.max(
          backoff,
          Math.min(result.retryAfterMs ?? 0, RETRY_AFTER_MAX_MS),
        );
        if (this.#now() + delay < deadline) {
          report(
            endpoint,
            `${result.problem}, trying again in ${Math.ceil(delay / 1_000)} s`,
          );
          await this.#wait(delay);
          continue;
        }
      }
      report(endpoint, `${result.problem}, given up`);
      return;
    }
  }

  /** Try one push once. */
  async #send(
    sub: StoredPushSubscription,
    payload: Uint8Array | undefined,
    ttlSec: number,
  ): Promise<SendResult> {
    const { endpoint } = sub;
    let req: PushRequest;
    try {
      req = await buildPushRequest(
        sub,
        this.#keys,
        this.#now(),
        await this.#importedKey(),
        payload,
        ttlSec,
      );
    } catch (err) {
      // An unusable VAPID key, or a subscription whose keys encrypt nothing:
      // another try would fail the same.
      report(endpoint, `cannot build the push: ${(err as Error).message}`);
      return { retry: false };
    }
    const abort = new AbortController();
    const cancelTimeout = this.#scheduler.setTimer(
      () => abort.abort(new Error("no answer in time")),
      SEND_TIMEOUT_MS,
    );
    let res: PushResponse;
    try {
      res = await this.#fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: abort.signal,
      });
    } catch (err) {
      return { retry: true, problem: `failed: ${(err as Error).message}` };
    } finally {
      cancelTimeout();
    }
    const { status } = res;
    if (status >= 200 && status < 300) return { retry: false };
    const problem = `refused with ${status}`;
    if (status === 429 || status >= 500)
      return {
        retry: true,
        problem,
        retryAfterMs: retryAfterMs(
          res.headers?.get("retry-after") ?? null,
          this.#now(),
        ),
      };
    // 404/410 mean the subscription is permanently gone (RFC 8030) — prune it.
    if (status === 404 || status === 410) {
      report(endpoint, `${problem}, subscription dropped`);
      await this.#store.remove(endpoint).catch((err: unknown) => {
        report(endpoint, `dropping the subscription failed: ${String(err)}`);
      });
    } else report(endpoint, `${problem}, given up`);
    return { retry: false };
  }

  /** The VAPID signing key, imported once. A failed import is tried again by
   *  the next push. */
  async #importedKey(): Promise<CryptoKey> {
    this.#signingKey ??= importSigningKey(this.#keys);
    try {
      return await this.#signingKey;
    } catch (err) {
      this.#signingKey = undefined;
      throw err;
    }
  }

  /** Resolves after `ms`, or at once when the service stops. */
  #wait(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const end = (): void => {
      cancel();
      this.#waits.delete(end);
      resolve();
    };
    const cancel = this.#scheduler.setTimer(end, ms);
    this.#waits.add(end);
    return promise;
  }
}
