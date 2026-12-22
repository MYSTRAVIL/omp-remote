/// <reference lib="webworker" />

// First: it configures Zod before any schema below is built.
import "./zod-jitless";
import { badgeApi } from "./core/app-badge";
import { DismissedNotices } from "./core/dismissed-notices";
import { consoleNotifyLog } from "./core/notify-log";
import { PendingTap } from "./core/pending-tap";
import {
  SHELL_CACHE_PREFIX,
  readNotifyDetail,
  readNotifyKeys,
  readQuietWhileOpen,
  staleShellCaches,
} from "./core/sw-caches";
import {
  NOTIFICATION_BADGE,
  NOTIFICATION_ICON,
  handlePush,
  openFromNotification,
  reportDismissed,
} from "./core/sw-push";

// In a shared tsc program the DOM lib types `self` as `Window`; in the service
// worker it is a `ServiceWorkerGlobalScope`. Narrow it at this runtime boundary.
const worker = self as unknown as ServiceWorkerGlobalScope;

// Replaced at build time (apps/web/build.ts) with the build id, so a new deploy
// changes the cache name → the browser reinstalls the SW and re-precaches.
declare const __OMP_BUILD_ID__: string;
// Replaced at build time with every file the app bundle emitted (hashed JS,
// CSS and fonts), so the precache follows whatever names the bundler picks.
declare const __OMP_ASSETS__: readonly string[];
// Replaced at build time with the files only some replies need (the diagram
// and math renderers): kept from their first use, so an update stays small.
declare const __OMP_LAZY_ASSETS__: readonly string[];

const CACHE = `${SHELL_CACHE_PREFIX}${__OMP_BUILD_ID__}`;

// A new worker instance: Chrome stops an idle worker and starts it again for
// the next event, so a sweep the log shows scheduled, then this line instead
// of the sweep's, says the worker was stopped before its timer.
consoleNotifyLog("worker started", { build: __OMP_BUILD_ID__ });

// The session notifications the user dismissed, which the page reports to
// their machines; one record, so this worker's changes to it run in turn.
const dismissed = new DismissedNotices(caches);
// The session notification tapped last, for the page to take (see
// core/pending-tap).
const pendingTap = new PendingTap(caches, () => Date.now(), consoleNotifyLog);

const SHELL = [
  "/",
  "/index.html",
  "/icon.svg",
  "/manifest.webmanifest",
  "/appearance-init.js",
  NOTIFICATION_ICON,
  NOTIFICATION_BADGE,
  ...__OMP_ASSETS__,
];

worker.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        // A new cache name must not copy old bytes from the browser HTTP cache.
        cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" }))),
      )
      .then(() => worker.skipWaiting()),
  );
});

// Drop the shells of earlier deploys, and nothing else: the prefs cache holds
// the page's choices for this worker and must survive every deploy.
worker.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(staleShellCaches(keys, CACHE).map((k) => caches.delete(k))),
      )
      .then(() => worker.clients.claim()),
  );
});

/** A lazy asset: from the cache, else from the network and kept (its name is a content hash). */
async function keepFromFirstUse(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  // Out of room, the page still gets the file it asked for.
  if (response.ok)
    await cache.put(request, response.clone()).catch(() => undefined);
  return response;
}

// Cache-first for the static shell; everything else (the WSS, /auth/*) goes to
// the network untouched — the transcript stream is never cached. The shell is
// cached without a query, so a window a tapped notification opens at
// `/?open=…` loads the same cached page.
worker.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== worker.location.origin) return;
  if (__OMP_LAZY_ASSETS__.includes(url.pathname)) {
    event.respondWith(keepFromFirstUse(request));
    return;
  }
  if (!SHELL.includes(url.pathname) && url.pathname !== "/") return;
  event.respondWith(
    caches
      .match(request, { ignoreSearch: true })
      .then((hit) => hit ?? fetch(request)),
  );
});

// A sealed push notice: the machine id in the clear, the notice sealed with
// that machine's notify key, which the page copies into the prefs cache along
// with the machine's name here. The relay pushes every subscribed device
// alike; this device filters on its own: with "Quiet while the app is open"
// on (also read from the prefs cache), a push that lands while a window of the
// app is on screen is shown silently. A clear closes its session's
// notification and silently says the session no longer waits. A silent one
// stays until the push event is over, when closing it is free. Each session
// notification shown or closed sets the app badge where the worker has one,
// and a new one for a session drops the record of its last one's dismissal.
// See `handlePush`.
/** How long after a push event its leftovers are closed. */
const AFTER_PUSH_MS = 3_000;
worker.addEventListener("push", (event) => {
  event.waitUntil(
    handlePush(
      {
        clients: worker.clients,
        registration: worker.registration,
        quietWhileOpen: () => readQuietWhileOpen(caches),
        notifyKeys: () => readNotifyKeys(caches),
        notifyDetail: () => readNotifyDetail(caches),
        forgetDismissed: (target) => dismissed.forget(target),
        now: () => Date.now(),
        badge: badgeApi(worker.navigator),
        // Not part of the event: it runs once the browser has counted what
        // the push left showing. The worker stays up some seconds after.
        afterPush: (sweep) => {
          setTimeout(() => void sweep(), AFTER_PUSH_MS);
        },
        log: consoleNotifyLog,
      },
      event.data?.text(),
    ),
  );
});

// Tapping a session's notification opens that session: in the open window,
// else in a new one; the generic notification just brings the app forward.
// The session is recorded for the page too, which takes it on load and when
// it comes on screen: on Android neither route is sure to reach a page.
worker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    openFromNotification(
      {
        clients: worker.clients,
        recordTap: (target) => pendingTap.record(target),
        log: consoleNotifyLog,
      },
      event.notification.data,
    ),
  );
});

// Dismissing a session's notification that still said it waits is recorded
// for the page, which tells its machine to send no clear for it; the open
// windows are told at once. See `reportDismissed`.
worker.addEventListener("notificationclose", (event) => {
  event.waitUntil(
    reportDismissed(
      {
        clients: worker.clients,
        recordDismissed: (target) => dismissed.record(target),
      },
      event.notification,
    ),
  );
});
