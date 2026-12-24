/**
 * Service-worker push behaviour, factored out of `sw.ts` so it is unit-testable
 * without a live worker. A push carries a `NotifyEnvelope`: the machine id in
 * the clear and a notice sealed with that machine's notify key, which only
 * this device and the machine hold, so the relay carrying it reads nothing.
 * An attention notice shows one notification per session, named after it; a clear notice closes it and quietly says the session no longer
 * waits (see `clearSession`).
 * A push this device can't open (no payload from an older agent, a machine
 * not paired here, a damaged or foreign envelope) shows one generic
 * notification. A session's notification the user dismisses is reported to
 * its machine through the page (see `reportDismissed`).
 */

import {
  type NoticeReason,
  NotifyEnvelope,
  type NotifyNotice,
  displayTitle,
  openNotice,
} from "@omp-remote/protocol";
import { z } from "zod";
import { type BadgeApi, showBadge } from "./app-badge";
import type { NotifyLog } from "./notify-log";
import type { NotifyDetail, NotifyMachine } from "./sw-caches";

/** A notice that a session needs the user. */
type AttentionNotice = Extract<NotifyNotice, { kind: "attention" }>;

export const ATTENTION_TAG = "omp-remote-attention";
/** The tag of the notification a quiet push shows; the sweep after the push closes it. */
export const QUIET_TAG = "omp-remote-quiet";
export const ATTENTION_TITLE = "omp-remote";
export const ATTENTION_BODY = "A session needs your attention";
/** The app icon a notification shows. */
export const NOTIFICATION_ICON = "/icons/icon-192.png";
/** The monochrome badge Android shows in the status bar. */
export const NOTIFICATION_BADGE = "/icons/badge-96.png";
/** The query parameter naming the session a window opens on: `<machineId>:<sessionId>`. */
export const OPEN_PARAM = "open";

/** What a session's notification says it is waiting for; a finished turn
 *  says nothing extra, since every notification means the session waits. */
const REASON_TEXT: Record<NoticeReason, string> = {
  approval: "Needs approval",
  question: "Question",
  idle: "",
};

/** The reason of a notice whose turn ended in an error (`failed`). */
const FAILED_TEXT = "Turn failed";

/** What the notice's `cause` says without its detail. */
const CAUSE_TEXT: Record<NonNullable<AttentionNotice["cause"]>, string> = {
  crash: "omp stopped unexpectedly",
  desk: "Waits at the desk",
  omp: "omp reported an error",
};

/** What a session's notification says once the session no longer waits. */
export const SETTLED_BODY = "No longer waiting";

/** The session a notification stands for; tapping it opens that session. */
export const NotificationTarget = z.object({
  machineId: z.string().min(1),
  sessionId: z.string().min(1),
});
export type NotificationTarget = z.infer<typeof NotificationTarget>;

/** What the worker posts an open window of the app when a session's notification is tapped. */
export const OpenSessionMessage = NotificationTarget.extend({
  type: z.literal("open-session"),
});
export type OpenSessionMessage = z.infer<typeof OpenSessionMessage>;

/**
 * What the worker posts every window of the app when the user dismisses a
 * session's notification that still said the session waits (see
 * `reportDismissed`).
 */
export const NoticeDismissedMessage = NotificationTarget.extend({
  type: z.literal("notice-dismissed"),
});
export type NoticeDismissedMessage = z.infer<typeof NoticeDismissedMessage>;

/** Every message the worker posts a window of the app. */
export const WorkerMessage = z.discriminatedUnion("type", [
  OpenSessionMessage,
  NoticeDismissedMessage,
]);
export type WorkerMessage = z.infer<typeof WorkerMessage>;

/** What starts the tag of each session's notification. */
const SESSION_TAG_PREFIX = "session:";

/** A session's notification tag: one notification per session, each replacing the last. */
export function sessionTag(machineId: string, sessionId: string): string {
  return `${SESSION_TAG_PREFIX}${machineId}:${sessionId}`;
}

/** The address a new window opens at for a tapped session. */
export function openSessionUrl({
  machineId,
  sessionId,
}: NotificationTarget): string {
  return `/?${OPEN_PARAM}=${encodeURIComponent(machineId)}:${encodeURIComponent(sessionId)}`;
}

/**
 * The session a window was opened at by `openSessionUrl`, when its machine is
 * paired here. A machine id may hold a colon itself, so the paired ids decide
 * where it ends; the longest one that fits wins.
 */
export function openSessionTarget(
  search: string,
  pairedMachineIds: readonly string[],
): NotificationTarget | undefined {
  const value = new URLSearchParams(search).get(OPEN_PARAM);
  if (value === null) return undefined;
  let found: NotificationTarget | undefined;
  for (const machineId of pairedMachineIds) {
    if (!value.startsWith(`${machineId}:`)) continue;
    const sessionId = value.slice(machineId.length + 1);
    if (sessionId !== "" && machineId.length > (found?.machineId.length ?? -1))
      found = { machineId, sessionId };
  }
  return found;
}

/**
 * When a wait ends, in this device's locale and zone: the clock time today,
 * else with its day. The app writes times in the format chosen in Settings
 * (Hardpoint's `formatDateTime`), which a worker can neither import (it comes
 * with the Svelte components) nor read the choice for (localStorage); this is
 * its default, `system`.
 */
function waitEnd(until: number, now: number): string {
  const today = new Date(until).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(until);
}

/** What a notice's session waits for. Session detail gives the reason only;
 *  preview adds the question, the reply or the error, whose title may say no
 *  more than the reason. */
function waitText(
  notice: AttentionNotice,
  detail: Exclude<NotifyDetail, "private">,
  now: number,
): string {
  const text = detail === "session" ? "" : displayTitle(notice.detail);
  if (notice.until !== undefined) {
    const end = waitEnd(notice.until, now);
    return text === "" ? `Retries ${end}` : `${text}, retries ${end}`;
  }
  if (notice.cause !== undefined) {
    if (text === "") return CAUSE_TEXT[notice.cause];
    // The others read by themselves ("At the desk: Sign in to GitHub").
    return notice.cause === "omp" ? `omp: ${text}` : text;
  }
  const reason = notice.failed ? FAILED_TEXT : REASON_TEXT[notice.reason];
  if (text === "" || text === reason) return reason;
  return reason === "" ? text : `${reason}: ${text}`;
}

/** The options this worker shows a notification with. */
export interface NotificationSpec {
  body: string;
  tag: string;
  renotify?: boolean;
  silent?: boolean;
  icon?: string;
  badge?: string;
  /** The session a tap opens; a quiet one carries when it was shown too. */
  data?: NotificationTarget | QuietData;
}

/**
 * What a quiet notification carries: when it was shown, in epoch
 * milliseconds (see `closeLeftovers`), and the session a tap opens when it
 * names one.
 */
interface QuietData extends Partial<NotificationTarget> {
  shownAt: number;
}
const QuietShownAt = z.object({ shownAt: z.number() });

/** A notification this worker is showing, as `getNotifications` returns it. */
export interface ShownNotification {
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  /** What it was shown with: {@link NotificationSpec.data}, as the browser kept it. */
  readonly data: unknown;
  close(): void;
}

/** The slice of a `ServiceWorkerRegistration` used to show and close notifications. */
export interface NotificationShower {
  showNotification(title: string, options: NotificationSpec): Promise<void>;
  /** The notifications showing under `filter.tag`; every one without a filter. */
  getNotifications(filter?: {
    tag: string;
  }): Promise<readonly ShownNotification[]>;
}

/** A window of this app, as the worker's `clients` API reports it. */
export interface WindowClientLike {
  readonly visibilityState: DocumentVisibilityState;
  focus(): Promise<unknown>;
  postMessage(message: WorkerMessage): void;
}

/** The slice of the SW `clients` API used to find, focus and open app windows. */
export interface ClientsLike {
  matchAll(opts: {
    type: "window";
    includeUncontrolled: boolean;
  }): Promise<readonly WindowClientLike[]>;
  openWindow(url: string): Promise<WindowClientLike | null>;
}

export interface PushDeps {
  clients: ClientsLike;
  registration: NotificationShower;
  /** Settings > Notifications > "Quiet while the app is open" is on. */
  quietWhileOpen(): Promise<boolean>;
  /** Each paired machine's notify key and name, as the page last saved them. */
  notifyKeys(): Promise<ReadonlyMap<string, NotifyMachine>>;
  /** Settings > Notifications > "Notification detail" level. */
  notifyDetail(): Promise<NotifyDetail>;
  /**
   * Drop the record that the user dismissed this session's notification (see
   * `reportDismissed`): a new notice for the session supersedes it, and the
   * page must not tell the machine the new one was seen.
   */
  forgetDismissed(target: NotificationTarget): Promise<void>;
  /** The worker's app badge; undefined where the browser has none. */
  badge?: BadgeApi;
  /** The time now, in epoch milliseconds. */
  now(): number;
  /**
   * Run `sweep` shortly after this push event is over. Chromium has counted
   * the notifications showing by then, so closing the quiet one the push left
   * for that count costs nothing (see `showQuietly`). The worker may be
   * stopped first: what the sweep would have closed then stays until the
   * next push or the page closes it.
   */
  afterPush(sweep: () => Promise<void>): void;
  /** Diagnostics: what each push did, and its sweep (see core/notify-log). */
  log: NotifyLog;
}

/** A notice this device opened, with the machine that sealed it and its name here. */
type OpenedNotice = NotifyNotice & {
  readonly machineId: string;
  readonly label: string;
};

/**
 * Open a push payload. Its machine must be paired here and that machine's key
 * must open the notice; anything else is undefined, never a throw.
 */
async function openPayload(
  deps: PushDeps,
  payload: string | undefined,
): Promise<OpenedNotice | undefined> {
  if (payload === undefined) return undefined;
  try {
    const envelope = NotifyEnvelope.safeParse(JSON.parse(payload));
    if (!envelope.success) return undefined;
    const machine = (await deps.notifyKeys()).get(envelope.data.m);
    if (machine === undefined) return undefined;
    const notice = await openNotice(machine.key, envelope.data);
    return { ...notice, machineId: envelope.data.m, label: machine.label };
  } catch {
    // Not JSON, or a key that doesn't open it: an altered envelope, or one
    // sealed for an earlier pairing.
    return undefined;
  }
}

/**
 * A window of the app is on screen in this browser. A failed lookup counts as
 * none: every push must still show a notification (see `showQuietly`).
 */
async function appOnScreen(clients: ClientsLike): Promise<boolean> {
  const windows = await clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .catch((): readonly WindowClientLike[] => []);
  return windows.some((client) => client.visibilityState === "visible");
}

/**
 * Show a notification silently under its own tag, for a push that should show
 * the user nothing new; notifications already showing stay. The subscription
 * promised `userVisibleOnly`, so every push must show one. WebKit counts each
 * push that ends without `showNotification` as silent, never resets the count,
 * and at the third removes the subscription
 * (`maxSilentPushCount` in Source/WebKit/Shared/WebPushDaemonConstants.h,
 * enforced by `PushService::incrementSilentPushCount` in Source/WebKit/webpushd/PushService.mm).
 * Chromium counts the notifications still showing once a push is handled; with
 * none and no page of the site on screen it spends the site's silent-push
 * budget, and once that is spent shows its own "This site has been updated in
 * the background" notification, which names no session
 * (`DidCountVisibleNotifications` and `ProcessSilentPush` in
 * chrome/browser/push_messaging/push_messaging_notification_manager.cc). So
 * this one stays through the push event, and the sweep after it closes it
 * (`closeLeftovers`). It is never closed at once: on Android that close can
 * reach the system before the notification does, which then stays with no
 * record in the browser, so nothing here can list or close it and a tap on it
 * does nothing (seen on a Pixel, 2026-12-01). It says only what is true of the
 * push: the session's own notification, or that it no longer waits, never a
 * wait it can't name. A tap on it opens its session, as its notification's
 * would.
 */
async function showQuietly(
  reg: NotificationShower,
  quiet: { title: string; body: string; data?: NotificationTarget },
  shownAt: number,
): Promise<void> {
  await reg.showNotification(quiet.title, {
    body: quiet.body,
    tag: QUIET_TAG,
    silent: true,
    icon: NOTIFICATION_ICON,
    badge: NOTIFICATION_BADGE,
    data: { ...quiet.data, shownAt },
  });
}

/** What a quiet push says when it names no session: nothing waits on it. */
const QUIET_UNNAMED = { title: ATTENTION_TITLE, body: SETTLED_BODY };

/**
 * An attention notice as its session's notification: titled after the session
 * (else its project), saying on which machine and project it runs, and what it
 * is waiting for.
 */
function sessionNotification(
  notice: Extract<OpenedNotice, { kind: "attention" }>,
  detail: NotifyDetail,
  now: number,
): { title: string; options: NotificationSpec } {
  const tag = sessionTag(notice.machineId, notice.sessionId);
  const data = { machineId: notice.machineId, sessionId: notice.sessionId };

  if (detail === "private") {
    return {
      title: ATTENTION_TITLE,
      options: {
        body: ATTENTION_BODY,
        tag,
        renotify: true,
        icon: NOTIFICATION_ICON,
        badge: NOTIFICATION_BADGE,
        data,
      },
    };
  }

  // A host that predates the clean-up still sends the icon glyphs a phone draws as boxes.
  const project = displayTitle(notice.project);
  const where = [notice.label, project]
    .filter((part) => part !== "")
    .join(" · ");
  const why = waitText(notice, detail, now);
  return {
    title: displayTitle(notice.title) || project || "Session",
    options: {
      body: [where, why].filter((part) => part !== "").join("\n"),
      tag,
      renotify: true,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_BADGE,
      data,
    },
  };
}

/**
 * Set the app badge to the sessions whose notification is showing (the
 * `session:` tags), clearing it at none. A worker without a badge, or one that
 * fails, leaves the badge as it is: the push is handled either way.
 */
async function badgeShownSessions(deps: PushDeps): Promise<void> {
  if (deps.badge === undefined) return;
  try {
    const shown = await deps.registration.getNotifications();
    await showBadge(
      deps.badge,
      shown.filter((notification) =>
        notification.tag.startsWith(SESSION_TAG_PREFIX),
      ).length,
    );
  } catch {
    // The notifications can't be listed: the badge keeps what it shows.
  }
}

/**
 * The notifications showing now, for the log (see core/notify-log);
 * `unlisted` when they can't be listed.
 */
export async function listShown(
  reg: Pick<NotificationShower, "getNotifications">,
): Promise<readonly string[] | "unlisted"> {
  try {
    return (await reg.getNotifications()).map((shown) => shown.tag);
  } catch {
    return "unlisted";
  }
}

/**
 * How old a quiet notification must be before anything closes it. Android
 * posts one within a few hundred milliseconds of its show; a close before
 * that leaves it stuck (see `showQuietly`). Two pushes about 3 s apart put a
 * new one in reach of the first push's sweep, and the push that showed it
 * runs its own sweep later.
 */
const QUIET_MIN_AGE_MS = 1_000;

/**
 * Close the quiet notifications pushes left showing for the browser's count
 * (see `showQuietly`), each once it is {@link QUIET_MIN_AGE_MS} old at `now`.
 * The sweep after each push runs it, and so do a push that shows a session's
 * notification and the page once it is on screen: the browser needs none of
 * them then. One with no time (from an earlier build) or a time ahead of
 * `now` (the clock moved back) is closed as old. Notifications that can't be
 * listed stay.
 */
export async function closeLeftovers(
  reg: Pick<NotificationShower, "getNotifications">,
  now: number,
): Promise<void> {
  try {
    for (const shown of await reg.getNotifications({ tag: QUIET_TAG })) {
      const quiet = QuietShownAt.safeParse(shown.data);
      const age = quiet.success ? now - quiet.data.shownAt : undefined;
      if (age === undefined || age < 0 || age >= QUIET_MIN_AGE_MS)
        shown.close();
    }
  } catch {
    // The notifications can't be listed: they stay until dismissed.
  }
}

/**
 * Close a session's notification for its clear notice, as a native app
 * would. The push still shows a quiet one saying the session no longer
 * waits, titled after the closed notification (else the machine's name): the
 * browser needs one showing (see `showQuietly`), and the sweep after the push
 * closes it. The page tells the machine when the user has the session on
 * screen or dismissed its notification (see `reportDismissed`), so the
 * machine sends none for a notification gone here.
 */
async function clearSession(
  deps: PushDeps,
  notice: Extract<OpenedNotice, { kind: "clear" }>,
): Promise<void> {
  const reg = deps.registration;
  const tag = sessionTag(notice.machineId, notice.sessionId);
  const showing = await reg.getNotifications();
  const own = showing.filter((shown) => shown.tag === tag);
  deps.log(
    own.length === 0 ? "push clear: nothing to close" : "push clear: closed",
    { tag, showing: showing.map((shown) => shown.tag) },
  );
  for (const shown of own) shown.close();
  // Closing one is not showing one: this push still shows its own.
  await showQuietly(
    reg,
    {
      title: own[0]?.title ?? (notice.label || ATTENTION_TITLE),
      body: SETTLED_BODY,
      data: { machineId: notice.machineId, sessionId: notice.sessionId },
    },
    deps.now(),
  );
}

/**
 * Handle one push; `payload` is its data as text, undefined when it has none.
 * The relay pushes every subscribed device alike, so this device filters on
 * its own: while a window of the app is on screen here and "Quiet while the
 * app is open" is on, a notice is shown silently under the quiet tag (its
 * session's notification as it would show, or, for a push this device can't
 * open, that nothing waits) until the sweep after the push. Otherwise an
 * attention notice shows (or replaces) its session's notification, and a push
 * this device can't open shows the generic one, whose shared tag collapses
 * repeats; either closes the quiet ones earlier pushes left. An attention
 * notice supersedes the user's dismissal of its session's last notification.
 * A clear notice closes its session's notification and quietly says the
 * session no longer waits (see `clearSession`). Showing or closing a
 * session's notification sets the app badge to the sessions with one
 * showing; a quiet or generic push leaves it.
 */
export async function handlePush(
  deps: PushDeps,
  payload: string | undefined,
): Promise<void> {
  try {
    await showPush(deps, payload);
  } finally {
    deps.log("after-push sweep scheduled");
    deps.afterPush(async () => {
      deps.log("after-push sweep fired");
      deps.log("after-push sweep found", {
        showing: await listShown(deps.registration),
      });
      await closeLeftovers(deps.registration, deps.now());
    });
  }
}

async function showPush(
  deps: PushDeps,
  payload: string | undefined,
): Promise<void> {
  const reg = deps.registration;
  const opened = await openPayload(deps, payload);
  if (opened?.kind === "clear") {
    await clearSession(deps, opened);
    await badgeShownSessions(deps);
    return;
  }
  const quiet =
    (await appOnScreen(deps.clients)) && (await deps.quietWhileOpen());
  if (opened === undefined) {
    deps.log("push unreadable", {
      payload: payload === undefined ? "none" : "present",
      quiet,
    });
    if (quiet) {
      await showQuietly(reg, QUIET_UNNAMED, deps.now());
      return;
    }
    await reg.showNotification(ATTENTION_TITLE, {
      body: ATTENTION_BODY,
      tag: ATTENTION_TAG,
      renotify: true,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_BADGE,
    });
    await closeLeftovers(reg, deps.now());
    return;
  }
  const { title, options } = sessionNotification(
    opened,
    await deps.notifyDetail(),
    deps.now(),
  );
  const target = { machineId: opened.machineId, sessionId: opened.sessionId };
  deps.log("push attention", { tag: options.tag, quiet });
  if (quiet) {
    await showQuietly(
      reg,
      { title, body: options.body, data: target },
      deps.now(),
    );
    await deps.forgetDismissed(target);
    return;
  }
  await reg.showNotification(title, options);
  await deps.forgetDismissed(target);
  await closeLeftovers(reg, deps.now());
  await badgeShownSessions(deps);
}

/** What `openFromNotification` needs of the worker. */
export interface TapDeps {
  clients: ClientsLike;
  /** Keep the tapped session for the page to take (see core/pending-tap). */
  recordTap(target: NotificationTarget): Promise<void>;
  /** Diagnostics: the route each tap takes (see core/notify-log). */
  log: NotifyLog;
}

/**
 * A tap on a notification (`data` is its data): bring the app to the
 * foreground on the session it stands for. The session is recorded first,
 * since on Android neither route below is sure to reach a page: an open
 * window is focused and told which session to open; with none, a new window
 * opens on it. The generic notification names no session, so the app just
 * comes forward.
 */
export async function openFromNotification(
  deps: TapDeps,
  data: unknown,
): Promise<void> {
  const target = NotificationTarget.safeParse(data);
  const tag = target.success
    ? sessionTag(target.data.machineId, target.data.sessionId)
    : "none";
  if (target.success) await deps.recordTap(target.data);
  const windows = await deps.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const first = windows[0];
  if (first) {
    deps.log("notification tap: message and focus a window", {
      tag,
      windows: windows.length,
      visibility: first.visibilityState,
    });
    if (target.success)
      first.postMessage({ type: "open-session", ...target.data });
    try {
      await first.focus();
    } catch (error) {
      deps.log("notification tap: focus failed", {
        tag,
        error: String(error),
      });
      throw error;
    }
    return;
  }
  deps.log("notification tap: open a window", { tag });
  try {
    const opened = await deps.clients.openWindow(
      target.success ? openSessionUrl(target.data) : "/",
    );
    deps.log("notification tap: window opened", {
      tag,
      opened: opened !== null,
    });
  } catch (error) {
    deps.log("notification tap: open window failed", {
      tag,
      error: String(error),
    });
    throw error;
  }
}

/** What `reportDismissed` needs of the worker. */
export interface DismissDeps {
  clients: ClientsLike;
  /** Keep the dismissal where the page reads it (see `DismissedNotices`). */
  recordDismissed(target: NotificationTarget): Promise<void>;
}

/**
 * The user dismissed a notification (`notificationclose`; a close by this
 * app raises none). A session's notification is gone, so its machine must
 * send no clear for it: a clear finding nothing to close shows only a quiet
 * notification (see `clearSession`). The worker holds no sealed channel to
 * tell the machine, so it records the dismissal for the page, which tells it
 * once its channel is ready, and tells every window of the app now. The
 * generic and quiet notifications leave nothing for a clear to find, so none
 * is reported.
 */
export async function reportDismissed(
  deps: DismissDeps,
  notification: { readonly tag: string; readonly data: unknown },
): Promise<void> {
  const data = NotificationTarget.safeParse(notification.data);
  if (!data.success) return;
  const { machineId, sessionId } = data.data;
  if (notification.tag !== sessionTag(machineId, sessionId)) return;
  await deps.recordDismissed({ machineId, sessionId });
  const windows = await deps.clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .catch((): readonly WindowClientLike[] => []);
  for (const client of windows)
    client.postMessage({ type: "notice-dismissed", machineId, sessionId });
}
