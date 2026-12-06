import type { ChatPreferences } from "../../core/chat-preferences";
import type { ComposerPreferences } from "../../core/composer-preferences";
import type { LaunchPreferences } from "../../core/launch-preferences";
import type { MachineNode } from "../../core/session-tree";
import type { ControlHandlers } from "../handlers";
import type { Subscribable } from "../tracker.svelte";
import type { DialogState } from "./dialog-state.svelte";
import type { SettingsPages } from "./settings-pages.svelte";
import type { AccountState } from "./settings/account-state.svelte";
import type { SpawnState } from "./spawn-state.svelte";

/**
 * What the workspace dialogs read. `WorkspaceDialogs.update` sets `tree` and
 * `handlers` on every draw (it is an `islandProps` object). The tree is a new
 * array each draw, so a component that reads it redraws with the workspace.
 * `handlers` is the same object for the page's life, and its functions read
 * the store, which Svelte does not track: a `$derived` that calls one reruns
 * only when something else it reads changes. Read `tree`, or call
 * `tracker(changes)` first as UsageDialog does, to rerun on the store's next
 * change.
 */
export interface WorkspaceContext {
  tree: MachineNode[];
  handlers: ControlHandlers;
  /** When the store changed, as the workspace hears it (`WorkspaceProps.changes`). */
  readonly changes: Subscribable;
  readonly composer: ComposerPreferences;
  readonly chat: ChatPreferences;
  readonly launch: LaunchPreferences;
  /** Settings > Account's state, kept while Settings is closed. */
  readonly account: AccountState;
}

/** Settings' pages, one per category, in the order its category list shows them. */
export type SettingsPage =
  | "account"
  | "machines"
  | "projects"
  | "launch"
  | "chat"
  | "notifications"
  | "appearance"
  | "about";

/** What `WorkspaceDialogs` hands its `DialogHost`, as one `islandProps` object. */
export interface DialogHostProps {
  ctx: WorkspaceContext;
  settings: DialogState;
  about: DialogState;
  usage: DialogState;
  /** New session's form and its dialog. */
  spawn: SpawnState;
  /** Which Settings page is open, and its history entry. */
  settingsPages: SettingsPages;
  /** Settings opens to pair a machine: the pairing code field takes focus. */
  focusPair: boolean;
}
