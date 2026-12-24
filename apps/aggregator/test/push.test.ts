import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scheduler } from "@omp-remote/protocol";
import { type FetchFn, PushService } from "../src/push";
import { PushSubscriptionStore } from "../src/push-store";
import type { VapidKeys } from "../src/vapid";
import { decryptPushBody, makeSubscriber } from "./helpers/webpush-receiver";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function tempStore(): Promise<PushSubscriptionStore> {
  const dir = await mkdtemp(join(tmpdir(), "omp-pushsvc-"));
  dirs.push(dir);
  return PushSubscriptionStore.load(join(dir, "subs.json"));
}

async function makeKeys(): Promise<VapidKeys> {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const priv = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(pub.x ?? "", "base64url"),
    Buffer.from(pub.y ?? "", "base64url"),
  ]);
  return {
    publicKey: point.toString("base64url"),
    privateKey: priv.d ?? "",
    subject: "mailto:me@example.com",
  };
}

const subA = {
  endpoint: "https://fcm.googleapis.com/fcm/send/aaa",
  keys: { p256dh: "cGtleUE", auth: "YXV0aEE" },
};
const subB = {
  endpoint: "https://updates.push.services.mozilla.com/wpush/v2/bbb",
  keys: { p256dh: "cGtleUI", auth: "YXV0aEI" },
};

/** The delay of the timer that gives up on an unanswered push. */
const SEND_TIMEOUT_MS = 30_000;

/** A clock that moves only when the test runs a timer. */
class RetryClock implements Scheduler {
  now = 1_700_000_000_000;
  readonly #timers = new Set<{ fn: () => void; ms: number }>();
  #added = Promise.withResolvers<void>();
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { fn, ms };
    this.#timers.add(timer);
    this.#added.resolve();
    this.#added = Promise.withResolvers<void>();
    return () => {
      this.#timers.delete(timer);
    };
  }
  setInterval(): () => void {
    throw new Error("the push sender sets no interval");
  }
  /** Run the next timer `wanted` accepts, once it is set: its delay. */
  async #run(wanted: (ms: number) => boolean): Promise<number> {
    for (;;) {
      for (const timer of this.#timers) {
        if (!wanted(timer.ms)) continue;
        this.#timers.delete(timer);
        this.now += timer.ms;
        timer.fn();
        return timer.ms;
      }
      await this.#added.promise;
    }
  }
  /** The next wait before a retry, once the sender waits: how long it was. */
  nextRetry(): Promise<number> {
    return this.#run((ms) => ms !== SEND_TIMEOUT_MS);
  }
  /** Resolves once the sender waits before a retry. */
  async retryWaits(): Promise<void> {
    while (![...this.#timers].some(({ ms }) => ms !== SEND_TIMEOUT_MS))
      await this.#added.promise;
  }
  /** The push service stays silent until the sender gives up on it. */
  async timeOut(): Promise<void> {
    await this.#run((ms) => ms === SEND_TIMEOUT_MS);
  }
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

function recorder(status = 201): { fetch: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { status };
  };
  return { fetch, calls };
}

test("notifyAll without a notice pushes a payloadless VAPID request to every subscription", async () => {
  const store = await tempStore();
  await store.add(subA);
  await store.add(subB);
  const { fetch, calls } = recorder();
  const svc = new PushService({
    keys: await makeKeys(),
    store,
    fetch,
    now: () => 1_700_000_000_000,
  });

  await svc.notifyAll();

  expect(calls.map((c) => c.url).sort()).toEqual(
    [subA.endpoint, subB.endpoint].sort(),
  );
  for (const c of calls) {
    expect(c.body).toBeUndefined();
    expect(c.headers.Authorization?.startsWith("vapid t=")).toBe(true);
    expect(c.headers.TTL).toBe("3600");
  }
  // The fan-out wire carries NO session content whatsoever.
  const wire = JSON.stringify(calls);
  for (const forbidden of ["sessionId", "title", "prompt", "idle", "approval"])
    expect(wire.includes(forbidden)).toBe(false);
});

test("with a notice, each subscription gets it RFC 8291-encrypted to its own keys", async () => {
  const store = await tempStore();
  const alice = await makeSubscriber();
  const bob = await makeSubscriber();
  const subs = [
    { endpoint: subA.endpoint, keys: alice.keys },
    { endpoint: subB.endpoint, keys: bob.keys },
  ];
  for (const s of subs) await store.add(s);
  const { fetch, calls } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });
  const notice = JSON.stringify({ v: 1, m: "m1", n: "aXY", ct: "c2VhbGVk" });

  await svc.notifyAll(undefined, notice);

  expect(calls.map((c) => c.url).sort()).toEqual(
    [subA.endpoint, subB.endpoint].sort(),
  );
  for (const c of calls) {
    const me = c.url === subA.endpoint ? alice : bob;
    if (c.body === undefined)
      throw new Error("expected an encrypted body per subscription");
    expect(c.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(c.headers["Content-Type"]).toBe("application/octet-stream");
    expect(c.headers.TTL).toBe("3600");
    expect(c.headers.Authorization?.startsWith("vapid t=")).toBe(true);
    expect(
      new TextDecoder().decode(await decryptPushBody(c.body, me.pair, me.auth)),
    ).toBe(notice);
  }
});

test("with a notice, a subscription with unusable keys is skipped, not fatal to the fan-out", async () => {
  const store = await tempStore();
  const bob = await makeSubscriber();
  await store.add(subA); // garbage p256dh/auth
  await store.add({ endpoint: subB.endpoint, keys: bob.keys });
  const { fetch, calls } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });

  await svc.notifyAll(undefined, "sealed");

  expect(calls.map((c) => c.url)).toEqual([subB.endpoint]);
  // Not a 404/410, so the subscription is kept.
  expect(store.list()).toHaveLength(2);
});

test("a 410 Gone prunes the subscription; a 201 keeps it", async () => {
  const store = await tempStore();
  await store.add(subA);
  await store.add(subB);
  // subA gone, subB fine.
  const fetch: FetchFn = async (url) => ({
    status: url === subA.endpoint ? 410 : 201,
  });
  const svc = new PushService({ keys: await makeKeys(), store, fetch });

  await svc.notifyAll();
  expect(store.list().map((s) => s.endpoint)).toEqual([subB.endpoint]);
});

test("a transport error on one endpoint never breaks the fan-out", async () => {
  const store = await tempStore();
  await store.add(subA);
  await store.add(subB);
  const hit: string[] = [];
  const fetch: FetchFn = async (url) => {
    hit.push(url);
    if (url === subA.endpoint) throw new Error("ECONNRESET");
    return { status: 201 };
  };
  const clock = new RetryClock();
  const svc = new PushService({
    keys: await makeKeys(),
    store,
    fetch,
    now: () => clock.now,
    scheduler: clock,
  });

  const done = svc.notifyAll();
  for (let i = 0; i < 4; i++) await clock.nextRetry();
  await done; // must not reject
  expect(hit.filter((url) => url === subB.endpoint)).toHaveLength(1);
  // The failed one is NOT pruned (only 404/410 prune), both remain.
  expect(store.list()).toHaveLength(2);
});

test("vapidPublicKey exposes the app-server key for the PWA", async () => {
  const store = await tempStore();
  const keys = await makeKeys();
  const svc = new PushService({ keys, store, fetch: recorder().fetch });
  expect(svc.vapidPublicKey()).toBe(keys.publicKey);
});

test("a bad VAPID key is swallowed, never an unhandled rejection", async () => {
  const store = await tempStore();
  await store.add(subA);
  let fetched = false;
  const fetch: FetchFn = async () => {
    fetched = true;
    return { status: 201 };
  };
  const svc = new PushService({
    keys: {
      publicKey: Buffer.from("too-short").toString("base64url"),
      privateKey: "AAAA",
      subject: "mailto:me@example.com",
    },
    store,
    fetch,
  });
  await svc.notifyAll(); // must resolve, not reject
  expect(fetched).toBe(false); // never reached the send loop
});

test("given the token epoch, notifyAll wakes only subscriptions made under it or before epochs were recorded; retireBefore drops the rest for good", async () => {
  const store = await tempStore();
  const legacy = {
    endpoint: "https://web.push.apple.com/legacy",
    keys: subA.keys,
  };
  await store.add(legacy); // stored before subscriptions carried an epoch
  await store.add(subA, 0);
  await store.add(subB, 1);
  const { fetch, calls } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });

  // Signed out everywhere (epoch 1), the epoch-0 device is never woken, even
  // before its subscription is retired.
  await svc.notifyAll(1);
  expect(calls.map((c) => c.url).sort()).toEqual(
    [legacy.endpoint, subB.endpoint].sort(),
  );

  await svc.retireBefore(1);
  expect(store.list()).toEqual([{ ...subB, ep: 1 }]);
  calls.length = 0;
  await svc.notifyAll(1);
  expect(calls.map((c) => c.url)).toEqual([subB.endpoint]);
});

test("notifyAll with a device wakes only that device's subscriptions; without one it wakes every subscription", async () => {
  const store = await tempStore();
  const untagged = {
    endpoint: "https://web.push.apple.com/untagged",
    keys: subA.keys,
  };
  await store.add(subA, undefined, "pho");
  await store.add(subB, undefined, "dsk");
  await store.add(untagged);
  const { fetch, calls } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });

  await svc.notifyAll(undefined, undefined, "pho");
  expect(calls.map((c) => c.url)).toEqual([subA.endpoint]);

  calls.length = 0;
  await svc.notifyAll();
  expect(calls.map((c) => c.url).sort()).toEqual(
    [subA.endpoint, subB.endpoint, untagged.endpoint].sort(),
  );
});

test("a device's push still honors the token epoch", async () => {
  const store = await tempStore();
  await store.add(subA, 0, "pho");
  await store.add(subB, 1, "pho");
  const { fetch, calls } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });
  await svc.notifyAll(1, undefined, "pho");
  expect(calls.map((c) => c.url)).toEqual([subB.endpoint]);
});

test("re-subscribing an endpoint with a device tags it, replacing the untagged one", async () => {
  const store = await tempStore();
  const { fetch } = recorder();
  const svc = new PushService({ keys: await makeKeys(), store, fetch });
  await svc.subscribe(subA, 3);
  expect(store.list()).toEqual([{ ...subA, ep: 3 }]);
  await svc.subscribe(subA, 3, "pho");
  expect(store.list()).toEqual([{ ...subA, ep: 3, device: "pho" }]);
  // Stored once, whole.
  expect(store.list()).toHaveLength(1);
});

/** One answer of the push service, or a failure to reach it. */
type Answer =
  | { status: number; retryAfter?: string }
  | "unreachable"
  | "silent";

/** A sender to one subscription whose push service gives `answers` in turn,
 *  then takes everything. `sent` opens each push it was sent. */
async function flakyService(answers: Answer[]) {
  const store = await tempStore();
  const phone = await makeSubscriber();
  const sub = { endpoint: subA.endpoint, keys: phone.keys };
  await store.add(sub, 1, "pho");
  const clock = new RetryClock();
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const answer = answers.shift() ?? { status: 201 };
    if (answer === "unreachable") throw new Error(`cannot reach ${url}`);
    if (answer === "silent") {
      const { promise, reject } = Promise.withResolvers<never>();
      init.signal?.addEventListener("abort", () =>
        reject(new Error("aborted")),
      );
      return promise;
    }
    const { status, retryAfter } = answer;
    return {
      status,
      headers: new Headers(
        retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      ),
    };
  };
  const svc = new PushService({
    keys: await makeKeys(),
    store,
    fetch,
    now: () => clock.now,
    scheduler: clock,
  });
  const sent = (): Promise<string[]> =>
    Promise.all(
      calls.map(async ({ body }) =>
        body === undefined
          ? ""
          : new TextDecoder().decode(
              await decryptPushBody(body, phone.pair, phone.auth),
            ),
      ),
    );
  return { svc, store, sub, clock, calls, sent };
}

test("a push the push service is too busy for, cannot be reached for or never answers is sent again until it is taken", async () => {
  const { svc, clock, calls, sent } = await flakyService([
    { status: 503 },
    "unreachable",
    "silent",
  ]);
  const done = svc.notifyAll(1, "notice", "pho");
  const first = await clock.nextRetry();
  const second = await clock.nextRetry();
  await clock.timeOut();
  const third = await clock.nextRetry();
  await done;
  expect(await sent()).toEqual(["notice", "notice", "notice", "notice"]);
  expect(second).toBeGreaterThan(first);
  expect(third).toBeGreaterThan(second);
  // The last try leaves the push service only what is left of the hour.
  const spent = Math.floor((first + second + SEND_TIMEOUT_MS + third) / 1_000);
  expect(calls.at(-1)?.headers.TTL).toBe(String(3_600 - spent));
});

test("a 429 waits as long as Retry-After says, in seconds or as a date, within a cap", async () => {
  const { svc, clock, calls } = await flakyService([
    { status: 429, retryAfter: "120" },
    {
      status: 429,
      retryAfter: new Date(1_700_000_000_000 + 420_000).toUTCString(),
    },
    { status: 429, retryAfter: "86400" },
  ]);
  const done = svc.notifyAll(1, "notice", "pho");
  expect(await clock.nextRetry()).toBe(120_000);
  // Named as a moment: 120 s of the 420 s have passed.
  expect(await clock.nextRetry()).toBe(300_000);
  expect(await clock.nextRetry()).toBe(15 * 60_000);
  await done;
  expect(calls).toHaveLength(4);
});

test("a push is given up after a few tries, and never sent past its time to live", async () => {
  const down = await flakyService(
    Array.from({ length: 20 }, () => ({ status: 500 })),
  );
  const done = down.svc.notifyAll(1, "notice", "pho");
  for (let i = 0; i < 4; i++) await down.clock.nextRetry();
  await done;
  expect(down.calls).toHaveLength(5);

  // Held back by Retry-After each time, the pushes queued behind the first
  // outlive their hour.
  const busy = await flakyService(
    Array.from({ length: 20 }, () => ({ status: 429, retryAfter: "900" })),
  );
  const all = Promise.all(
    ["one", "two"].map((notice) => busy.svc.notifyAll(1, notice, "pho")),
  );
  const start = busy.clock.now;
  for (let i = 0; i < 3; i++) await busy.clock.nextRetry();
  // 45 min on, another 15 would end past the hour: "one" is given up, "two"
  // gets the try it has left.
  await all;
  expect(busy.clock.now - start).toBe(45 * 60_000);
  expect(await busy.sent()).toEqual(["one", "one", "one", "one", "two"]);
});

test("a clear sent while its notice waits for another try lands after it", async () => {
  const { svc, clock, sent } = await flakyService([{ status: 503 }]);
  const notice = svc.notifyAll(1, "notice", "pho");
  const clear = svc.notifyAll(1, "clear", "pho");
  await clock.nextRetry();
  await Promise.all([notice, clear]);
  expect(await sent()).toEqual(["notice", "notice", "clear"]);
});

test("a push waiting for another try is dropped when its device is signed out everywhere, or the server stops", async () => {
  const out = await flakyService([{ status: 503 }]);
  const retired = out.svc.notifyAll(1, "notice", "pho");
  await out.clock.retryWaits();
  // Signed in again since: the old notice is not for the new sign-in.
  await out.store.add(out.sub, 2, "pho");
  await out.clock.nextRetry();
  await retired;
  expect(out.calls).toHaveLength(1);

  const stopped = await flakyService([{ status: 503 }]);
  const pending = stopped.svc.notifyAll(1, "notice", "pho");
  await stopped.clock.retryWaits();
  stopped.svc.stop();
  await pending;
  expect(stopped.calls).toHaveLength(1);
});

test("a refusal is logged with its status and the push service, never the endpoint that wakes the device", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { svc, store, clock } = await flakyService([
      { status: 403 },
      "unreachable",
    ]);
    await svc.notifyAll(1, "notice", "pho");
    // Refused for good: not sent again, and the subscription stays.
    expect(store.list()).toHaveLength(1);
    const retried = svc.notifyAll(1, "notice", "pho");
    await clock.nextRetry();
    await retried;
    const lines = log.mock.calls.map((call) => call.join(" "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("https://fcm.googleapis.com");
    expect(lines[0]).toContain("403");
    expect(lines.join("\n")).not.toContain("/fcm/send/aaa");
  } finally {
    log.mockRestore();
  }
});
