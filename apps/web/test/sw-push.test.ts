import { expect, test } from "bun:test";
import {
  clientSessionKeys,
  newIdentity,
  notifyKey,
  serverSessionKeys,
} from "@omp-remote/crypto";
import {
  type NotifyNotice,
  type SealedFrame,
  sealNotice,
} from "@omp-remote/protocol";
import type { BadgeApi } from "../src/core/app-badge";
import {
  DISMISSED_NOTICES_MAX,
  DismissedNotices,
  type SeenReceivers,
} from "../src/core/dismissed-notices";
import { PENDING_TAP_MAX_AGE_MS, PendingTap } from "../src/core/pending-tap";
import {
  PREFS_CACHE,
  readNotifyDetail,
  readNotifyKeys,
  readQuietWhileOpen,
  saveNotifyDetail,
  saveNotifyKeys,
  staleShellCaches,
} from "../src/core/sw-caches";
import {
  ATTENTION_BODY,
  ATTENTION_TAG,
  ATTENTION_TITLE,
  type ClientsLike,
  type NotificationShower,
  type NotificationSpec,
  type NotificationTarget,
  QUIET_TAG,
  SETTLED_BODY,
  type TapDeps,
  type WindowClientLike,
  type WorkerMessage,
  closeLeftovers,
  handlePush,
  openFromNotification,
  openSessionTarget,
  openSessionUrl,
  reportDismissed,
} from "../src/core/sw-push";
import { fakeCaches } from "./fixtures/fake-push";

interface Shown {
  title: string;
  options: NotificationSpec;
  closed: boolean;
}

function expectSingleNotification(shown: Shown[]): {
  title: string;
  options: NotificationSpec;
} {
  expect(shown).toHaveLength(1);
  const first = shown[0];
  if (first === undefined) throw new Error("no notification");
  return { title: first.title, options: first.options };
}

/** A registration keeping every notification it showed, open until closed. */
function fakeRegistration() {
  const shown: Shown[] = [];
  const registration: NotificationShower = {
    async showNotification(title, options) {
      // A new notification under a tag already showing replaces it.
      for (const earlier of shown)
        if (earlier.options.tag === options.tag) earlier.closed = true;
      shown.push({ title, options, closed: false });
    },
    async getNotifications(filter) {
      return shown
        .filter(({ closed, options }) => {
          if (closed) return false;
          if (filter === undefined) return true;
          return options.tag === filter.tag;
        })
        .map((notification) => ({
          tag: notification.options.tag,
          title: notification.title,
          body: notification.options.body,
          data: notification.options.data,
          close: () => {
            notification.closed = true;
          },
        }));
    },
  };
  return { registration, shown };
}

/** This app's windows in the browser; one the worker doesn't control yet shows only to `includeUncontrolled`. */
function fakeClients(
  windows: readonly { visible: boolean; controlled?: boolean }[],
): ClientsLike {
  return {
    async matchAll({ includeUncontrolled }) {
      return windows
        .filter(({ controlled = true }) => controlled || includeUncontrolled)
        .map(
          ({ visible }): WindowClientLike => ({
            visibilityState: visible ? "visible" : "hidden",
            focus: async () => undefined,
            postMessage: () => {},
          }),
        );
    },
    async openWindow() {
      return null;
    },
  };
}

/** A window of the app that records what the worker does to it. */
function recordingWindow() {
  const seen: { focused: number; messages: WorkerMessage[] } = {
    focused: 0,
    messages: [],
  };
  const window: WindowClientLike = {
    visibilityState: "hidden",
    async focus() {
      seen.focused += 1;
      return undefined;
    },
    postMessage(message) {
      seen.messages.push(message);
    },
  };
  return { window, seen };
}

/** The app's windows (`open`), recording the address a new one opens at. */
function recordingClients(open: readonly WindowClientLike[]) {
  const opened: string[] = [];
  const clients: ClientsLike = {
    async matchAll() {
      return open;
    },
    async openWindow(url) {
      opened.push(url);
      return null;
    },
  };
  return { clients, opened };
}

/** A worker's tap handling over `clients`, recording the taps it kept for the page. */
function tapDeps(clients: ClientsLike) {
  const recorded: NotificationTarget[] = [];
  const deps: TapDeps = {
    clients,
    async recordTap(target) {
      recorded.push(target);
    },
    log: () => {},
  };
  return { deps, recorded };
}

const ICONS = { icon: "/icons/icon-192.png", badge: "/icons/badge-96.png" };
/** The one generic attention notification, still showing. */
const GENERIC = {
  title: ATTENTION_TITLE,
  options: {
    body: ATTENTION_BODY,
    tag: ATTENTION_TAG,
    renotify: true,
    ...ICONS,
  },
  closed: false,
};
/** The worker's clock when a test starts, in epoch milliseconds. */
const NOW = 1_000_000;
/** How long after its push event the worker runs a push's sweep. */
const SWEEP_DELAY_MS = 3_000;
/**
 * A push that shows nothing new: shown silently under the quiet tag, and left
 * showing until a sweep once it is a second old closes it. What it says is only
 * what is true: its session's notification, or that nothing waits.
 */
function quieted(
  title: string,
  body: string,
  data?: { machineId: string; sessionId: string },
  shownAt = NOW,
) {
  return {
    title,
    options: {
      body,
      tag: QUIET_TAG,
      silent: true,
      ...ICONS,
      data: { ...data, shownAt },
    },
    closed: false,
  };
}
/** A quiet push this device can't open: it names no session, so nothing waits. */
const QUIETED_UNNAMED = quieted(ATTENTION_TITLE, SETTLED_BODY);

/** A worker that keeps no sweep, a log that keeps quiet, and a clock stopped at `NOW`. */
const NO_SWEEP = { afterPush: () => {}, log: () => {}, now: () => NOW };

/**
 * The worker's clock, and the sweeps pushes ask for. `eventsOver` moves the
 * clock on by the sweep delay and runs every sweep; `nextSweep` runs only the
 * oldest, where the clock stands.
 */
function sweepHooks() {
  const clock = { now: NOW };
  const sweeps: (() => Promise<void>)[] = [];
  const hooks = {
    afterPush: (sweep: () => Promise<void>) => {
      sweeps.push(sweep);
    },
    log: () => {},
    now: () => clock.now,
  };
  const nextSweep = async (): Promise<void> => {
    await sweeps.shift()?.();
  };
  const eventsOver = async (): Promise<void> => {
    clock.now += SWEEP_DELAY_MS;
    for (const sweep of sweeps.splice(0)) await sweep();
  };
  return { hooks, clock, nextSweep, eventsOver };
}

/** The generic notification of a push this device can't open, shown by `registration` at `now`. */
async function genericPush(
  registration: NotificationShower,
  now: number,
): Promise<void> {
  await handlePush(
    {
      clients: fakeClients([]),
      registration,
      quietWhileOpen: async () => true,
      notifyKeys: async () => new Map(),
      notifyDetail: async () => "preview",
      forgetDismissed: async () => undefined,
      ...NO_SWEEP,
      now: () => now,
    },
    undefined,
  );
}

/** How a test sets up its paired worker. */
interface WorkerOpts {
  quietWhileOpen?: boolean;
  notifyDetail?: "private" | "session" | "preview";
  badge?: BadgeApi;
}

/**
 * Machine m1 paired with this phone as the agent and the page each hold it:
 * the agent seals notices with `notifyKey(tx)`; the page saved
 * `notifyKey(rx)` for the worker, with the name it shows ("Laptop").
 */
async function pairedWorker(opts: WorkerOpts = {}) {
  const phone = await newIdentity();
  const host = await newIdentity();
  const phoneKeys = await clientSessionKeys(phone, host.publicKey);
  const hostKeys = await serverSessionKeys(host, phone.publicKey);
  const agentKey = await notifyKey(hostKeys.tx);
  const storage = fakeCaches();
  await saveNotifyKeys(
    storage.caches,
    new Map([["m1", { key: await notifyKey(phoneKeys.rx), label: "Laptop" }]]),
  );
  if (opts.notifyDetail !== undefined) {
    await saveNotifyDetail(storage.caches, opts.notifyDetail);
  }
  const { registration, shown } = fakeRegistration();
  const dismissed = new DismissedNotices(storage.caches);
  const { hooks, clock, nextSweep, eventsOver } = sweepHooks();
  const push = (
    notice: NotifyNotice,
    windows: readonly { visible: boolean }[] = [],
  ) =>
    sealNotice(agentKey, "m1", notice).then((envelope) =>
      handlePush(
        {
          clients: fakeClients(windows),
          registration,
          quietWhileOpen: async () => opts.quietWhileOpen ?? true,
          notifyKeys: () => readNotifyKeys(storage.caches),
          notifyDetail: () => readNotifyDetail(storage.caches),
          forgetDismissed: (target) => dismissed.forget(target),
          badge: opts.badge,
          ...hooks,
        },
        JSON.stringify(envelope),
      ),
    );
  return {
    push,
    registration,
    shown,
    agentKey,
    storage,
    dismissed,
    clock,
    nextSweep,
    eventsOver,
  };
}

test("an attention notice shows its session's notification: named after it, where it runs and what it waits for", async () => {
  const { push, shown } = await pairedWorker();
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix the login bug",
    project: "omp-remote",
    detail: "Which branch should I use?",
  });
  expect(shown).toEqual([
    {
      title: "Fix the login bug",
      options: {
        body: "Laptop · omp-remote\nQuestion: Which branch should I use?",
        tag: "session:m1:s1",
        renotify: true,
        ...ICONS,
        data: { machineId: "m1", sessionId: "s1" },
      },
      closed: false,
    },
  ]);

  // An untitled session goes by its project; no detail, no colon. The same
  // session's next notice replaces its notification.
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "approval",
    title: "",
    project: "omp-remote",
    detail: "",
  });
  await push({
    kind: "attention",
    sessionId: "s2",
    reason: "idle",
    title: "",
    project: "",
    detail: "",
  });
  expect(
    shown
      .filter(({ closed }) => !closed)
      .map(({ title, options }) => [title, options.tag, options.body]),
  ).toEqual([
    ["omp-remote", "session:m1:s1", "Laptop · omp-remote\nNeeds approval"],
    ["Session", "session:m1:s2", "Laptop"],
  ]);
});

test("notification detail: preview shows full text (default)", async () => {
  const { push, shown } = await pairedWorker();
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix the login bug",
    project: "omp-remote",
    detail: "Which branch should I use?",
  });
  const { title, options } = expectSingleNotification(shown);
  expect(title).toBe("Fix the login bug");
  expect(options.body).toBe(
    "Laptop · omp-remote\nQuestion: Which branch should I use?",
  );
});

test("a turn that ended in an error says so: with its cause in preview, alone in session detail", async () => {
  const bodyOf = async (
    detail: string,
    notifyDetail: "preview" | "session" = "preview",
  ) => {
    const { push, shown } = await pairedWorker({ notifyDetail });
    await push({
      kind: "attention",
      sessionId: "s1",
      reason: "idle",
      title: "Fix the login bug",
      project: "omp-remote",
      detail,
      failed: true,
    });
    return expectSingleNotification(shown).options.body;
  };
  const cause = "Usage limit reached (429)";
  expect(await bodyOf(cause)).toBe(
    "Laptop · omp-remote\nTurn failed: Usage limit reached (429)",
  );
  // An error with no known cause is titled the same: said once.
  expect(await bodyOf("Turn failed")).toBe("Laptop · omp-remote\nTurn failed");
  expect(await bodyOf(cause, "session")).toBe(
    "Laptop · omp-remote\nTurn failed",
  );
});

test("notification detail: session shows reason only, no detail text", async () => {
  const { push, shown } = await pairedWorker({ notifyDetail: "session" });
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix the login bug",
    project: "omp-remote",
    detail: "Which branch should I use?",
  });
  const { title, options } = expectSingleNotification(shown);
  expect(title).toBe("Fix the login bug");
  expect(options.body).toBe("Laptop · omp-remote\nQuestion");
});

test("notification detail: private shows generic title and body", async () => {
  const { push, shown } = await pairedWorker({ notifyDetail: "private" });
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix the login bug",
    project: "omp-remote",
    detail: "Which branch should I use?",
  });
  const { title, options } = expectSingleNotification(shown);
  expect(title).toBe(ATTENTION_TITLE);
  expect(options.body).toBe(ATTENTION_BODY);
});

test("notification detail: tag and data are identical across levels", async () => {
  const notice = {
    kind: "attention" as const,
    sessionId: "s1",
    reason: "question" as const,
    title: "Fix the login bug",
    project: "omp-remote",
    detail: "Which branch?",
  };

  const levels = ["private", "session", "preview"] as const;
  const tags: string[] = [];
  const serializedData: string[] = [];
  for (const level of levels) {
    const { push, shown } = await pairedWorker({ notifyDetail: level });
    await push(notice);
    const { options } = expectSingleNotification(shown);
    tags.push(options.tag);
    serializedData.push(JSON.stringify(options.data));
  }
  expect(tags.every((t) => t === tags[0])).toBe(true);
  expect(serializedData.every((d) => d === serializedData[0])).toBe(true);
  expect(tags[0]).toBe("session:m1:s1");
});

test("default detail is preview when pref is missing", async () => {
  const { push, shown } = await pairedWorker();
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix bug",
    project: "app",
    detail: "Which branch?",
  });
  const { title, options } = expectSingleNotification(shown);
  expect(title).toBe("Fix bug");
  expect(options.body).toContain("Which branch?");
});

test("unreadable detail pref falls back to preview", async () => {
  const { push, shown, storage } = await pairedWorker();
  // Corrupt the pref: save an invalid value
  const prefs = await storage.caches.open(PREFS_CACHE);
  await prefs.put("/__prefs/notify-detail", new Response("garbage"));
  await push({
    kind: "attention",
    sessionId: "s1",
    reason: "question",
    title: "Fix bug",
    project: "app",
    detail: "Which branch?",
  });
  const { title, options } = expectSingleNotification(shown);
  expect(title).toBe("Fix bug");
  expect(options.body).toContain("Which branch?");
});

test("with quiet on, an attention notice while a window is on screen is shown silently with its session's content, and left for the sweep", async () => {
  const { push, shown } = await pairedWorker();
  await push(
    {
      kind: "attention",
      sessionId: "s1",
      reason: "idle",
      title: "T",
      project: "p",
      detail: "",
    },
    // A page the worker doesn't control yet counts too (see fakeClients).
    [{ visible: false }, { visible: true }],
  );
  // It reads as the session's own notification, and a tap on it opens the session.
  expect(shown).toEqual([
    quieted("T", "Laptop · p", {
      machineId: "m1",
      sessionId: "s1",
    }),
  ]);
});

test("a clear notice closes only its session's notification, and still shows a quiet one saying it no longer waits", async () => {
  for (const windows of [[], [{ visible: false }], [{ visible: true }]]) {
    const { push, registration, shown } = await pairedWorker();
    const attention = (sessionId: string) =>
      push({
        kind: "attention",
        sessionId,
        reason: "idle",
        title: sessionId,
        project: "p",
        detail: "",
      });
    await attention("s1");
    await attention("s2");
    // The generic notification of an undecodable push, from before.
    await genericPush(registration, NOW);
    await push({ kind: "clear", sessionId: "s1" }, windows);
    const openAfterClear = shown.filter(({ closed }) => !closed);
    expect(openAfterClear.map(({ options }) => options.tag)).toEqual([
      "session:m1:s2",
      ATTENTION_TAG,
      QUIET_TAG,
    ]);
    // Closing one is not showing one: every push shows its own, even with a
    // window of the app on screen, or WebKit drops the subscription. It says
    // the session no longer waits, under the closed notification's title.
    expect(shown.at(-1)).toEqual(
      quieted("s1", SETTLED_BODY, { machineId: "m1", sessionId: "s1" }),
    );
  }
});

test("a clear finding its notification already gone never says a session waits", async () => {
  for (const windows of [[], [{ visible: true }]]) {
    const { push, shown } = await pairedWorker();
    // The user swiped the notification away before the session was answered.
    await push({ kind: "clear", sessionId: "s1" }, windows);
    expect(shown).toEqual([
      quieted("Laptop", SETTLED_BODY, { machineId: "m1", sessionId: "s1" }),
    ]);
  }
});

test("a push this device can't open raises the generic notification", async () => {
  const { registration, shown, agentKey, storage } = await pairedWorker();
  const sealed = await sealNotice(agentKey, "m1", {
    kind: "clear",
    sessionId: "s1",
  });
  const stranger = await sealNotice(
    await notifyKey(crypto.getRandomValues(new Uint8Array(32))),
    "m1",
    { kind: "clear", sessionId: "s1" },
  );
  const payloads = [
    undefined, // an older agent's push carries no data
    "not json",
    JSON.stringify({ hello: "world" }),
    JSON.stringify({ ...sealed, m: "m2" }), // a machine not paired here
    JSON.stringify(stranger), // sealed with another pairing's key
    // Altered in transit: its first character changed.
    JSON.stringify({
      ...sealed,
      ct: `${sealed.ct.startsWith("A") ? "B" : "A"}${sealed.ct.slice(1)}`,
    }),
  ];
  for (const payload of payloads) {
    shown.length = 0;
    await handlePush(
      {
        clients: fakeClients([{ visible: false }]),
        registration,
        quietWhileOpen: async () => true,
        notifyKeys: () => readNotifyKeys(storage.caches),
        notifyDetail: () => readNotifyDetail(storage.caches),
        forgetDismissed: async () => undefined,
        ...NO_SWEEP,
      },
      payload,
    );
    expect(shown).toEqual([GENERIC]);
  }
});

test("a worker whose saved keys are missing or unreadable opens nothing", async () => {
  expect(await readNotifyKeys(fakeCaches().caches)).toEqual(new Map());
  expect(await readNotifyKeys(fakeCaches({ unreadable: true }).caches)).toEqual(
    new Map(),
  );
});

test("a failed window lookup still raises the generic notification", async () => {
  const { registration, shown } = fakeRegistration();
  await handlePush(
    {
      clients: {
        matchAll: () => Promise.reject(new Error("worker shutting down")),
        openWindow: async () => null,
      },
      registration,
      quietWhileOpen: async () => true,
      notifyKeys: async () => new Map(),
      notifyDetail: () => readNotifyDetail(fakeCaches().caches),
      forgetDismissed: async () => undefined,
      ...NO_SWEEP,
    },
    undefined,
  );
  expect(shown).toEqual([GENERIC]);
});

test("with quiet on, a push while a window is on screen is shown silently and left for the sweep", async () => {
  const { registration, shown } = fakeRegistration();
  const { hooks, eventsOver } = sweepHooks();
  const deps = (
    windows: readonly { visible: boolean; controlled?: boolean }[],
  ) => ({
    clients: fakeClients(windows),
    registration,
    quietWhileOpen: async () => true,
    notifyKeys: async () => new Map(),
    notifyDetail: () => readNotifyDetail(fakeCaches().caches),
    forgetDismissed: async () => undefined,
    ...hooks,
  });
  // An attention notification from before the app came on screen.
  await handlePush(deps([]), undefined);

  // A page the worker doesn't control yet (a first load, a hard reload) counts too.
  await handlePush(
    deps([{ visible: false }, { visible: true, controlled: false }]),
    undefined,
  );
  // Every push shows a notification, so no browser drops the subscription for
  // pushes that show nothing: this one silently. No attention notification is
  // added, and the earlier one stays.
  expect(shown).toEqual([GENERIC, QUIETED_UNNAMED]);

  await eventsOver();
  expect(shown).toEqual([GENERIC, { ...QUIETED_UNNAMED, closed: true }]);
});

test("with quiet off, a push while the app is on screen raises its notification", async () => {
  const { registration, shown } = fakeRegistration();
  await handlePush(
    {
      clients: fakeClients([{ visible: true }]),
      registration,
      quietWhileOpen: async () => false,
      notifyKeys: async () => new Map(),
      notifyDetail: () => readNotifyDetail(fakeCaches().caches),
      forgetDismissed: async () => undefined,
      ...NO_SWEEP,
    },
    undefined,
  );
  expect(shown).toEqual([GENERIC]);

  const worker = await pairedWorker({ quietWhileOpen: false });
  await worker.push(
    {
      kind: "attention",
      sessionId: "s1",
      reason: "idle",
      title: "T",
      project: "",
      detail: "",
    },
    [{ visible: true }],
  );
  expect(worker.shown.map(({ options }) => options.tag)).toEqual([
    "session:m1:s1",
  ]);
});

test("a device that never saved the quiet choice, or can't read it, has quiet on", async () => {
  for (const storage of [fakeCaches(), fakeCaches({ unreadable: true })]) {
    const { registration, shown } = fakeRegistration();
    await handlePush(
      {
        clients: fakeClients([{ visible: true }]),
        registration,
        quietWhileOpen: () => readQuietWhileOpen(storage.caches),
        notifyKeys: () => readNotifyKeys(storage.caches),
        notifyDetail: () => readNotifyDetail(storage.caches),
        forgetDismissed: async () => undefined,
        ...NO_SWEEP,
      },
      undefined,
    );
    expect(shown).toEqual([QUIETED_UNNAMED]);
  }
});

test("activating a deploy deletes the shells of earlier deploys and keeps the prefs cache", () => {
  expect(
    staleShellCaches(
      ["omp-remote-shell-1111111", PREFS_CACHE, "omp-remote-shell-2222222"],
      "omp-remote-shell-2222222",
    ),
  ).toEqual(["omp-remote-shell-1111111"]);
});

test("a tap on a session's notification opens that session in the open window", async () => {
  const { window, seen } = recordingWindow();
  const { clients } = recordingClients([window]);
  const { deps, recorded } = tapDeps(clients);
  await openFromNotification(deps, { machineId: "m1", sessionId: "s1" });
  expect(seen.focused).toBe(1);
  expect(seen.messages).toEqual([
    { type: "open-session", machineId: "m1", sessionId: "s1" },
  ]);
  // Kept for the page as well: the message may reach no page on Android.
  expect(recorded).toEqual([{ machineId: "m1", sessionId: "s1" }]);
});

test("a tap on a quiet notification a push left opens its session, as its session's notification would", async () => {
  const { push, shown } = await pairedWorker();
  const left: unknown[] = [];
  // The session's own content shown quietly, then a clear's "no longer waiting".
  await push(
    {
      kind: "attention",
      sessionId: "s1",
      reason: "idle",
      title: "T",
      project: "p",
      detail: "",
    },
    [{ visible: true }],
  );
  left.push(shown.at(-1)?.options.data);
  await push({ kind: "clear", sessionId: "s2" });
  left.push(shown.at(-1)?.options.data);
  expect(shown.map(({ options }) => options.tag)).toEqual([
    QUIET_TAG,
    QUIET_TAG,
  ]);

  const { window, seen } = recordingWindow();
  const { clients } = recordingClients([window]);
  const { deps, recorded } = tapDeps(clients);
  for (const data of left) await openFromNotification(deps, data);
  expect(seen.messages).toEqual([
    { type: "open-session", machineId: "m1", sessionId: "s1" },
    { type: "open-session", machineId: "m1", sessionId: "s2" },
  ]);
  expect(recorded).toEqual([
    { machineId: "m1", sessionId: "s1" },
    { machineId: "m1", sessionId: "s2" },
  ]);
});

test("a tap with no window open starts a new one on the session", async () => {
  const { clients, opened } = recordingClients([]);
  const { deps, recorded } = tapDeps(clients);
  await openFromNotification(deps, { machineId: "m1", sessionId: "s1" });
  expect(opened).toEqual([
    openSessionUrl({ machineId: "m1", sessionId: "s1" }),
  ]);
  // Android may bring an existing app task forward without this address.
  expect(recorded).toEqual([{ machineId: "m1", sessionId: "s1" }]);
});

test("a tap on the generic notification just brings the app forward", async () => {
  const { window, seen } = recordingWindow();
  const { clients } = recordingClients([window]);
  const open = tapDeps(clients);
  await openFromNotification(open.deps, {});
  expect(seen.focused).toBe(1);
  expect(seen.messages).toEqual([]);

  // With no window open, it opens one on the list.
  const none = recordingClients([]);
  const closed = tapDeps(none.clients);
  await openFromNotification(closed.deps, undefined);
  expect(none.opened).toEqual(["/"]);
  // No session to open, so nothing is kept for the page.
  expect([...open.recorded, ...closed.recorded]).toEqual([]);
});

test("the page takes a tapped session once, and never a stale or damaged one", async () => {
  let now = 1_000_000;
  const storage = fakeCaches();
  const worker = new PendingTap(
    storage.caches,
    () => now,
    () => {},
  );
  const page = new PendingTap(
    storage.caches,
    () => now,
    () => {},
  );
  const target = { machineId: "m1", sessionId: "s1" };

  expect(await page.take()).toBeUndefined();
  await worker.record(target);
  expect(await page.take()).toEqual(target);
  // Load, screen and message each take it; only the first opens the session.
  expect(await page.take()).toBeUndefined();

  // A tap the page never took does not hijack a later launch.
  await worker.record(target);
  now += PENDING_TAP_MAX_AGE_MS + 1;
  expect(await page.take()).toBeUndefined();

  const prefs = await storage.caches.open(PREFS_CACHE);
  await prefs.put("/__prefs/pending-tap", new Response("{not json"));
  expect(await page.take()).toBeUndefined();

  // Storage the page can't read loses the tap instead of throwing.
  const denied = new PendingTap(
    fakeCaches({ unreadable: true }).caches,
    () => now,
    () => {},
  );
  expect(await denied.take()).toBeUndefined();
});

test("the page reads a tapped session from its address only for a machine paired here", () => {
  expect(openSessionTarget("?open=m1:s1", ["m1", "m2"])).toEqual({
    machineId: "m1",
    sessionId: "s1",
  });
  // A machine not paired here: the address is read, but the notification is not opened.
  expect(openSessionTarget("?open=m3:s1", ["m1", "m2"])).toBeUndefined();
  // A machine id may contain colons: the longest paired id that fits wins.
  expect(openSessionTarget("?open=a:b:s1", ["a", "a:b"])).toEqual({
    machineId: "a:b",
    sessionId: "s1",
  });
  // The address a tapped notification opens reads back as its session, colons
  // in either id and all.
  const address = openSessionUrl({ machineId: "lab:2", sessionId: "s:1" });
  expect(
    openSessionTarget(address.slice(address.indexOf("?")), ["lab", "lab:2"]),
  ).toEqual({ machineId: "lab:2", sessionId: "s:1" });
  expect(openSessionTarget("", ["m1"])).toBeUndefined();
});

/** An app badge recording each number it is set to; a clear is 0. */
function recordingBadge(opts: { refuse?: boolean } = {}) {
  const set: number[] = [];
  const badge: BadgeApi = {
    async setAppBadge(contents) {
      if (opts.refuse) throw new Error("not allowed");
      set.push(contents ?? 0);
    },
    async clearAppBadge() {
      if (opts.refuse) throw new Error("not allowed");
      set.push(0);
    },
  };
  return { badge, set };
}

test("each session notification shown or closed sets the app badge to the sessions with one showing", async () => {
  const { badge, set } = recordingBadge();
  const { push, registration } = await pairedWorker({ badge });
  const attention = (
    sessionId: string,
    windows: readonly { visible: boolean }[] = [],
  ) =>
    push(
      {
        kind: "attention",
        sessionId,
        reason: "idle",
        title: sessionId,
        project: "p",
        detail: "",
      },
      windows,
    );
  await attention("s1");
  await attention("s2");
  // The same session's next notice replaces its notification.
  await attention("s2");
  // The generic notification names no session, and a quieted push shows
  // none (the page on screen keeps the badge): neither sets it.
  await handlePush(
    {
      clients: fakeClients([]),
      registration,
      quietWhileOpen: async () => true,
      notifyKeys: async () => new Map(),
      notifyDetail: async () => "preview",
      forgetDismissed: async () => undefined,
      ...NO_SWEEP,
      badge,
    },
    undefined,
  );
  await attention("s3", [{ visible: true }]);
  expect(set).toEqual([1, 2, 2]);

  await push({ kind: "clear", sessionId: "s1" });
  await push({ kind: "clear", sessionId: "s2" });
  expect(set).toEqual([1, 2, 2, 1, 0]);
});

test("a worker whose badge is refused still shows and closes notifications", async () => {
  const { badge, set } = recordingBadge({ refuse: true });
  const { push, shown } = await pairedWorker({ badge });
  for (const sessionId of ["s1", "s2"])
    await push({
      kind: "attention",
      sessionId,
      reason: "idle",
      title: "T",
      project: "p",
      detail: "",
    });
  await push({ kind: "clear", sessionId: "s1" });
  expect(set).toEqual([]);
  expect(shown[0]?.options.tag).toBe("session:m1:s1");
  expect(shown[0]?.closed).toBe(true);
});

/** A worker with a question waiting per session, and what it shows. */
async function questionWorker(opts: WorkerOpts = {}) {
  const worker = await pairedWorker(opts);
  const open = () => worker.shown.filter(({ closed }) => !closed);
  const attention = (
    sessionId: string,
    windows: readonly { visible: boolean }[] = [],
  ) =>
    worker.push(
      {
        kind: "attention",
        sessionId,
        reason: "question",
        title: `Fix ${sessionId}`,
        project: "omp-remote",
        detail: "Which branch?",
      },
      windows,
    );
  const clear = (
    sessionId: string,
    windows: readonly { visible: boolean }[] = [],
  ) => worker.push({ kind: "clear", sessionId }, windows);
  return { ...worker, open, attention, clear };
}

test("a quiet push and a clear each leave a quiet notification showing when their push event ends, and the sweep then closes it", async () => {
  const { open, attention, clear, eventsOver } = await questionWorker();
  const showingTags = () => open().map(({ options }) => options.tag);

  // The app on screen with quiet on: nothing to show but the browser's count.
  await attention("s1", [{ visible: true }]);
  expect(showingTags()).toEqual([QUIET_TAG]);
  await eventsOver();
  expect(showingTags()).toEqual([]);

  // A clear closes its session's notification, and leaves a quiet one.
  await attention("s2");
  await clear("s2");
  expect(showingTags()).toEqual([QUIET_TAG]);
  await eventsOver();
  expect(showingTags()).toEqual([]);
});

test("closeLeftovers closes the quiet notifications a second old and leaves the sessions' and the generic one", async () => {
  const { open, attention, clear, registration, clock } =
    await questionWorker();
  const showingTags = () => open().map(({ options }) => options.tag);
  await attention("s1");
  await genericPush(registration, clock.now);
  await clear("gone");
  expect(showingTags()).toEqual(["session:m1:s1", ATTENTION_TAG, QUIET_TAG]);
  clock.now += SWEEP_DELAY_MS;
  await closeLeftovers(registration, clock.now);
  expect(showingTags()).toEqual(["session:m1:s1", ATTENTION_TAG]);

  // One an earlier build showed carries no time, and one from a clock since
  // moved back a time ahead of now: both go, however new.
  const quiet = { body: SETTLED_BODY, tag: QUIET_TAG, silent: true };
  await registration.showNotification("Fix", quiet);
  await closeLeftovers(registration, clock.now);
  expect(showingTags()).toEqual(["session:m1:s1", ATTENTION_TAG]);
  await registration.showNotification("Fix", {
    ...quiet,
    data: { shownAt: clock.now + SWEEP_DELAY_MS },
  });
  await closeLeftovers(registration, clock.now);
  expect(showingTags()).toEqual(["session:m1:s1", ATTENTION_TAG]);
});

test("a push that shows a session's or the generic notification closes the quiet one an earlier push left", async () => {
  const { open, attention, clear, registration, clock } =
    await questionWorker();
  const showingTags = () => open().map(({ options }) => options.tag);
  await clear("gone");
  expect(showingTags()).toEqual([QUIET_TAG]);
  clock.now += SWEEP_DELAY_MS;
  await attention("s1");
  expect(showingTags()).toEqual(["session:m1:s1"]);

  await attention("s2", [{ visible: true }]);
  expect(showingTags()).toEqual(["session:m1:s1", QUIET_TAG]);
  clock.now += SWEEP_DELAY_MS;
  await genericPush(registration, clock.now);
  expect(showingTags()).toEqual(["session:m1:s1", ATTENTION_TAG]);
});

test("a sweep leaves the quiet notification a later push showed less than a second before it, and that push's own sweep closes it", async () => {
  const { open, attention, clock, nextSweep, eventsOver } =
    await questionWorker();
  const showingTitles = () => open().map(({ title }) => title);
  // Push A, then push B about three seconds on, each quiet.
  await attention("s1", [{ visible: true }]);
  clock.now += SWEEP_DELAY_MS;
  await attention("s2", [{ visible: true }]);
  // A's sweep reaches B's notification before Android has posted it: a close
  // now would orphan it.
  clock.now += 67;
  await nextSweep();
  expect(showingTitles()).toEqual(["Fix s2"]);
  // B's own sweep, a full delay after B, closes it.
  await eventsOver();
  expect(open()).toEqual([]);
});

/** Every machine's channel ready (or those `ready` names), recording the frames each is sent. */
function recordingMachines(ready: (machineId: string) => boolean = () => true) {
  const sent: { machineId: string; frame: SealedFrame }[] = [];
  const machines: SeenReceivers = {
    channelReady: ready,
    channelFor: (machineId) => ({
      sendFrame: (frame) => {
        sent.push({ machineId, frame });
      },
    }),
  };
  return { machines, sent };
}

test("dismissing a session's notification is recorded for the page and told to the open windows; quiet and generic ones are not", async () => {
  const { push, registration, shown, dismissed } = await pairedWorker();
  const attention = (
    sessionId: string,
    windows: readonly { visible: boolean }[] = [],
  ) =>
    push(
      {
        kind: "attention",
        sessionId,
        reason: "question",
        title: sessionId,
        project: "p",
        detail: "",
      },
      windows,
    );
  await attention("s1"); // a session's notification, still waiting
  await attention("s2", [{ visible: true }]); // quiet, with its session's content
  await push({ kind: "clear", sessionId: "s3" }); // quiet, its session named
  await genericPush(registration, NOW); // the generic one

  // The quiet ones carry a session to open; only their tag tells them apart.
  expect(shown.map(({ options }) => options.tag)).toEqual([
    "session:m1:s1",
    QUIET_TAG,
    QUIET_TAG,
    ATTENTION_TAG,
  ]);
  expect(shown[1]?.options.data).toEqual({
    machineId: "m1",
    sessionId: "s2",
    shownAt: NOW,
  });
  expect(shown[2]?.options.data).toEqual({
    machineId: "m1",
    sessionId: "s3",
    shownAt: NOW,
  });

  const { window, seen } = recordingWindow();
  const { clients } = recordingClients([window]);
  // The user swipes each away, in turn.
  for (const { options } of shown)
    await reportDismissed(
      { clients, recordDismissed: (target) => dismissed.record(target) },
      { tag: options.tag, data: options.data },
    );

  expect(seen.messages).toEqual([
    { type: "notice-dismissed", machineId: "m1", sessionId: "s1" },
  ]);
  const { machines, sent } = recordingMachines();
  await dismissed.report(machines);
  expect(sent).toEqual([
    { machineId: "m1", frame: { t: "noticeSeen", sessionId: "s1" } },
  ]);
});

test("a new notice for a session supersedes the dismissal of its last one, so the page never reports the new one seen", async () => {
  const { push, shown, dismissed } = await pairedWorker();
  const attention = (
    sessionId: string,
    windows: readonly { visible: boolean }[] = [],
  ) =>
    push(
      {
        kind: "attention",
        sessionId,
        reason: "idle",
        title: sessionId,
        project: "p",
        detail: "",
      },
      windows,
    );
  await attention("s1");
  await attention("s2");
  const { clients } = recordingClients([]);
  for (const { options } of shown)
    await reportDismissed(
      { clients, recordDismissed: (target) => dismissed.record(target) },
      { tag: options.tag, data: options.data },
    );
  // s1 waits again: shown, or quiet while the app is on screen.
  await attention("s1");
  await attention("s2", [{ visible: true }]);

  const { machines, sent } = recordingMachines();
  await dismissed.report(machines);
  expect(sent).toEqual([]);
});

test("the dismissal record keeps the newest, each session once, and only what the page could not tell yet", async () => {
  const storage = fakeCaches();
  const dismissed = new DismissedNotices(storage.caches);
  const past = DISMISSED_NOTICES_MAX + 8;
  // A "clear all" dismisses every one at once: each lands, and past the
  // bound the oldest go (s0..s7).
  await Promise.all(
    Array.from({ length: past }, (_, i) =>
      dismissed.record({ machineId: "m1", sessionId: `s${i}` }),
    ),
  );
  // Dismissed again, a session moves to the newest end instead of doubling.
  const again = `s${past - DISMISSED_NOTICES_MAX}`;
  await dismissed.record({ machineId: "m1", sessionId: again });
  // One more pushes out the oldest left (s9).
  await dismissed.record({ machineId: "m2", sessionId: "s1" });

  // m2's channel is not ready: its dismissal stays for the next report.
  const early = recordingMachines((machineId) => machineId === "m1");
  await dismissed.report(early.machines);
  const kept = [
    ...Array.from(
      { length: DISMISSED_NOTICES_MAX - 2 },
      (_, i) => `s${past - DISMISSED_NOTICES_MAX + 2 + i}`,
    ),
    again,
  ];
  expect(early.sent.map(({ frame }) => frame)).toEqual(
    kept.map((sessionId) => ({ t: "noticeSeen", sessionId })),
  );

  const later = recordingMachines();
  await dismissed.report(later.machines);
  expect(later.sent).toEqual([
    { machineId: "m2", frame: { t: "noticeSeen", sessionId: "s1" } },
  ]);
});

test("a long wait to retry says what failed and when it goes on in the device's own time, with the day when that is not today", async () => {
  const now = new Date(2026, 11, 24, 9, 0).getTime();
  const bodyOf = async (
    until: number,
    notifyDetail: WorkerOpts["notifyDetail"] = "preview",
  ) => {
    const { push, shown, clock } = await pairedWorker({ notifyDetail });
    clock.now = now;
    await push({
      kind: "attention",
      sessionId: "s1",
      reason: "idle",
      title: "Fix the login bug",
      project: "omp-remote",
      detail: "Usage limit reached",
      failed: true,
      until,
    });
    return expectSingleNotification(shown).options.body;
  };
  const today = new Date(2026, 11, 24, 14, 30).getTime();
  const tomorrow = new Date(2026, 11, 25, 14, 30).getTime();
  // 14:30 or 2:30 PM, as the device writes it.
  const time = /^Laptop · omp-remote\nUsage limit reached, retries (14|0?2).30/;
  expect(await bodyOf(today)).toMatch(time);
  expect(await bodyOf(today)).not.toContain("24");
  expect(await bodyOf(tomorrow)).toMatch(/retries .*25.*30/);
  expect(await bodyOf(today, "session")).toMatch(
    /^Laptop · omp-remote\nRetries (14|0?2).30/,
  );
  expect(await bodyOf(today, "private")).toBe(ATTENTION_BODY);
});

test("a crash, a dialog only the desk shows and a stop by omp itself read as what they are at each detail level", async () => {
  const bodyOf = async (
    notice: Pick<
      Extract<NotifyNotice, { kind: "attention" }>,
      "reason" | "detail" | "failed" | "cause"
    >,
    notifyDetail: WorkerOpts["notifyDetail"],
  ) => {
    const { push, shown } = await pairedWorker({ notifyDetail });
    await push({
      kind: "attention",
      sessionId: "s1",
      title: "Fix the login bug",
      project: "",
      ...notice,
    });
    return expectSingleNotification(shown).options.body;
  };
  const crash = {
    reason: "idle",
    detail: "omp stopped unexpectedly",
    failed: true,
    cause: "crash",
  } as const;
  const desk = {
    reason: "question",
    detail: "At the desk: Sign in to GitHub",
    cause: "desk",
  } as const;
  expect(await bodyOf(crash, "preview")).toBe(
    "Laptop\nomp stopped unexpectedly",
  );
  expect(await bodyOf(crash, "session")).toBe(
    "Laptop\nomp stopped unexpectedly",
  );
  expect(await bodyOf(desk, "preview")).toBe(
    "Laptop\nAt the desk: Sign in to GitHub",
  );
  // What waits there is the session's content; that it waits is not.
  expect(await bodyOf(desk, "session")).toBe("Laptop\nWaits at the desk");
  // No turn failed: omp stopped the session, or could not do something.
  const stop = {
    reason: "idle",
    detail: "Cost cap of $5 reached",
    failed: true,
    cause: "omp",
  } as const;
  expect(await bodyOf(stop, "preview")).toBe(
    "Laptop\nomp: Cost cap of $5 reached",
  );
  expect(await bodyOf(stop, "session")).toBe("Laptop\nomp reported an error");
  for (const notice of [crash, desk, stop])
    expect(await bodyOf(notice, "private")).toBe(ATTENTION_BODY);
});
