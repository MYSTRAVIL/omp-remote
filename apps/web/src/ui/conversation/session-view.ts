import type { Loadable } from "@mystravil/hardpoint";
import type { InteractionFrame, SessionMeta } from "@omp-remote/protocol";
import type { AppearancePreferences } from "../../core/appearance-preferences";
import type { AskDrafts } from "../../core/ask-drafts";
import type { ChatPreferences } from "../../core/chat-preferences";
import type { ComposerDrafts } from "../../core/composer-drafts";
import type { ComposerPreferences } from "../../core/composer-preferences";
import type { ConnectionStatus } from "../../core/connection-state";
import type { EmbedLoads } from "../../core/embed-loads";
import type { EmbedNotes } from "../../core/embed-notes";
import type { RecentPrompts } from "../../core/recent-prompts";
import type { ResendOutcome } from "../../core/resend";
import type { SessionPref } from "../../core/session-prefs";
import type { SessionCatalog } from "../../core/store";
import type {
  MessageEntry,
  TranscriptEntry,
  TranscriptState,
} from "../../core/transcript";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
import type { ControlHandlers } from "../handlers";
import type { CardStates } from "./card-states.svelte";

/** One session as the store has it now; a new object on each store change. */
export interface SessionViewData {
  session: SessionMeta;
  /** Changed in place by the store: the view reads it anew on each new `data`. */
  transcript: TranscriptState;
  /** The store knows what the transcript holds (`AppStore.transcriptKnown`):
   *  only then does an empty one invite a message. */
  known: boolean;
  /** The store's stable snapshot: an unchanged queue keeps its reference. */
  pending: readonly InteractionFrame[];
  /** The session's model catalog (`AppStore.catalogFor`): pending while it
   *  is on its way, so the model chip waits instead of showing no model. */
  catalog: Loadable<SessionCatalog>;
  /** The session's machine, as the rail names it; undefined while unknown. */
  machineLabel?: string | undefined;
  /** The relay no longer lists the machine: the composer holds its draft. */
  machineOffline: boolean;
  /** Where the composer's text is saved on this device. */
  machineId?: string | undefined;
  /** This device's pin and name for the session; a name replaces its title. */
  pref?: SessionPref | undefined;
  /** The machine still sends history: what lands meanwhile is history, and
   *  an empty transcript not yet known says it is loading, after a pause. */
  machineLoading: boolean;
  /** The prompts this phone holds for a link to the machine, by `clientId`
   *  (`AppStore.heldPrompts`); absent, none. */
  heldPrompts?: ReadonlySet<string> | undefined;
  /** What the machine's agent supports beyond the original protocol
   *  (`ReplayStartFrame.features`); absent, none. */
  features?: ReadonlySet<string> | undefined;
}

/**
 * `SessionView.svelte`: an open session. From the top: its header, the
 * search bar, the feed (the transcript and the questions waiting below it,
 * over the session's orb as a wallpaper), Jump to latest, the jobs strip and
 * the composer. A session lands on its newest message whenever it opens or
 * comes back, or on the top of the question waiting there, and stays pinned
 * while its replay and layout settle, until the reader first moves the feed;
 * after that it follows new content only with auto-scroll on, and otherwise
 * keeps the reader's place.
 */
export interface SessionViewProps {
  /** The session the view shows; fixed for its life. */
  readonly sessionId: string;
  /** The session now; undefined keeps what the view last drew (a hidden view). */
  data: SessionViewData | undefined;
  /** The view is on screen. A hidden view keeps its draft, its answers and its
   *  search state for a switch back, and draws nothing new. */
  shown: boolean;
  handlers: ControlHandlers;
  /** The relay link, as the header's dot shows it; undefined hides it. */
  connection: ConnectionStatus | undefined;
  readonly preferences: ComposerPreferences;
  readonly chat: ChatPreferences;
  readonly drafts: ComposerDrafts;
  /** Answers half-filled into waiting questions, kept on this device. */
  readonly asks: AskDrafts;
  /** Notes on embeds that wait for a message, kept the same way. */
  readonly notes: EmbedNotes;
  readonly recent: RecentPrompts;
}

/** What `bind:this` on `SessionView.svelte` holds. */
export interface SessionViewControls {
  /** Unsent input a reload would lose: the composer's draft or an answer
   *  typed into a pending question. */
  hasDraft(): boolean;
  /** Open the conversation's search bar, or focus it when open (Ctrl/Cmd+F). */
  openSearch(): void;
  /** Focus the composer's message box (Ctrl/Cmd+K). */
  focusComposer(): void;
}

/** What the session allows its transcript. */
export interface TranscriptLocks {
  ended: boolean;
  unreachable: boolean;
  /** The relay no longer lists the session's machine. */
  offline: boolean;
  /** The app can resend a prompt (`ControlHandlers.onResend`). */
  resendable: boolean;
  /** The machine is still sending this session's history: rows that land
   *  meanwhile are history, and an empty transcript not yet known says it is
   *  loading once that lasts (`TranscriptProps.loadingLine`). */
  loading: boolean;
  /** The prompts this phone holds for a link to the machine, by `clientId`:
   *  their bubbles wait for the connection (`promptStatus`). */
  held: ReadonlySet<string>;
}

/** Why nothing can be resent now; undefined while it can. */
export function resendBlocked(locks: TranscriptLocks): string | undefined {
  if (locks.unreachable) return "This session is not reachable.";
  return locks.offline ? "Its machine is offline." : undefined;
}

/** One drawn entry: a copy of the store's (which it changes in place), a new
 *  object whenever the entry changed and the same one while it did not
 *  (`TranscriptRows`). */
export interface TranscriptRow {
  key: string;
  entry: TranscriptEntry;
}

/**
 * `Transcript.svelte`: the drawn window of a session's entries, oldest first,
 * runs of tool calls folded under a group line, "Show earlier" above a
 * window that does not start at the first entry held (else "Load earlier
 * messages" while the host keeps older rows), and the empty state: an ended
 * or unreachable session says so, a known one invites a message, and one not
 * yet known shows nothing, or that it is loading while `loadingLine`.
 */
export interface TranscriptProps {
  rows: readonly TranscriptRow[];
  /** How many held entries wait behind "Show earlier". */
  earlier: number;
  /** The host keeps older rows: `more` to ask for, `loading` while asked. */
  older: "more" | "loading" | undefined;
  locks: TranscriptLocks;
  /** This draw shows a hidden view again: its new rows are history, they do
   *  not fade in (`Arrivals`). Undefined reads `false`. */
  returning?: boolean;
  /** The store knows what the session holds (`SessionViewData.known`): an
   *  empty transcript invites a message. Undefined reads `false`. */
  known?: boolean;
  /** "Loading conversation…" shows: the transcript has stayed empty and not
   *  known while `locks.loading` past Hardpoint's `skeletonDelayMs`, and the
   *  line stays at least `skeletonHoldMs` once shown, over the invitation
   *  too (SessionView.svelte). Undefined reads `false`. */
  loadingLine?: boolean;
  readonly chat: ChatPreferences;
  /** Its date and time format (`handlers.appearance`); undefined reads `system`. */
  readonly appearance: AppearancePreferences | undefined;
  /** Each card's and group's open state, kept across redraws. */
  readonly cards: CardStates;
  onEarlier(): void;
  onOlder(): void;
  /** Sends a not-delivered prompt again; undefined when the app cannot. */
  onResend(clientId: string): Promise<ResendOutcome> | undefined;
  /** The failed turns whose prompt can be sent again, by their error row's
   *  `msgId` (`failedTurnPrompts`): each row offers a Resend. Undefined: none. */
  failedTurns?: ReadonlyMap<string, MessageEntry> | undefined;
  /** Sends the prompt of the failed turn with this error row again. */
  onResendTurn?:
    | ((errorId: string) => Promise<ResendOutcome> | undefined)
    | undefined;
  /** Takes a not-delivered prompt away; undefined when the app cannot. */
  onDiscard?: ((clientId: string) => void) | undefined;
  /** Opens the menu of the user message with this row key at its button;
   *  undefined where a message has no menu. */
  onMessageMenu?: ((row: string, anchor: HTMLElement) => void) | undefined;
  /** The user message the session goes back to now, by row key, and the one
   *  it last failed to go back to: their bubbles say so. */
  rewinding?: string | undefined;
  notRewound?: string | undefined;
  onFetchOutput(callId: string): void;
  /** The local files replies embed; undefined where the host sends none. */
  embeds?: EmbedLoads | undefined;
  /** Takes notes on them; undefined where the host is too old for that. */
  notes?: EmbedNotes | undefined;
  /** The session, for {@link embeds}. */
  sessionId?: string | undefined;
  onOverlay: OverlayOpener;
}

/** What the row says after a resend that sent nothing; nothing for the
 *  outcomes that need no word (`sent` already shows the echo waiting). */
export const RESEND_NOTES: Record<ResendOutcome, string> = {
  sent: "",
  cancelled: "",
  gone: "",
  "photos-lost":
    "The attachments are no longer on this phone, so there is nothing to resend.",
  "upload-failed":
    "An attachment did not upload, so nothing was sent. Try again.",
  "not-taken": "Not sent. Check the connection and try again.",
};

/** No prompt held for the link: the locks' `held` while none is. */
export const NO_HELD_PROMPTS: ReadonlySet<string> = new Set();

/**
 * What a prompt's bubble says while it waits or after it failed: held by
 * this phone for a link to its machine, steering in, queued behind the
 * running turn, or not delivered. Empty once delivered.
 */
export function promptStatus(
  entry: MessageEntry,
  held: ReadonlySet<string>,
): string {
  if (entry.pending === undefined) return entry.failed ? "not delivered" : "";
  if (entry.clientId !== undefined && held.has(entry.clientId))
    return "waiting for connection…";
  return entry.pending === "steer" ? "steering in…" : "queued…";
}
