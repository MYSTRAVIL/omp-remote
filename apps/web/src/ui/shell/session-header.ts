import type { PendingClock, PendingSchedule } from "@mystravil/hardpoint";
import type { ProjectIcon } from "@omp-remote/protocol";
import type { ConnectionStatus } from "../../core/connection-state";
import type { SessionPref } from "../../core/session-prefs";
import type { PendingRename } from "../../core/transcript";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";

/**
 * `SessionHeader.svelte`: an open session's header. From the left: back to
 * the sessions (below 900px), where the session runs over its title (this
 * device's name for it, else its own), "N to answer" while requests wait,
 * the search toggle, the Session options menu (Pin to top or Unpin, Rename…,
 * Session tree, End session) and, below 900px, the relay link's dot. Rename… opens a
 * dialog with the name field. The owner keeps the search bar and the End
 * session confirm; the header asks for them through its handlers.
 */
export interface SessionHeaderProps {
  /** The title element's id: the session view names itself by it (`aria-labelledby`). */
  titleId: string;
  /** The session's own title (its transcript's, else its meta's); "" when it has none. */
  ownTitle: string;
  /** The line above the title: "machine / project", or the project alone. */
  location: string;
  /** The icon of the project the session is listed under, leading the
   *  location's line; undefined draws none. */
  projectIcon?: ProjectIcon | undefined;
  /** The prompt cache's readout at the end of the location's line
   *  (`cacheLabel`), `soon` in the warning colour; undefined draws none. */
  cache?: { readonly text: string; readonly soon: boolean } | undefined;
  /** This device's pin and name for the session; a name replaces `ownTitle`. */
  pref: SessionPref | undefined;
  /** Requests waiting for an answer: "N to answer" shows while above 0. */
  pending: number;
  /** The relay link, as the dot shows it; undefined hides the dot (local dev). */
  connection: ConnectionStatus | undefined;
  /** Times the dot's doubt (`ControlHandlers.schedule`); the window's timer when undefined. */
  schedule?: PendingSchedule | undefined;
  /** The clock `schedule` runs on (`ControlHandlers.now`). */
  now?: PendingClock | undefined;
  /** The search bar's id: the toggle's `aria-controls`. */
  searchId: string;
  /** Whether the search bar is open: the toggle's `aria-expanded`. */
  searchOpen: boolean;
  /** Rename… names the session on its host (its bridge takes
   *  `renameSession`): the name cannot be blank. False: on this device only. */
  hostRename?: boolean;
  /** A host rename waiting on the session: the location line says so until
   *  the title changes, the host refuses, or it passes its time. */
  renaming?: PendingRename | undefined;
  /** Back to the session list. */
  onBack(): void;
  /** The search toggle: open the search bar, or close it. */
  onSearch(): void;
  /** "N to answer": move to the first waiting request. */
  onAttention(): void;
  /** The dot, tapped while the link is down: redial now. */
  onRetryConnection(): void;
  /** Pin to top (true) or Unpin (false); undefined offers neither. */
  onPin?: ((pinned: boolean) => void) | undefined;
  /**
   * Rename…'s Save, with the name trimmed; "" brings the session's own
   * title back. Undefined offers no Rename….
   */
  onRename?: ((name: string) => void) | undefined;
  /** Session tree, once the menu has closed and focus is back on its button.
   *  Undefined offers none. */
  onTree?: (() => void) | undefined;
  /**
   * End session, once the menu has closed and focus is back on its button:
   * the owner asks to confirm. Undefined offers no End session (an ended or
   * unreachable session).
   */
  onEnd?: (() => void) | undefined;
  /** Gives the open menu and the open rename dialog their history entries, so back closes them (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
}

/** What `mount(SessionHeader, …)` returns, and `bind:this` holds. */
export interface SessionHeaderControls {
  /** Focus the title, e.g. once an ended session's last request went away. */
  focusTitle(): void;
  /** Focus the search toggle, e.g. as the search bar closes. */
  focusSearch(): void;
  /** Close the menu and the rename dialog, without a call and without moving focus. */
  close(): void;
  /** Open Rename… as the menu does (the command list's `/rename`). */
  openRename(): void;
}
