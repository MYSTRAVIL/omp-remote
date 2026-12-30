// First: it configures Zod before any schema below is built.
import "./zod-jitless";
// Stylesheets in cascade order: Hardpoint's fonts, tokens and base, then ours.
// Vite bundles them into one hashed CSS file.
import "@mystravil/hardpoint/fonts.css";
import "@mystravil/hardpoint/tokens.css";
import "@mystravil/hardpoint/base.css";
import "./styles/app.css";
import { Toaster, toast } from "@mystravil/hardpoint";
import { notifyKey } from "@omp-remote/crypto";
import type { ControlFrame, DownlinkFrame } from "@omp-remote/protocol";
/// <reference lib="dom" />
import {
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { flushSync, mount } from "svelte";
import { badgeApi, showBadge } from "./core/app-badge";
import {
  AppearancePreferences,
  applyAppearance,
} from "./core/appearance-preferences";
import { AskDrafts } from "./core/ask-drafts";
import {
  type AuthDeps,
  type SignInMethods,
  authMethods,
  forgetSessionToken,
  hasRememberedSessionToken,
  listMachines,
  listPasskeys,
  loginPasskey,
  loginPassword,
  registerPasskey,
  rememberSessionToken,
  restoreSessionToken,
  revokeMachine,
  revokePasskey,
  sessionMethod,
  sessionTokenExpMs,
  sessionTokenLifetime,
  setPasswordSignIn,
  signOutEverywhere,
} from "./core/auth";
import { capabilities } from "./core/capabilities";
import {
  type PairedMachine,
  PhoneClient,
  type SignOutReason,
  browserSocket,
} from "./core/client";
import { connectionStatus } from "./core/connection-state";
import { clearPromptData, removeOrphanKeys } from "./core/device-data";
import { DismissedNotices } from "./core/dismissed-notices";
import { installSessionHistory } from "./core/history-nav";
import { randomId } from "./core/ids";
import { LaunchPreferences } from "./core/launch-preferences";
import { LocalClient } from "./core/local-client";
import { MachineCatalogs } from "./core/machine-catalogs";
import { MachineLabels } from "./core/machine-labels";
import { MachinePresence } from "./core/machine-presence";
import { MachineUsage } from "./core/machine-usage";
import { NotificationTaps } from "./core/notification-tap";
import { NotifyAway } from "./core/notify-away";
import { consoleNotifyLog } from "./core/notify-log";
import type { Activity } from "./core/omp-orbs";
import { OpenSessionMemory } from "./core/open-session";
import {
  cancelPairing,
  claimPairing,
  confirmPairing,
  takePairLinkCode,
  watchPairLinks,
} from "./core/pair";
import {
  forgetPairing,
  loadDeviceTag,
  loadPairedMachines,
  pairedMachineIds,
  savePairing,
} from "./core/pairing-browser";
import { PendingTap } from "./core/pending-tap";
import { ProjectIcons } from "./core/project-icons";
import { PushPreferences } from "./core/push-preferences";
import { PushEnrolment, type PushManagerLike } from "./core/push-subscribe";
import { RecentlyEnded } from "./core/recent-ended";
import { relayDial } from "./core/relay-dial";
import {
  type ResendDeps,
  resendFailedTurn,
  resendPrompt,
  sendNewPrompt,
} from "./core/resend";
import { AttachmentUploader } from "./core/resource-upload";
import { rewindHandlers } from "./core/rewind";
import { SeenWaits } from "./core/seen-waits";
import {
  type SessionPulse,
  sessionOrb,
  sessionPulseFor,
} from "./core/session-activity";
import { checkSession, renewSignIn } from "./core/session-check";
import { SessionListCache } from "./core/session-list-cache";
import { SessionPrefs } from "./core/session-prefs";
import { SignInPreferences } from "./core/sign-in-preferences";
import { type SpawnOptions, spawnFrame } from "./core/spawn-frame";
import { AppStore } from "./core/store";
import { type NotifyMachine, saveNotifyKeys } from "./core/sw-caches";
import {
  type NotificationTarget,
  OPEN_PARAM,
  WorkerMessage,
  closeLeftovers,
  listShown,
  openSessionTarget,
  sessionTag,
} from "./core/sw-push";
import { UNSENT_PROMPTS_KEY, UnsentPrompts } from "./core/unsent-prompts";
import {
  type UpdateState,
  decideUpdateAction,
  readUpdateHistory,
} from "./core/update-policy";
import { registerServiceWorker } from "./register-sw";
import { type AppProps, mountApp } from "./ui/app-root";
import PairDialog from "./ui/dialogs/PairDialog.svelte";
import { PairPrompt, type PairSource } from "./ui/dialogs/pair-dialog.svelte";
import type { ControlHandlers } from "./ui/handlers";
import { islandProps } from "./ui/island-props.svelte";
import NoticeDock from "./ui/notices/NoticeDock.svelte";
import { notice } from "./ui/notices/notice-slot.svelte";
import { PairedNotice } from "./ui/notices/paired-notice";
import { PushOfferState } from "./ui/notices/push-offer.svelte";
import { TapNotices } from "./ui/notices/tap-notices";
import { UpdateReload } from "./ui/notices/update-reload.svelte";
import { PerFrame } from "./ui/per-frame";

// Replaced at build time (build.ts) with this bundle's short commit id.
declare const __OMP_BUILD_ID__: string;
// Replaced at build time (vite.config.ts) with the host-agent build this
// bundle goes with; About compares it with each machine's.
declare const __OMP_AGENT_BUILD__: string;
// True in a phone-review build under /preview/ (build.ts). It shares the
// production origin, so it registers no service worker and never reloads when
// production's worker takes over.
declare const __OMP_PREVIEW__: boolean;

// A `#pair=<code>` link comes off the address before anything else runs: no
// request, service worker or reload may carry the code. Once signed in, the
// pairing prompt asks before anything is claimed (see `connect`).
let pairLinkCode = takePairLinkCode(location, history);

// First, before anything paints: the theme and density chosen in Settings >
// Appearance, kept in step with each change and, for System, with the device.
const appearance = new AppearancePreferences();
applyAppearance(appearance);

const root = document.getElementById("app");
if (!root) throw new Error("missing #app root");
const app = root;

// Localhost dev mode: when served from a loopback origin, skip WebAuthn + pairing
// and talk straight to the host-agent's loopback client port. This can never
// trigger in production, which is served from the public aggregator domain.
const isLocalDev = ["localhost", "127.0.0.1", "[::1]"].includes(
  location.hostname,
);

// Passkey prompts open right now. An update reload would tear one down and
// fail its sign-in or step-up, so while one is open a new build is held (the
// rail's Update now offers it), not forced.
let openPasskeyPrompts = 0;
async function whilePasskeyOpen<T>(prompt: Promise<T>): Promise<T> {
  openPasskeyPrompts += 1;
  try {
    return await prompt;
  } finally {
    openPasskeyPrompts -= 1;
  }
}

const authDeps: AuthDeps = {
  baseUrl: location.origin,
  fetch: globalThis.fetch.bind(globalThis),
  startRegistration: (options) => whilePasskeyOpen(startRegistration(options)),
  startAuthentication: (options) =>
    whilePasskeyOpen(startAuthentication(options)),
};

// Storage is reached lazily so a denied `localStorage` only loses what it holds.
const deviceStorage = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => localStorage.setItem(k, v),
  removeItem: (k: string) => localStorage.removeItem(k),
};
// Keys earlier builds wrote and nothing reads now.
removeOrphanKeys(deviceStorage);
// The last session list this device showed, painted on a cold load until the
// live snapshot replaces it. Cleared on sign-out.
const sessionListCache = new SessionListCache(deviceStorage);
// The sessions that ended lately, findable under "Recently ended" for a day;
// kept on this device like the list above and cleared with it.
const recentlyEnded = new RecentlyEnded(deviceStorage);
// "Keep me signed in" on this device, edited in Settings > Account. Session
// titles stay on this device only for a remembered sign-in, so turning it off
// drops them along with the token.
const signIn = new SignInPreferences(deviceStorage);
signIn.subscribe(() => {
  if (!signIn.keepSignedIn) {
    sessionListCache.persist(false);
    recentlyEnded.persist(false);
  }
});
// When this device last saw each machine online, shown in Settings > Machines.
const machinePresence = new MachinePresence(deviceStorage);
// Each machine's last-known model catalog, offered by the new-session dialog.
const store = new AppStore(
  Date.now,
  new MachineCatalogs(deviceStorage),
  sessionListCache,
  machinePresence,
  // Each machine's last plan usage, for the Usage view.
  new MachineUsage(deviceStorage),
  // The waits opened here, so a reload's replay does not flag them again.
  new SeenWaits(deviceStorage),
  recentlyEnded,
);
// Names given to machines on this device; the store shows them in its tree.
const machineLabels = new MachineLabels(deviceStorage);
store.setMachineLabels(machineLabels.names);
// Sessions pinned or named on this device; the store overlays them on its tree.
const sessionPrefs = new SessionPrefs(deviceStorage);
store.setSessionPrefs(sessionPrefs.all);
// How long the user must be away from each machine before it pushes. The
// machine owns it and announces it (`awayPolicy`); this is the device's copy,
// for Settings, and what the user last chose while a machine was out of reach.
const awayPolicy = new NotifyAway(deviceStorage);
store.setNotifyAway(awayPolicy);
// Each machine's project icons, kept on this device so a cold load draws them
// with the cached list. Cleared on sign-out.
const projectIcons = new ProjectIcons(deviceStorage);
store.setProjectIcons(projectIcons);
// Answers half-filled into waiting questions (the session views write them):
// the store drops them once a question is over.
store.setAskDrafts(new AskDrafts(deviceStorage));
// Messages sent from here until omp has them: what the last load left shows
// in its session as not delivered. Nothing sends one again but its Resend.
store.setUnsentPrompts(new UnsentPrompts(deviceStorage));
window.addEventListener("storage", (event) => {
  // A null key: another tab cleared this origin's storage.
  if (event.key === UNSENT_PROMPTS_KEY || event.key === null)
    store.followUnsentPrompts();
});

// The app icon's badge: the sessions waiting on the user, set only while
// every list is current. With the app closed, the service worker keeps it to
// the session notifications showing.
const pageBadge = badgeApi(navigator);
let badgeCount: number | undefined;
function updateBadge(): void {
  const count = store.waitingCount();
  if (count === undefined || count === badgeCount) return;
  badgeCount = count;
  void showBadge(pageBadge, count);
}

// What the session list says when a tapped notification cannot open its
// session: the session ended (with Open while it is still listed), its machine
// is offline or not paired here. Opening any session clears it.
const tapNotices = new TapNotices({
  recentlyEnded: () => store.recentlyEnded(),
  machineLabel: (machineId) =>
    store.tree().find((node) => node.machineId === machineId)?.label,
  open: (sessionId) => nav.open(sessionId),
});

// "Paired <machine>. Its sessions appear when it reports in." goes once the
// machine's first list is in, or when a session opens.
const pairedNotice = new PairedNotice({ show: (message) => toast(message) });

// Back-gesture support: mirror the tree↔session view in browser history so the
// Android/browser back gesture returns to the sessions list instead of leaving
// the PWA, and closes an open overlay (image viewer, dialog, drawer, menu)
// before anything else. Every selection flows through `nav` (see
// core/history-nav).
const nav = installSessionHistory({
  history,
  select: (id) => {
    store.select(id);
    if (id !== undefined) {
      tapNotices.dismiss();
      pairedNotice.dismiss();
    }
    closeSeenNotification("select");
  },
  onPopState: (handler) =>
    window.addEventListener("popstate", (event) => handler(event.state)),
});

// A phone-initiated spawn shows a waiting screen until the host reports the
// matching session; if none registers within this window, the screen flips to a
// failure the user can dismiss.
const SPAWN_TIMEOUT_MS = 60_000;
let spawnTimer: number | undefined;
/** The pending spawn's request, which Open a fork anyway sends again. */
let spawnRequest: { machineId: string; opts: SpawnOptions } | undefined;
function clearSpawnTimer(): void {
  if (spawnTimer !== undefined) {
    window.clearTimeout(spawnTimer);
    spawnTimer = undefined;
  }
}
function beginPendingSpawn(
  machineId: string,
  opts: SpawnOptions,
  spawnId: string,
): void {
  clearSpawnTimer();
  spawnRequest = { machineId, opts };
  store.beginSpawn({
    machineId,
    cwd: opts.cwd,
    spawnId,
    resume: opts.resume,
    options: opts,
  });
  spawnTimer = window.setTimeout(() => {
    spawnTimer = undefined;
    store.failSpawn();
  }, SPAWN_TIMEOUT_MS);
}
function cancelPendingSpawn(): void {
  clearSpawnTimer();
  spawnRequest = undefined;
  store.clearSpawn();
}
/**
 * Continue: reopen a session that ended this load as a resume spawn on its own
 * machine and project, with the saved default approval mode. omp restores the
 * session's own model; read the preference now, since Settings may change it.
 */
function continueSession(
  sessionId: string,
  spawn: ControlHandlers["onSpawn"],
): Promise<boolean> {
  const ended = store.endedSession(sessionId);
  if (!ended) return Promise.resolve(false);
  return spawn(ended.machineId, {
    cwd: ended.meta.cwd,
    approvalMode: new LaunchPreferences().approvalMode,
    resume: sessionId,
  });
}
/**
 * Open a fork anyway: send the resume the host refused (another omp on the
 * desk holds the session, without the bridge) again with `fork`, which omp
 * answers by forking the session to a new id.
 */
function forkPendingSpawn(spawn: ControlHandlers["onSpawn"]): Promise<boolean> {
  const request = spawnRequest;
  if (store.pendingSpawn()?.status !== "held" || !request)
    return Promise.resolve(false);
  return spawn(request.machineId, { ...request.opts, fork: true });
}
let client: PhoneClient | undefined;
let sessionToken: string | undefined;
/**
 * The current client has been connected to the relay at least once. Before
 * that, the connection dot says "Connecting…"; after, "Reconnecting…".
 */
let relayConnectedOnce = false;

/** What the sign-in screen says when a sign-in ends while the app is open. */
const SIGNED_OUT_NOTICE: Record<SignOutReason, string> = {
  revoked: "You were signed out. Sign in again to continue.",
  expired: "Your sign-in expired. Sign in again to continue.",
};

/** This device's session token; the account requests run only while signed in. */
function signedInToken(): string {
  if (sessionToken === undefined) throw new Error("not signed in");
  return sessionToken;
}

// This device's push choices (Settings > Notifications) and its Web Push
// subscription, kept in step: registered at sign-in while push is on. The
// quiet choice is copied into Cache Storage, where the service worker reads
// it; local dev runs no service worker, so there is nothing to copy for.
// `globalThis.caches` is undefined outside a secure context.
const pushPreferences = new PushPreferences(
  isLocalDev ? undefined : globalThis.caches,
);
/** This browser's device tag, as the relay and every machine know it. */
function thisDeviceTag(): Promise<string> {
  return loadDeviceTag(
    (k) => localStorage.getItem(k),
    (k, v) => localStorage.setItem(k, v),
  );
}
const push = new PushEnrolment({
  baseUrl: location.origin,
  fetch: globalThis.fetch.bind(globalThis),
  pushManager: async () =>
    (await swRegistration)?.pushManager as PushManagerLike | undefined,
  // Async, so a browser without the Notification API refuses instead of throwing.
  requestPermission: async () => Notification.requestPermission(),
  preferences: pushPreferences,
  device: thisDeviceTag,
});
// Once per device, after its first sign-in with no saved push choice: offer to
// turn notifications on, from a tap, since a browser asks for permission only then.
const pushOffer = new PushOfferState(push, deviceStorage);

// One uploader for the sealed path; resource frames ride the channel directly
// (they are inert until a prompt references the resulting id).
const uploader = new AttachmentUploader((machineId, frame) => {
  const channel = client?.channelFor(machineId);
  if (!channel) return false;
  channel.sendFrame(frame);
  return true;
});
store.setResourceSink((frame) => uploader.handleFrame(frame));

// A pairing status line kept OUTSIDE #app so the outcome survives the tree
// redraw a successful pair triggers.
const pairStatus = document.createElement("p");
pairStatus.className = "pair-status";
pairStatus.setAttribute("role", "status");
// Every code, typed or from a link, goes through this prompt: the host
// enrols the machine, and this browser trusts it (its host key saved), only
// once the user says the codes match.
const pairPrompt = new PairPrompt({
  claim: async (code) => {
    const token = sessionToken;
    if (token === undefined) throw new Error("signed out");
    return claimPairing(
      {
        baseUrl: location.origin,
        fetch: globalThis.fetch.bind(globalThis),
        token,
        getItem: (k) => localStorage.getItem(k),
        setItem: (k, v) => localStorage.setItem(k, v),
      },
      code,
    );
  },
  confirm: async (answer) => {
    const token = sessionToken;
    if (token === undefined) throw new Error("signed out");
    await confirmPairing(
      {
        baseUrl: location.origin,
        fetch: globalThis.fetch.bind(globalThis),
        token,
      },
      answer,
    );
  },
  cancel: (answer) =>
    cancelPairing(
      { baseUrl: location.origin, fetch: globalThis.fetch.bind(globalThis) },
      answer,
    ),
  // `connect` re-reads the pairing blob, now carrying the new host key, so
  // the machine joins the tree.
  trust: async ({ machineId, hostPub }) => {
    const token = sessionToken;
    if (token === undefined) throw new Error("signed out");
    savePairing(
      (k) => localStorage.getItem(k),
      (k, v) => localStorage.setItem(k, v),
      machineId,
      hostPub,
    );
    await connect(token);
  },
  onOverlay: (close) => nav.overlay(close),
});

// Control frames go through the client's liveness gate (`sendControl`): sent
// at once over a link known live, else held until an ack proves it again.
// True once the machine's agent acked the frame (an agent too old to ack:
// once it was sent); false when the client could not take the frame, or
// dropped it unacked. So a Stop says "sent", and an answered question leaves
// its card, only once the host has them. The sign-in is the only passkey check.
async function sendControl(
  machineId: string,
  frame: ControlFrame,
): Promise<boolean> {
  return (await client?.sendControl(machineId, frame)) ?? false;
}

/** The window's timer, for a wait that must end without an answer. */
function afterMs(run: () => void, ms: number): () => void {
  const timer = window.setTimeout(run, ms);
  return () => window.clearTimeout(timer);
}

// Settings > About: this bundle's build and the builds this browser updated to.
const build = {
  id: __OMP_BUILD_ID__,
  agent: __OMP_AGENT_BUILD__,
  updates: () => readUpdateHistory(deviceStorage),
};

/** What a resend to a session on `machineId` works with. */
function resendDeps(
  machineId: string,
  confirmWithoutPhotos: () => Promise<boolean>,
): ResendDeps {
  return {
    store,
    upload: (id, file) => handlers.onUpload(id, file, () => {}),
    send: (frame) => client?.sendControl(machineId, frame) !== undefined,
    confirmWithoutPhotos,
  };
}

// A read like `mediaFetch`: straight onto the sealed channel.
store.embeds.connect((frame) => {
  const machineId = store.machineIdForSession(frame.sessionId);
  const channel =
    machineId === undefined ? undefined : client?.channelFor(machineId);
  channel?.sendFrame(frame);
  return channel !== undefined;
});
const handlers: ControlHandlers = {
  // Opening a session drops a tapped notification still waiting to open.
  onSelect: (id) => {
    taps.drop();
    nav.open(id);
  },
  onBack: () => nav.back(),
  onOverlay: (close) => nav.overlay(close),
  onPrompt: async (text, mode, attachments, images, command) => {
    const session = store.selectedSession();
    const machineId = store.selectedMachineId();
    if (!session || !machineId) return false;
    return sendNewPrompt(
      {
        store,
        send: (frame) => client?.sendControl(machineId, frame) !== undefined,
      },
      session.id,
      { text, mode, attachments, images, command },
    );
  },
  onResend: async (sessionId, clientId, confirmWithoutPhotos) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return "not-taken";
    return resendPrompt(
      resendDeps(machineId, confirmWithoutPhotos),
      sessionId,
      clientId,
    );
  },
  onResendTurn: async (sessionId, errorId, confirmWithoutPhotos) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return "not-taken";
    return resendFailedTurn(
      resendDeps(machineId, confirmWithoutPhotos),
      sessionId,
      errorId,
    );
  },
  onDiscard: (sessionId, clientId) => store.discardPrompt(sessionId, clientId),
  onInterrupt: async () => {
    const session = store.selectedSession();
    const machineId = store.selectedMachineId();
    if (!session || !machineId) return false;
    return sendControl(machineId, {
      t: "interrupt",
      sessionId: session.id,
    });
  },
  onServiceTier: async (sessionId, enabled) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    return sendControl(machineId, {
      t: "serviceTier",
      sessionId,
      enabled,
    });
  },
  onSetModel: async (sessionId, model) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    return sendControl(machineId, {
      t: "setModel",
      sessionId,
      model,
    });
  },
  onSetThinkingLevel: async (sessionId, level) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    return sendControl(machineId, {
      t: "setThinkingLevel",
      sessionId,
      level,
    });
  },
  onCompact: async (sessionId) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    return sendControl(machineId, {
      t: "compact",
      sessionId,
    });
  },
  onCloseSession: async (sessionId) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    return sendControl(machineId, { t: "closeSession", sessionId });
  },
  onCancelJob: async (sessionId, jobId) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    const sent = await sendControl(machineId, {
      t: "cancelJob",
      sessionId,
      jobId,
    });
    if (!sent)
      notice("Cancel not sent. Check the connection and try again.", {
        tone: "warn",
      });
    return sent;
  },
  // The controls show the switch or the rename waiting from the tap until
  // the session answers it; one the link could not take stops waiting.
  onSetMode: async (sessionId, request) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    store.beginModeChange(sessionId, request);
    const sent = await sendControl(machineId, {
      t: "setMode",
      sessionId,
      request,
    });
    if (!sent) store.failModeChange(sessionId);
    return sent;
  },
  onHostRename: async (sessionId, name) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    store.beginRename(sessionId, name);
    // The host's title is the session's name now: this device's own goes.
    renameSession(sessionId, "");
    const sent = await sendControl(machineId, {
      t: "renameSession",
      sessionId,
      name,
    });
    if (!sent) {
      store.failRename(sessionId);
      notice("Rename not sent. Check the connection and try again.", {
        tone: "warn",
      });
    }
    return sent;
  },
  rewind: rewindHandlers({
    store,
    control: (sessionId, frame) => {
      const machineId = store.machineIdForSession(sessionId);
      return machineId === undefined
        ? undefined
        : client?.sendControl(machineId, frame);
    },
    read: (sessionId, frame) => {
      const machineId = store.machineIdForSession(sessionId);
      const channel =
        machineId === undefined ? undefined : client?.channelFor(machineId);
      channel?.sendFrame(frame);
      return channel !== undefined;
    },
    schedule: afterMs,
  }),
  // A read like `transcriptFetch`: straight onto the sealed channel.
  onAgentTranscriptFetch: (sessionId, agentId, lastActivity) => {
    const machineId = store.machineIdForSession(sessionId);
    const channel =
      machineId === undefined ? undefined : client?.channelFor(machineId);
    if (!channel) {
      store.failAgentTranscriptFetch(
        sessionId,
        agentId,
        "Not connected to this session's machine.",
      );
      return;
    }
    const reqId = randomId();
    if (
      store.claimAgentTranscriptFetch(sessionId, agentId, reqId, lastActivity)
    )
      channel.sendFrame({
        t: "agentTranscriptFetch",
        sessionId,
        agentId,
        reqId,
      });
  },
  // Taken is enough, as for a prompt: the echo shows the message waiting
  // while the client holds it for a live link, and as not delivered if it
  // is dropped or the host refuses it.
  onAgentChat: async (sessionId, agentId, text) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) return false;
    const clientId = randomId();
    const taken =
      client?.sendControl(machineId, {
        t: "agentChat",
        sessionId,
        agentId,
        text,
        clientId,
      }) !== undefined;
    if (taken) store.addAgentChat(sessionId, agentId, text, clientId);
    return taken;
  },
  onUpload: async (sessionId, file, onProgress, signal) => {
    const machineId = store.machineIdForSession(sessionId);
    if (!machineId) throw new Error("session has no machine");
    return uploader.upload(machineId, sessionId, file, onProgress, signal);
  },
  // A read like `sync`: straight onto the sealed channel. The channel is
  // checked first so a fetch that cannot go yet is not spent; the next draw
  // asks again.
  onMediaFetch: (sessionId, mediaId) => {
    const machineId = store.machineIdForSession(sessionId);
    const channel =
      machineId === undefined ? undefined : client?.channelFor(machineId);
    if (channel && store.claimMediaFetch(sessionId, mediaId))
      channel.sendFrame({ t: "mediaFetch", sessionId, mediaId });
  },
  onToolOutputFetch: (sessionId, callId) => {
    const machineId = store.machineIdForSession(sessionId);
    const channel =
      machineId === undefined ? undefined : client?.channelFor(machineId);
    if (channel && store.claimToolOutputFetch(sessionId, callId))
      channel.sendFrame({ t: "toolOutputFetch", sessionId, callId });
  },
  embeds: store.embeds,
  onTranscriptFetch: (sessionId) => {
    const machineId = store.machineIdForSession(sessionId);
    const channel =
      machineId === undefined ? undefined : client?.channelFor(machineId);
    if (!channel) return;
    const before = store.claimTranscriptFetch(sessionId);
    if (before !== undefined)
      channel.sendFrame({ t: "transcriptFetch", sessionId, before });
  },
  onSpawn: async (machineId, opts) => {
    const spawnId = randomId();
    // Taken is enough: the waiting screen fails on its own deadline if the
    // session never registers.
    const taken =
      client?.sendControl(machineId, spawnFrame(machineId, opts, spawnId)) !==
      undefined;
    if (taken) beginPendingSpawn(machineId, opts, spawnId);
    return taken;
  },
  onContinue: (sessionId) => continueSession(sessionId, handlers.onSpawn),
  onForkSpawn: () => forkPendingSpawn(handlers.onSpawn),
  // A read like `sync`: straight onto the sealed channel, no passkey check.
  // The held answer is dropped first, so the list loads afresh.
  history: {
    request: (machineId, cwd) => {
      const channel = client?.channelFor(machineId);
      if (!channel) return false;
      store.clearHistory(machineId, cwd);
      channel.sendFrame({ t: "historyRequest", cwd });
      return true;
    },
    entries: (machineId, cwd) => store.historyFor(machineId, cwd),
    allProjects: (machineId) => store.historyAllProjects(machineId),
  },
  onCancelSpawn: cancelPendingSpawn,
  onInteractionReply: async (sessionId, id, response) => {
    const machineId = store.machineIdForSession(sessionId);
    if (
      !store.pendingInteractions(sessionId).some((request) => request.id === id)
    )
      return true;
    if (!machineId) return false;
    const sent = await sendControl(machineId, {
      t: "interactionReply",
      sessionId,
      id,
      response,
    });
    if (sent) store.dismissInteraction(sessionId, id);
    return sent;
  },
  onPair: (code) => pairAndRefresh(code, "typed"),
  onSignOut: signOut,
  onRenameMachine: renameMachine,
  onPinSession: pinSession,
  onRenameSession: renameSession,
  onForgetMachine: forgetAndRefresh,
  pairedMachines: () => {
    const names = machineLabels.names;
    return new Map(
      pairedMachineIds((k) => localStorage.getItem(k)).map((machineId) => [
        machineId,
        names.get(machineId) ?? machineId,
      ]),
    );
  },
  deviceId: thisDeviceTag,
  machineLastSeen: (machineId) => machinePresence.lastSeen(machineId),
  projectIcon: (machineId, name) => projectIcons.icon(machineId, name),
  machineBuild: (machineId) => store.machineBuild(machineId),
  usage: () => store.usage(),
  notifyAway: {
    awaySec: (machineId) => awayPolicy.awaySec(machineId),
    setAwaySec: (machineId, awaySec) => {
      const saved = awayPolicy.set(machineId, awaySec);
      client?.sendNotifyPolicy(machineId, awaySec);
      return saved;
    },
  },
  push,
  build,
  relayState: () => client?.relayState ?? "offline",
  connectionStatus: () =>
    connectionStatus({
      relay: client?.relayState ?? "offline",
      connectedOnce: relayConnectedOnce,
      networkOnline: navigator.onLine,
      checking: client?.holdsControls ?? false,
    }),
  onRetryConnection: () => client?.wake(),
  appearance,
  // Async, so a request made after sign-out rejects instead of throwing.
  account: {
    get method() {
      return sessionMethod(sessionToken ?? "") ?? "passkey";
    },
    passkeyAvailable: capabilities().passkey,
    methods: async () => authMethods(authDeps),
    passkeys: async () => listPasskeys(authDeps, signedInToken()),
    revokePasskey: async (credentialId, check) =>
      revokePasskey(authDeps, signedInToken(), credentialId, check),
    addPasskey: async (check) =>
      registerPasskey(authDeps, signedInToken(), check),
    machines: async () => listMachines(authDeps, signedInToken()),
    revokeMachine: async (machineId, check) =>
      revokeMachine(authDeps, signedInToken(), machineId, check),
    setPasswordSignIn: async (enabled, check) =>
      setPasswordSignIn(authDeps, signedInToken(), enabled, check),
    signOutEverywhere: async (check) =>
      signOutEverywhere(authDeps, signedInToken(), check),
  },
  signIn,
};

/** The active handler set; swapped to loopback senders in local dev mode. */
let activeHandlers: ControlHandlers = handlers;

// Drive the app straight from the loopback host-agent: no auth, no aggregator.
// The store renders identically because the loopback frames are the same
// `ClientMessage`s the sealed phone path carries.
function connectLocal(): void {
  const local = new LocalClient(store);
  const send = (frame: DownlinkFrame): true => {
    local.send(frame);
    return true;
  };
  const localUploader = new AttachmentUploader((_machineId, frame) => {
    local.send(frame);
    return true;
  });
  store.setResourceSink((frame) => localUploader.handleFrame(frame));
  const localResendDeps = (
    confirmWithoutPhotos: () => Promise<boolean>,
  ): ResendDeps => ({
    store,
    upload: (id, file) =>
      localUploader.upload(
        store.machineIdForSession(id) ?? id,
        id,
        file,
        () => {},
      ),
    send,
    confirmWithoutPhotos,
  });
  store.embeds.connect((frame) => send(frame));
  activeHandlers = {
    onSelect: (id) => nav.open(id),
    onBack: () => nav.back(),
    onOverlay: (close) => nav.overlay(close),
    onPrompt: async (text, mode, attachments, images, command) => {
      const session = store.selectedSession();
      if (!session) return false;
      return sendNewPrompt({ store, send }, session.id, {
        text,
        mode,
        attachments,
        images,
        command,
      });
    },
    onResend: async (sessionId, clientId, confirmWithoutPhotos) =>
      resendPrompt(localResendDeps(confirmWithoutPhotos), sessionId, clientId),
    onResendTurn: async (sessionId, errorId, confirmWithoutPhotos) =>
      resendFailedTurn(
        localResendDeps(confirmWithoutPhotos),
        sessionId,
        errorId,
      ),
    onDiscard: (sessionId, clientId) =>
      store.discardPrompt(sessionId, clientId),
    onInterrupt: async () => {
      const session = store.selectedSession();
      return session ? send({ t: "interrupt", sessionId: session.id }) : false;
    },
    onServiceTier: async (sessionId, enabled) =>
      send({ t: "serviceTier", sessionId, enabled }),
    onSetModel: async (sessionId, model) =>
      send({ t: "setModel", sessionId, model }),
    onSetThinkingLevel: async (sessionId, level) =>
      send({ t: "setThinkingLevel", sessionId, level }),
    onCompact: async (sessionId, instructions) =>
      send({ t: "compact", sessionId, instructions }),
    onCloseSession: async (sessionId) => send({ t: "closeSession", sessionId }),
    onCancelJob: async (sessionId, jobId) =>
      send({ t: "cancelJob", sessionId, jobId }),
    onSetMode: async (sessionId, request) => {
      store.beginModeChange(sessionId, request);
      return send({ t: "setMode", sessionId, request });
    },
    onHostRename: async (sessionId, name) => {
      store.beginRename(sessionId, name);
      renameSession(sessionId, "");
      return send({ t: "renameSession", sessionId, name });
    },
    rewind: rewindHandlers({
      store,
      control: async (_sessionId, frame) => send(frame),
      read: (_sessionId, frame) => send(frame),
      schedule: afterMs,
    }),
    onAgentTranscriptFetch: (sessionId, agentId, lastActivity) => {
      const reqId = randomId();
      if (
        store.claimAgentTranscriptFetch(sessionId, agentId, reqId, lastActivity)
      )
        send({ t: "agentTranscriptFetch", sessionId, agentId, reqId });
    },
    onAgentChat: async (sessionId, agentId, text) => {
      const clientId = randomId();
      const sent = send({ t: "agentChat", sessionId, agentId, text, clientId });
      if (sent) store.addAgentChat(sessionId, agentId, text, clientId);
      return sent;
    },
    onUpload: async (sessionId, file, onProgress, signal) => {
      const machineId = store.machineIdForSession(sessionId) ?? sessionId;
      return localUploader.upload(
        machineId,
        sessionId,
        file,
        onProgress,
        signal,
      );
    },
    onMediaFetch: (sessionId, mediaId) => {
      if (store.claimMediaFetch(sessionId, mediaId))
        send({ t: "mediaFetch", sessionId, mediaId });
    },
    onToolOutputFetch: (sessionId, callId) => {
      if (store.claimToolOutputFetch(sessionId, callId))
        send({ t: "toolOutputFetch", sessionId, callId });
    },
    embeds: store.embeds,
    onTranscriptFetch: (sessionId) => {
      const before = store.claimTranscriptFetch(sessionId);
      if (before !== undefined)
        send({ t: "transcriptFetch", sessionId, before });
    },
    onSpawn: async (machineId, opts) => {
      const spawnId = randomId();
      const sent = send(spawnFrame(machineId, opts, spawnId));
      if (sent) beginPendingSpawn(machineId, opts, spawnId);
      return sent;
    },
    onContinue: (sessionId) =>
      continueSession(sessionId, activeHandlers.onSpawn),
    onForkSpawn: () => forkPendingSpawn(activeHandlers.onSpawn),
    history: {
      request: (machineId, cwd) => {
        store.clearHistory(machineId, cwd);
        return send({ t: "historyRequest", cwd });
      },
      entries: (machineId, cwd) => store.historyFor(machineId, cwd),
      allProjects: (machineId) => store.historyAllProjects(machineId),
    },
    onCancelSpawn: cancelPendingSpawn,
    onRenameMachine: renameMachine,
    onPinSession: pinSession,
    onRenameSession: renameSession,
    onInteractionReply: async (sessionId, id, response) => {
      const ok = send({ t: "interactionReply", sessionId, id, response });
      store.dismissInteraction(sessionId, id);
      return ok;
    },
    machineLastSeen: (machineId) => machinePresence.lastSeen(machineId),
    projectIcon: (machineId, name) => projectIcons.icon(machineId, name),
    machineBuild: (machineId) => store.machineBuild(machineId),
    usage: () => store.usage(),
    build,
    appearance,
  };
  local.start();
  showWorkspace();
}

function orbFor(id: string): Activity | null {
  return sessionOrb(
    store.transcriptFor(id),
    store.pendingInteractions(id),
    store.needsDeskApproval(id),
  );
}

function pulseFor(id: string): SessionPulse | null {
  return sessionPulseFor(
    store.transcriptFor(id),
    store.needsAttention(id),
    store.pendingInteractions(id).length > 0,
  );
}

// The app's one root: the sign-in screen while signed out, else the
// workspace. A replay or a busy stream lands many frames per animation frame;
// the store changes on each, but the workspace reads it once per frame.
const changes = new PerFrame(store);
const appProps = islandProps<AppProps>({
  signIn: undefined,
  workspace: undefined,
});
const appRoot = mountApp(app, appProps);

/** Show the workspace for `activeHandlers`, in place of the sign-in screen. */
function showWorkspace(): void {
  appProps.signIn = undefined;
  appProps.workspace ??= {
    store,
    changes,
    handlers: activeHandlers,
    sessionPulse: pulseFor,
    orbState: orbFor,
    connection: undefined,
    update: updateReload,
  };
  showConnection();
}

/** The relay link changed (or the client did): the dots follow it. */
function showConnection(): void {
  if (appProps.workspace !== undefined)
    appProps.workspace.connection = activeHandlers.connectionStatus?.();
}

// The service worker opens each machine's sealed push notices with the key its
// pairing derives (`notifyKey(rx)`) and names the machine as this device does,
// so both are copied into Cache Storage for it whenever the paired machines
// load (sign-in, pair, forget) and after a rename. Copies run one at a time,
// each writing the machines and names as they are when it runs, so the newest
// is the one left. Local dev runs no service worker; `globalThis.caches` is
// undefined outside a secure context.
const workerCaches = isLocalDev ? undefined : globalThis.caches;
let pairedForWorker: readonly PairedMachine[] = [];
let notifyKeysCopied = Promise.resolve();
function copyNotifyKeys(): void {
  if (workerCaches === undefined) return;
  notifyKeysCopied = notifyKeysCopied
    .then(async () => {
      const machines = new Map<string, NotifyMachine>();
      for (const { machineId, keys } of pairedForWorker)
        machines.set(machineId, {
          key: await notifyKey(keys.rx),
          label: machineLabels.names.get(machineId) ?? machineId,
        });
      await saveNotifyKeys(workerCaches, machines);
    })
    .catch(() => {
      // Unwritable: the worker keeps its last copy, and a machine it has no
      // key for gets the generic notification.
    });
}

// The session notifications the user dismissed on this device, which the
// worker records here: each machine is told once its channel is ready
// (`noticeSeen`), so it sends no clear for a notification already gone. A
// clear finding nothing to close still shows a quiet notification (see
// `clearSession` in core/sw-push). Reported on sign-in, on every channel
// ready, whenever the page comes back on screen, and when the worker says
// one was just dismissed.
const dismissedNotices =
  workerCaches === undefined ? undefined : new DismissedNotices(workerCaches);
function reportDismissedNotices(): void {
  if (client !== undefined) void dismissedNotices?.report(client);
}

// The session notification tapped last, which the worker records here: on
// Android neither its message nor the address of the window it opens is sure
// to reach this page (see core/pending-tap). Taken on load, whenever the page
// comes on screen, and when the worker's message arrives, whose own target
// stands in when storage lost the record.
const pendingTap =
  workerCaches === undefined
    ? undefined
    : new PendingTap(workerCaches, () => Date.now(), consoleNotifyLog);
function takeTappedNotification(
  on: "load" | "visible" | "worker message",
  fallback?: NotificationTarget,
): void {
  consoleNotifyLog("take pending tap", {
    on,
    fallback:
      fallback === undefined
        ? "none"
        : sessionTag(fallback.machineId, fallback.sessionId),
    storage: pendingTap === undefined ? "none" : "prefs cache",
  });
  if (pendingTap === undefined) {
    if (fallback !== undefined) taps.tapped(fallback);
    return;
  }
  void pendingTap.take().then((target) => {
    const tapped = target ?? fallback;
    if (tapped !== undefined) taps.tapped(tapped);
  });
}

/**
 * The user sees this page now: close the quiet notifications pushes left (see
 * `closeLeftovers` in core/sw-push), and the notification of the session
 * selected, just selected or on screen again. The worker shows one per
 * session, under its session tag. The session's machine is told, so it pushes
 * no clear for a notification already closed here (see `clearSession` in
 * core/sw-push). Each check logs what triggered it (`on`), the selected
 * session's tag against the notifications showing, and the state of the
 * channel its `noticeSeen` went to (see core/notify-log).
 */
function closeSeenNotification(on: "select" | "visible" | "wait"): void {
  const container = isLocalDev ? undefined : navigator.serviceWorker;
  if (!container) return;
  if (document.visibilityState !== "visible") {
    consoleNotifyLog("seen check skipped: page hidden", { on });
    return;
  }
  const session = store.selectedSession();
  const machineId = store.selectedMachineId();
  const seen =
    session === undefined || machineId === undefined
      ? undefined
      : { machineId, sessionId: session.id };
  let noticeSeen = "no session";
  if (seen !== undefined) {
    const at = store.seenWaitAt(seen.sessionId);
    const channel = client?.channelFor(seen.machineId);
    noticeSeen =
      channel === undefined
        ? "no channel"
        : client?.channelReady(seen.machineId) === true
          ? "channel ready"
          : "channel not ready";
    channel?.sendFrame({
      t: "noticeSeen",
      sessionId: seen.sessionId,
      ...(at === undefined ? {} : { at }),
    });
  }
  const selected =
    seen === undefined ? "none" : sessionTag(seen.machineId, seen.sessionId);
  void container.ready
    .then(async (registration) => {
      consoleNotifyLog("seen check", {
        on,
        selected,
        showing: await listShown(registration),
        noticeSeen,
      });
      await closeLeftovers(registration, Date.now());
      if (seen === undefined) return;
      for (const shown of await registration.getNotifications({
        tag: selected,
      }))
        shown.close();
    })
    .catch((error: unknown) => {
      // No notifications to close where the worker can't be reached.
      consoleNotifyLog("seen check failed", { on, error: String(error) });
    });
}

// A wait that begins while its session is on screen is seen at once: its
// machine is told, like one seen by opening the session.
let reportedSeenWait: string | undefined;
store.subscribe(() => {
  const session = store.selectedSession();
  const at = session && store.seenWaitAt(session.id);
  if (session === undefined || at === undefined) return;
  const key = `${session.id}:${at}`;
  if (key === reportedSeenWait) return;
  reportedSeenWait = key;
  closeSeenNotification("wait");
});

// A tapped notification's session opens as a tap in the session list does,
// but never from rows in doubt (see core/notification-tap): until its
// machine's list is current, and when the session ended or its machine is
// offline, the list shows instead. Signed out, it waits for sign-in; opening
// a session meanwhile drops it; a reload of this window keeps it.
const taps = new NotificationTaps({
  storage: {
    getItem: (k) => sessionStorage.getItem(k),
    setItem: (k, v) => sessionStorage.setItem(k, v),
    removeItem: (k) => sessionStorage.removeItem(k),
  },
  pairedMachineIds: () => pairedMachineIds((k) => localStorage.getItem(k)),
  ready: () => client !== undefined,
  tree: () => store.tree(),
  connecting: () => store.connecting(),
  hidden: () => document.visibilityState !== "visible",
  probe: () => client?.probe(),
  openSession: () => {
    const session = store.selectedSession();
    const machineId = store.selectedMachineId();
    return session === undefined || machineId === undefined
      ? undefined
      : { machineId, sessionId: session.id };
  },
  open: (sessionId) => nav.open(sessionId),
  back: () => nav.back(),
  ended: (target) => tapNotices.ended(target),
  offline: (machineId) => tapNotices.offline(machineId),
  notPaired: () => tapNotices.notPaired(),
  log: consoleNotifyLog,
});

// The session open in this window comes back after a reload, once its machine
// lists it (see core/open-session). A tapped notification waiting, or a
// session already open, comes first.
const openSession = new OpenSessionMemory({
  storage: {
    getItem: (k) => sessionStorage.getItem(k),
    setItem: (k, v) => sessionStorage.setItem(k, v),
    removeItem: (k) => sessionStorage.removeItem(k),
  },
  tree: () => store.tree(),
  connecting: () => store.connecting(),
  open: (sessionId) => nav.open(sessionId),
});
function settleOpenSession(): void {
  if (client === undefined || taps.pending()) return;
  openSession.settle(
    store.selectedSession() !== undefined || store.pendingSpawn() !== undefined,
  );
}

async function connect(token: string): Promise<void> {
  sessionToken = token;
  const machines = await loadPairedMachines((k) => localStorage.getItem(k));
  pairedForWorker = machines;
  // The relay lists only machines that are connected; the store keeps the
  // rest of these in the tree as offline.
  store.setPairedMachines(machines.map((machine) => machine.machineId));
  copyNotifyKeys();
  // Each dial presents the sign-in's token as it is then: a renewal replaces it.
  // The token rides as a subprotocol, out of the URL.
  const dial = () => {
    const { url, protocols } = relayDial(
      location.origin,
      sessionToken ?? token,
    );
    return browserSocket(url, protocols);
  };
  // Rebuild from scratch: tear down any previous client so re-connecting after a
  // pair never leaves a second live socket. `draw` is subscribed once at boot.
  client?.stop();
  // `relayConnectedOnce` spans the sign-in, not one client: a rebuild (after a
  // pair or a forget) while the relay is unreachable still says reconnecting.
  const next = new PhoneClient(dial, machines, store, {
    // Settings > About and the connection dot show the relay link, so a
    // change redraws.
    onRelayState: (state) => {
      if (state === "connected") relayConnectedOnce = true;
      showConnection();
    },
    // The relay ended this sign-in ("revoked": a passkey was revoked, or every
    // device was signed out, possibly from another device), or its token ran
    // out or is no longer accepted ("expired"): straight to the sign-in screen.
    onSignedOut: (reason) =>
      signOut(
        SIGNED_OUT_NOTICE[reason],
        reason === "expired" ? "lapse" : "end",
      ),
    tokenExpiresAt: sessionTokenExpMs(token),
    tokenIssuedAt: sessionTokenLifetime(token)?.issuedAtMs,
    // Asks about the sign-in's token as it is now: a renewal replaces it.
    checkSession: () => checkSession(authDeps, sessionToken ?? token),
    // Less than half the lifetime left: trade the token for a fresh one. It is
    // dialled with from now on, kept where the old one was (this device's
    // storage for a remembered sign-in, else only this page), and handed to
    // push, which signs its own requests with it.
    renewSession: () =>
      renewSignIn({
        deps: authDeps,
        token: () => sessionToken,
        adopt: (renewed) => {
          sessionToken = renewed;
          try {
            if (hasRememberedSessionToken(localStorage))
              rememberSessionToken(localStorage, renewed);
          } catch {
            // Storage refused it: the older token stays there, good until it
            // expires, and this page runs on the fresh one.
          }
          push.tokenRenewed(renewed);
        },
      }),
    // A new link may have lost upload chunks or their counts: send again.
    onChannelReady: (machineId) => {
      reportDismissedNotices();
      uploader.resume(machineId);
    },
    // A control frame waiting for the link, or no longer: the dot says
    // "Checking connection…" meanwhile.
    onHeldChange: showConnection,
    // The relay names the web build it serves on every (re)connect and the
    // moment a deploy lands. Another build than this page's: have the service
    // worker fetch it now. Once the new worker takes control, the
    // `controllerchange` handler decides the reload. Local dev and a preview
    // register no worker, so they ignore it.
    buildId: __OMP_BUILD_ID__,
    onWebBuild: () =>
      void swRegistration
        .then((registration) => registration?.update())
        .catch(() => {
          // Offline mid-check: the browser checks again at the next load.
        }),
  });
  client = next;
  next.start();
  // A token already expired signs out synchronously inside start(): the login
  // screen is up and this client is gone, so draw no workspace for it.
  if (client !== next) return;
  showWorkspace();
  reportDismissedNotices();
  void push.signedIn(token).then(() => pushOffer.offerIfNeeded());
  // A notification tapped before sign-in, or before a reload, opens its
  // session once its list is current.
  taps.settle();
  settleOpenSession();
  // A pairing link opened before sign-in is offered now; nothing is claimed
  // until the user presses Pair.
  const linked = pairLinkCode;
  pairLinkCode = undefined;
  if (linked !== undefined) void pairAndRefresh(linked, "link");
}

// Forget a remembered device: drop the stored token, tear the client down, and
// return to the login screen, which shows `notice` when given. Works whether
// or not the token was persisted. Unless the sign-in only lapsed ("lapse":
// the token expired, so a tapped notification should still reach the sign-in),
// the device also stops getting notifications: see `endNotifications`.
function signOut(notice?: string, mode: "end" | "lapse" = "end"): void {
  forgetSessionToken(localStorage);
  sessionListCache.clear();
  recentlyEnded.clear();
  projectIcons.clear();
  pairedNotice.dismiss();
  if (mode === "end") {
    openSession.remember(undefined);
    // The next person at this device sees none of the text sent from it.
    clearPromptData(deviceStorage);
  }
  sessionToken = undefined;
  relayConnectedOnce = false;
  client?.stop();
  client = undefined;
  // Signed out, no session is known to wait here.
  badgeCount = undefined;
  void showBadge(pageBadge, 0);
  if (mode === "end") endNotifications();
  void renderLogin(notice);
}

// A signed-out device must not keep showing session titles on its lock
// screen: drop its push subscription, the keys the service worker opens
// notices with, and the notifications still showing. The next sign-in
// subscribes and copies the keys again.
function endNotifications(): void {
  void push.signedOut();
  pushOffer.hide();
  pairedForWorker = [];
  copyNotifyKeys();
  const container = isLocalDev ? undefined : navigator.serviceWorker;
  void container?.ready
    .then(async (registration) => {
      for (const shown of await registration.getNotifications()) shown.close();
    })
    .catch(() => {
      // No notifications to close where the worker can't be reached.
    });
}

/** How long a machine just paired reads "Connecting…" before "Offline". */
const PAIRED_CONNECT_MS = 30_000;

// Pair a new machine through the prompt (a link's code asks first), then say
// which one was paired, in the Settings form and in a toast that outlives it
// (a link's pairing never opens Settings). True once one was paired. Signed
// out, a code waits for the next sign-in.
async function pairAndRefresh(
  code: string,
  source: PairSource,
): Promise<boolean> {
  if (sessionToken === undefined) {
    pairLinkCode = code;
    return false;
  }
  pairStatus.textContent = "";
  const machineId = await pairPrompt.pair(code, source);
  if (machineId === undefined) return false;
  const name = machineLabels.names.get(machineId) ?? machineId;
  store.setConnecting(machineId, true);
  setTimeout(() => store.setConnecting(machineId, false), PAIRED_CONNECT_MS);
  pairStatus.textContent = `Paired ${name}.`;
  pairedNotice.show(
    machineId,
    `Paired ${name}. Its sessions appear when it reports in.`,
    store.tree(),
  );
  return true;
}

// Name a machine on this device only; the store overlays the name on its tree,
// so the rail, session header and dialogs all show it.
function renameMachine(machineId: string, label: string): boolean {
  const saved = machineLabels.rename(machineId, label);
  store.setMachineLabels(machineLabels.names);
  copyNotifyKeys();
  // Redraw now: the settings row regains focus right after this returns, and a
  // reorder deferred to the next frame would detach the focused row.
  changes.flush();
  flushSync();
  return saved;
}

// Pin and name sessions on this device only; the store overlays both on its
// tree, and the moved row or new title is the feedback. Only a write that did
// not reach storage is worth a word.
function pinSession(sessionId: string, pinned: boolean): void {
  changeSessionPref(sessionId, (machineId) =>
    sessionPrefs.setPinned(machineId, sessionId, pinned),
  );
}

function renameSession(sessionId: string, name: string): void {
  changeSessionPref(sessionId, (machineId) =>
    sessionPrefs.rename(machineId, sessionId, name),
  );
}

/** Apply `change` under the machine a listed or ended-this-load session ran
 *  on; `change` returns false when storage refused the write. */
function changeSessionPref(
  sessionId: string,
  change: (machineId: string) => boolean,
): void {
  const machineId =
    store.machineIdForSession(sessionId) ??
    store.endedSession(sessionId)?.machineId;
  if (machineId === undefined) return;
  const saved = change(machineId);
  store.setSessionPrefs(sessionPrefs.all);
  if (!saved)
    notice(
      "Saved until this page reloads: this browser's storage is unavailable.",
      { tone: "warn" },
    );
}

// Forget a machine on this browser only: drop its host key from the pairing
// blob (the phone identity and other machines stay), its name on this device
// and everything the store holds for it, then rebuild the client without it.
// The host keeps running and pairs again with a new code; nothing is revoked
// host-side.
async function forgetAndRefresh(machineId: string): Promise<boolean> {
  forgetPairing(
    (k) => localStorage.getItem(k),
    (k, v) => localStorage.setItem(k, v),
    machineId,
  );
  // Stop the old client first so a frame already in flight can't re-add it.
  client?.stop();
  client = undefined;
  machineLabels.rename(machineId, "");
  store.setMachineLabels(machineLabels.names);
  store.forgetMachine(machineId);
  // Its notices stop opening at once, even if reconnecting fails below.
  pairedForWorker = pairedForWorker.filter(
    (machine) => machine.machineId !== machineId,
  );
  copyNotifyKeys();
  // The forget is done once storage is written; a failed reconnect is reported
  // separately so the user isn't told to retry a forget that already happened.
  if (sessionToken === undefined) return true;
  try {
    await connect(sessionToken);
    return true;
  } catch {
    showConnection();
    return false;
  }
}

/** A new sign-in: keep it as chosen, then open the workspace with it. */
async function signedIn(token: string, remember: boolean): Promise<void> {
  // The choice made here is this device's Keep me signed in from now on; off
  // also forgets a sign-in remembered before.
  signIn.setKeepSignedIn(remember);
  if (remember) rememberSessionToken(localStorage, token);
  // Session titles stay on this device only for a remembered sign-in.
  sessionListCache.persist(remember);
  recentlyEnded.persist(remember);
  await connect(token);
}

async function renderLogin(notice?: string): Promise<void> {
  // Unreachable, the relay can't say: offer every sign-in this browser can
  // do, and the attempt reports the failure.
  const methods: SignInMethods = await authMethods(authDeps).catch(() => ({
    password: true,
    passkey: true,
  }));
  // Signed in meanwhile (a remembered token restored, say): stay there.
  if (sessionToken !== undefined) return;
  appProps.signIn = {
    methods,
    passkeyAvailable: capabilities().passkey,
    keepSignedIn: signIn.keepSignedIn,
    notice,
    onPasswordLogin: async (password, remember) => {
      const result = await loginPassword(authDeps, password, remember);
      if (result.ok) await signedIn(result.token, remember);
      return result;
    },
    // A refused or failed passkey sign-in, or a connect that throws after it,
    // all read "Sign-in failed." on the screen.
    onPasskeyLogin: async (remember) => {
      try {
        const result = await loginPasskey(authDeps, remember);
        if (!result.verified || !result.token) return false;
        await signedIn(result.token, remember);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// Register the service worker up front; its `pushManager` is reused to enrol for
// attention pushes after login.
const swRegistration =
  isLocalDev || __OMP_PREVIEW__
    ? Promise.resolve(undefined)
    : registerServiceWorker(navigator, "/sw.js");
// Apply a new deploy: the relay announces it on every (re)connect and the
// moment it lands, and the worker fetches it (`onWebBuild` in `connect`).
// When the freshly installed SW claims this page, the new
// shell (its hashed JS and CSS) only runs after a reload. Reload at once while
// the user has not touched the page since it came on screen, and say so on
// the next load; the session open (or a tapped notification's, still waiting)
// opens again once the new build's list is current. While they read or work,
// the reload waits for the next time the page hides, so it never takes their
// scroll position, open cards or search. When a session holds an unsent
// draft, a passkey prompt is open or page-only work is under way, the reload
// is held until the user is ready. Either way the rail's "Update now" button
// offers the held build; nothing else does. Guarded to fire once, and never
// on the first-ever install (no prior controller).
const updateReload = new UpdateReload({
  storage: {
    getItem: (k) => sessionStorage.getItem(k),
    setItem: (k, v) => sessionStorage.setItem(k, v),
    removeItem: (k) => sessionStorage.removeItem(k),
  },
  history: deviceStorage,
  reload: () => {
    const session = store.selectedSession();
    const machineId = store.selectedMachineId();
    taps.carry(
      session === undefined || machineId === undefined
        ? undefined
        : { machineId, sessionId: session.id },
    );
    location.reload();
  },
});
// Mounted once, over every screen: the toast (confirmations) and the dock of
// floating notices (the push offer, and `notice()`).
mount(Toaster, { target: document.body });
mount(NoticeDock, {
  target: document.body,
  props: { pushOffer },
});
updateReload.announce(__OMP_BUILD_ID__);
/** The user pressed, touched, wheeled or typed since the page last came on
 *  screen: an update reload waits for the page to hide. */
let interactedSinceShown = false;
for (const type of ["pointerdown", "keydown", "wheel", "touchstart"])
  window.addEventListener(
    type,
    () => {
      interactedSinceShown = true;
    },
    { capture: true, passive: true },
  );
function updateState(): UpdateState {
  return {
    hasDraft: appRoot.hasDraft(),
    passkeyOpen: openPasskeyPrompts > 0,
    // Held or unacked controls, uploads, and the photos of an unconfirmed
    // prompt live only in this page: a reload would lose them. The prompt's
    // text this device keeps (`UnsentPrompts`).
    busy:
      client?.controlsInFlight === true ||
      store.hasUnkeptEcho() ||
      store.hasOpenRewind() ||
      uploader.hasActiveTransfers(),
    hidden: document.visibilityState !== "visible",
    interacted: interactedSinceShown,
  };
}
if (!isLocalDev && navigator.serviceWorker) {
  let handled = false;
  const hadController = navigator.serviceWorker.controller !== null;
  if (!__OMP_PREVIEW__)
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (handled || !hadController) return;
      handled = true;
      updateReload.apply(decideUpdateAction(updateState()));
    });
  // A tapped notification asks this window to open its session; a dismissed
  // one is reported to its machine.
  navigator.serviceWorker.addEventListener("message", (event) => {
    const message = WorkerMessage.safeParse(event.data);
    if (!message.success) return;
    if (message.data.type === "open-session")
      takeTappedNotification("worker message", {
        machineId: message.data.machineId,
        sessionId: message.data.sessionId,
      });
    else reportDismissedNotices();
  });
}
document.body.append(pairStatus);
// Mounted once; it shows (portalled to the body) while a pairing runs.
mount(PairDialog, { target: document.body, props: { prompt: pairPrompt } });
// Resolve a pending spawn the moment the host reports its session (matched by
// the spawnId nonce), opening it through `nav` so history stays correct. A
// session that registers after the deadline (`failed`) is still opened while
// the failure screen is up. Registered before the workspace reads the store
// (`changes`), so the session view replaces the waiting screen in one pass.
store.subscribe(() => {
  const status = store.pendingSpawn()?.status;
  if (status !== "waiting" && status !== "live" && status !== "failed") return;
  const id = store.resolveSpawn();
  if (id === undefined) return;
  clearSpawnTimer();
  store.clearSpawn();
  nav.open(id);
});
// omp moves a session to a new id on a fork at an entry or a promoted `/btw`
// (a desk rewind before omp 19.4.9 too; since then it rewinds in place), and
// when it resumed one off a file another live omp holds: follow the open
// session there, as a session-to-session switch. The old id may already be
// gone from the list.
store.subscribe(() => {
  const selectedId = store.getState().selectedSessionId;
  const moved = selectedId && store.movedTo(selectedId);
  if (moved) nav.open(moved);
});
// A tapped notification waiting on its machine's list, and the app badge,
// follow every change. The paired notice reads the tree, which the store
// builds anew on each read, so only while it waits, and once a frame.
store.subscribe(() => taps.settle());
changes.subscribe(() => {
  if (pairedNotice.waiting) pairedNotice.settle(store.tree());
});
// The open session is kept for a reload, which reopens it once listed.
let rememberedSelection: string | undefined;
store.subscribe(() => {
  const selectedId = store.getState().selectedSessionId;
  if (selectedId !== rememberedSelection) {
    rememberedSelection = selectedId;
    const machineId = store.selectedMachineId();
    if (selectedId === undefined) openSession.remember(undefined);
    else if (machineId !== undefined)
      openSession.remember({ machineId, sessionId: selectedId });
  }
  settleOpenSession();
});
store.subscribe(updateBadge);

// Resume from background: a suspended tab freezes the keepalive, so the relay
// may have idle-closed the socket while the client never saw it (half-open).
// Visible again, the client probes: a healthy link stays (no redial, no full
// resync), a dead or down one redials at once. The network coming back or a
// bfcache restore redials outright. Either way a deploy made meanwhile is
// found: a live link heard it land, and a redial hears the build the relay
// serves (`onWebBuild`). Hidden, a new build held while the user
// was using the page loads unseen, unless that would lose a draft, a passkey
// prompt or page-only work (then it stays held for the rail's Update now).
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (updateReload.waiting)
      updateReload.apply(decideUpdateAction(updateState()));
    return;
  }
  interactedSinceShown = false;
  closeSeenNotification("visible");
  reportDismissedNotices();
  takeTappedNotification("visible");
  client?.probe();
});
// The connection dot follows the network too; the redial alone may leave the
// relay link state unchanged (already dialling), so redraw either way.
window.addEventListener("online", () => {
  client?.wake();
  if (client) showConnection();
});
window.addEventListener("offline", () => {
  if (client) showConnection();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) client?.wake();
});
// Auto-connect a remembered device when its token is still unexpired (the
// aggregator re-verifies the signature and can still reject it); otherwise show
// the login screen. A stale or malformed stored token is cleared, not presented,
// and the login screen says the sign-in expired.
if (isLocalDev) {
  store.restoreCachedList();
  connectLocal();
} else {
  // A window opened by a tapped notification starts on its session. The
  // parameter comes off the address first, so a reload starts on the list,
  // unless the tap is still waiting then (see NotificationTaps).
  const address = new URL(location.href);
  const target = openSessionTarget(
    address.search,
    pairedMachineIds((k) => localStorage.getItem(k)),
  );
  if (address.searchParams.has(OPEN_PARAM)) {
    address.searchParams.delete(OPEN_PARAM);
    history.replaceState(history.state, "", address);
  }
  if (target !== undefined) taps.tapped(target);
  takeTappedNotification("load");
  // A link opened while the app is open changes only the fragment: its code
  // comes off the address the same way and waits for the same prompt.
  watchPairLinks(window, location, history, (code) => {
    void pairAndRefresh(code, "link");
  });
  const hadSignIn = hasRememberedSessionToken(localStorage);
  const remembered = restoreSessionToken(localStorage, Date.now());
  if (remembered !== undefined) {
    // Paint the last known list at once; the live snapshot replaces it.
    store.restoreCachedList();
    void connect(remembered);
  } else {
    // No remembered sign-in: a list left by an expired one must not linger.
    sessionListCache.clear();
    void renderLogin(hadSignIn ? SIGNED_OUT_NOTICE.expired : undefined);
  }
}
