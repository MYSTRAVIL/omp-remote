import type { Loadable } from "@mystravil/hardpoint";
import type {
  HistoryEntry,
  InteractionResponse,
  ProjectIcon,
} from "@omp-remote/protocol";
import type { AppearancePreferences } from "../core/appearance-preferences";
import type {
  FreshCheck,
  Passkey,
  RelayMachine,
  SessionMethod,
  SignInMethods,
} from "../core/auth";
import type { RelayState } from "../core/client";
import type { ConnectionStatus } from "../core/connection-state";
import type { EmbedLoads } from "../core/embed-loads";
import type { OverlayEntry } from "../core/history-nav";
import type { UsageOverview } from "../core/machine-usage";
import type { PushEnrolment } from "../core/push-subscribe";
import type { ResendOutcome } from "../core/resend";
import type { RewindHandlers } from "../core/rewind";
import type { SignInPreferences } from "../core/sign-in-preferences";
import type { SpawnOptions } from "../core/spawn-frame";
import type { ModeRequest, PromptCommand, SentImage } from "../core/transcript";
import type { UpdateRecord } from "../core/update-policy";

// What the app's views ask of main.ts: navigation, control frames and the
// device's settings. main.ts builds one set (the dev previews and tests their
// own) and hands it to the workspace.

export interface TreeHandlers {
  onSelect(sessionId: string): void;
  onBack(): void;
  /** An overlay opened: back now runs `close`; see `SessionHistory.overlay`. */
  onOverlay(close: () => void): OverlayEntry;
}

/**
 * This device's account on the relay, bound to its sign-in, for Settings >
 * Account. Each change asks for a fresh check first: a passkey prompt after a
 * passkey sign-in, the password after a password sign-in. Each rejects with an
 * `AccountError` when the relay refuses or the passkey check never finishes,
 * else as the network failed.
 */
export interface AccountControls {
  /** How this device signed in, which picks the fresh check a change asks for. */
  readonly method: SessionMethod;
  /** This browser can use passkeys here: an HTTPS page with WebAuthn. */
  readonly passkeyAvailable: boolean;
  /** Which sign-ins the relay offers now. */
  methods(): Promise<SignInMethods>;
  /** Every passkey that can sign in, oldest first. */
  passkeys(): Promise<readonly Passkey[]>;
  /** Revoke one; `signedOut` when it was the passkey this device signed in with. */
  revokePasskey(
    credentialId: string,
    check: FreshCheck,
  ): Promise<{ signedOut: boolean }>;
  /** Add a passkey made on this device; `verified` once the relay stored it. */
  addPasskey(check: FreshCheck): Promise<{ verified: boolean }>;
  /** Every machine the relay lets connect. */
  machines(): Promise<readonly RelayMachine[]>;
  /** Stop a machine connecting; `omp-remote pair` on it brings it back. */
  revokeMachine(machineId: string, check: FreshCheck): Promise<void>;
  /** Turn password sign-in on or off; resolves to the relay's setting now. */
  setPasswordSignIn(enabled: boolean, check: FreshCheck): Promise<boolean>;
  /** End every sign-in on every device, this one included. */
  signOutEverywhere(check: FreshCheck): Promise<void>;
}

/** Main captures control targets synchronously and routes mutations through the client's liveness gate. */
export interface ControlHandlers extends TreeHandlers {
  /** Move a session to another point of its tree and read that tree, for a
   *  session whose controls and whose machine's features list `rewind`.
   *  Undefined where no host can answer (the dev previews). */
  rewind?: RewindHandlers;
  /** Send a prompt; `images` are the attached photos' and videos' own copies,
   *  for its echo to show them at once. `command` runs a session command
   *  (`PromptFrame.command`) named by the text's first token. */
  onPrompt(
    text: string,
    mode: "steer" | "followUp" | "aside",
    attachments?: string[],
    images?: readonly SentImage[],
    command?: PromptCommand,
  ): Promise<boolean>;
  onInterrupt(): Promise<boolean>;
  onServiceTier(sessionId: string, enabled: boolean): Promise<boolean>;
  onSetModel(sessionId: string, model: string): Promise<boolean>;
  onSetThinkingLevel(sessionId: string, level: string): Promise<boolean>;
  onCompact(sessionId: string, instructions?: string): Promise<boolean>;
  /** End the session (`closeSession`): the host stops omp, a running turn
   *  included. A host that cannot answers with a `controlError`. */
  onCloseSession(sessionId: string): Promise<boolean>;
  /**
   * Stop one running async job (`cancelJob`), for a session whose controls
   * list `cancelJob`. The host answers a job that already ended with a
   * `controlError`, which shows as a row in the conversation. False when the
   * link could not take it. Undefined where no host can answer.
   */
  onCancelJob?(sessionId: string, jobId: string): Promise<boolean>;
  /**
   * Switch a built-in omp mode (`setMode`), for a session whose controls
   * list `setMode`. The session's controls show the switch waiting until its
   * next `modes` frame or a refusal (`AppStore.beginModeChange`). False when
   * the link could not take it or dropped it. Undefined where no host can
   * answer (the dev previews).
   */
  onSetMode?(sessionId: string, request: ModeRequest): Promise<boolean>;
  /**
   * Name the session on its host (`renameSession`), for a session whose
   * controls list `renameSession`: this device's own name for it goes, so
   * the host's title shows, and the header shows the rename waiting until
   * the title changes or the host refuses. False as `onSetMode`.
   */
  onHostRename?(sessionId: string, name: string): Promise<boolean>;
  /**
   * Ask the host for a subagent's newest rows (`agentTranscriptFetch`): a
   * read like `transcriptFetch`, sent only when the store claims it (one
   * fetch per subagent at a time). `lastActivity` is the subagent's now.
   * Without a link the view shows the error. Undefined where no host can
   * answer.
   */
  onAgentTranscriptFetch?(
    sessionId: string,
    agentId: string,
    lastActivity: number,
  ): void;
  /**
   * Send subagent `agentId` of `sessionId` a message (`agentChat`): omp
   * steers it into the subagent's turn, reviving a parked one first. True
   * once the client took the frame (sent, or held for the link) and its echo
   * shows in the session's `agentChats`; false when it was not taken, so the
   * draft stays. Offer it only where the machine lists the `agentChat`
   * feature. Undefined where no host can answer.
   */
  onAgentChat?(
    sessionId: string,
    agentId: string,
    text: string,
  ): Promise<boolean>;
  /** Upload an attachment (a photo, a video, or with the session's `files`
   *  control any file) for a session; resolves the host
   *  resource id to reference in a prompt, rejects on a transfer error.
   *  Aborting `signal` cancels it (rejects with `cancelled`). */
  onUpload(
    sessionId: string,
    file: File,
    onProgress: (fraction: number) => void,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Ask the host for a deferred image's bytes (`mediaFetch`): a read like
   * `sync`, so no passkey check. Each announcement is asked for once; repeat
   * calls send nothing. Undefined where no host can answer (the dev previews).
   */
  onMediaFetch?(sessionId: string, mediaId: string): void;
  /**
   * Ask the host for a call's whole output (`toolOutputFetch`): a read like
   * `mediaFetch`. Sends only when the store claims it (one fetch per card at
   * a time; see `claimToolOutputFetch`). Undefined where no host can answer.
   */
  onToolOutputFetch?(sessionId: string, callId: string): void;
  /** The local files replies embed, fetched when the reader opens one.
   *  Undefined where no host can answer. */
  embeds?: EmbedLoads;
  /**
   * Ask the host for the rows older than this phone holds (`transcriptFetch`):
   * a read like `toolOutputFetch`. Sends only when the store claims it (one
   * fetch per session at a time; see `claimTranscriptFetch`). Undefined where
   * no host can answer.
   */
  onTranscriptFetch?(sessionId: string): void;
  /**
   * Send a not-delivered prompt again under its original `clientId`, so its
   * echo waits again in place of a second bubble (`resendPrompt`).
   * `confirmWithoutPhotos` asks whether to send the text alone when the
   * photos' copies are gone. Undefined where nothing can resend (previews).
   */
  onResend?(
    sessionId: string,
    clientId: string,
    confirmWithoutPhotos: () => Promise<boolean>,
  ): Promise<ResendOutcome>;
  /**
   * Send the prompt of a failed turn again, named by the turn's error row, as
   * a new prompt with its own `clientId` and echo (`resendFailedTurn`).
   * `confirmWithoutPhotos` and undefined as for `onResend`.
   */
  onResendTurn?(
    sessionId: string,
    errorId: string,
    confirmWithoutPhotos: () => Promise<boolean>,
  ): Promise<ResendOutcome>;
  /** Take a not-delivered prompt away for good, from the conversation and
   *  from this device. Undefined where nothing keeps one (previews). */
  onDiscard?(sessionId: string, clientId: string): void;
  onSpawn(machineId: string, opts: SpawnOptions): Promise<boolean>;
  /**
   * Reopen a session that ended this load, on the machine it ran on, as a
   * resume spawn with the saved launch defaults. False when it cannot be sent.
   * Undefined where no host can answer (the dev previews).
   */
  onContinue?(sessionId: string): Promise<boolean>;
  /**
   * New session's Past sessions: a machine's stored (not running) sessions of
   * one project, or of every project when `cwd` is undefined. `request` asks
   * the machine (`historyRequest`, a read like `sync`, so no passkey check),
   * false when it cannot be reached; `entries` is its answer, undefined until
   * one lands. `allProjects` says whether the machine's agent answers a
   * request without a `cwd`; an older one drops it, so never ask it. Undefined
   * where no host can answer (the dev previews).
   */
  history?: {
    request(machineId: string, cwd: string | undefined): boolean;
    entries(
      machineId: string,
      cwd: string | undefined,
    ): readonly HistoryEntry[] | undefined;
    allProjects(machineId: string): boolean;
  };
  onInteractionReply(
    sessionId: string,
    id: string,
    response: InteractionResponse,
  ): Promise<boolean>;
  /** Dismiss the pending-spawn screen (cancel while waiting, or after failure). */
  onCancelSpawn(): void;
  /**
   * Run `fn` once after `ms`; the result cancels it. Past sessions waits
   * this way for a machine's answer, and every pending indicator times its
   * delay and hold this way (Hardpoint `delayed()`'s `schedule`). Defaults to
   * the window's timer; a test supplies its own so nothing waits on the
   * clock.
   */
  schedule?(fn: () => void, ms: number): () => void;
  /**
   * The clock `schedule` runs on, in milliseconds: a pending indicator's
   * hold counts on it (Hardpoint `delayed()`'s `now`). Defaults to
   * `performance.now()`; a test that supplies `schedule` supplies this too.
   */
  now?(): number;
  /**
   * Open a fork anyway: send the pending resume again with `fork`, after the
   * host refused it because another omp on the desk holds the session
   * (`resume-held`). False when it cannot be sent. Undefined where no host
   * can answer (the dev previews).
   */
  onForkSpawn?(): Promise<boolean>;
  /** Pair with a typed code; true once a machine was paired. */
  onPair?(code: string): Promise<boolean>;
  /**
   * Clear a remembered device and return to the login screen, which shows
   * `notice` when given.
   */
  onSignOut?(notice?: string): void;
  /**
   * Name a machine on this device only (a blank name restores its default);
   * the tree shows it everywhere. False when browser storage is unavailable,
   * so the name lasts only until the page reloads.
   */
  onRenameMachine(machineId: string, label: string): boolean;
  /**
   * Pin or unpin a session on this device only: pinned sessions head their
   * machine in the rail. Undefined where nothing keeps them (the dev previews).
   */
  onPinSession?(sessionId: string, pinned: boolean): void;
  /**
   * Name a session on this device only; a blank name restores its own title.
   * The rail and the session header show it. Undefined as `onPinSession`.
   */
  onRenameSession?(sessionId: string, name: string): void;
  /**
   * Remove a machine's pairing from this browser and reconnect without it. The
   * host keeps running and can be paired again; nothing is revoked host-side.
   * Rejects only when the pairing could not be removed; resolves false when it
   * was removed but reconnecting to the remaining machines failed.
   */
  onForgetMachine?(machineId: string): Promise<boolean>;
  /**
   * Every machine paired in this browser, online or not, by machineId, with
   * its display name. Settings lists offline ones so they can still be renamed
   * or forgotten. Undefined when there is no pairing store (local dev).
   */
  pairedMachines?(): ReadonlyMap<string, string>;
  /**
   * This browser's device ID, the tag `omp-remote devices` lists on a computer.
   * Undefined when there is no pairing store (local dev).
   */
  deviceId?(): Promise<string>;
  /**
   * When this browser last saw a machine online (epoch ms), or undefined when
   * it never has. Settings shows it for machines that are not online now.
   */
  machineLastSeen?(machineId: string): number | undefined;
  /**
   * The icon of the project a machine lists under `name` (the session list's
   * heading for it), or undefined when it has none or never said.
   */
  projectIcon?(machineId: string, name: string): ProjectIcon | undefined;
  /**
   * The build a machine's host-agent last reported (its short commit and
   * package version), or undefined when it has not said one: an older agent,
   * or one not heard from this load. Settings > About shows it and flags a
   * commit that is not this app's.
   */
  machineBuild?(
    machineId: string,
  ): { readonly build?: string; readonly version?: string } | undefined;
  /** Plan usage across the paired machines, one entry per provider account,
   *  for the Usage view. Pending until a machine has reported or none can
   *  (`AppStore.usage`). It reads the store, so a caller that redraws tracks
   *  the store's changes. */
  usage?(): Loadable<UsageOverview>;
  /**
   * How long the user must be away from each machine (no keyboard or mouse
   * input) before it pushes a notification, in seconds; `0` pushes always.
   * Setting one saves it on this device and tells the machine at once when it
   * is connected; false when browser storage is unavailable, so the choice
   * lasts only until the page reloads. Undefined in local dev, which gets no
   * pushes.
   */
  notifyAway?: {
    awaySec(machineId: string): number;
    setAwaySec(machineId: string, awaySec: number): boolean;
  };
  /**
   * This device's Web Push registration and push choices, for Settings >
   * Notifications. Undefined in local dev, which has no service worker.
   */
  push?: PushEnrolment;
  /**
   * This bundle's build id (its short commit, stamped at build time), the
   * host-agent build it goes with (`agent`: the last commit that touched the
   * agent's code, which About compares with each machine's), and the builds
   * this browser updated to, newest first, for Settings > About.
   */
  build?: {
    readonly id: string;
    readonly agent?: string;
    updates(): readonly UpdateRecord[];
  };
  /**
   * The link to the relay right now, for Settings > About. Undefined in local
   * dev, which talks to the host-agent directly.
   */
  relayState?(): RelayState;
  /**
   * The relay link for the always-on connection dot (see `connectionStatus`).
   * Undefined in local dev, which has no relay.
   */
  connectionStatus?(): ConnectionStatus;
  /** Redial the relay at once: the connection dot, tapped while it is down. */
  onRetryConnection?(): void;
  /** Applied to the document since boot; Settings > Appearance edits it. */
  appearance?: AppearancePreferences;
  /**
   * Passkeys and sign-in on the relay, for Settings > Account. Undefined in
   * local dev, which has no sign-in.
   */
  account?: AccountControls;
  /** "Keep me signed in" on this device, for Settings > Account; as `account`. */
  signIn?: SignInPreferences;
}
