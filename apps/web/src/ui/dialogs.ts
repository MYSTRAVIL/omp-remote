import type { SessionMeta } from "@omp-remote/protocol";
import type { ChatPreferences } from "../core/chat-preferences";
import type { ComposerPreferences } from "../core/composer-preferences";
import { LaunchPreferences } from "../core/launch-preferences";
import type { MachineNode } from "../core/session-tree";
import type { SpawnOptions } from "../core/spawn-frame";
import { DialogState } from "./dialogs/dialog-state.svelte";
import { SettingsPages } from "./dialogs/settings-pages.svelte";
import { AccountState } from "./dialogs/settings/account-state.svelte";
import { SpawnState } from "./dialogs/spawn-state.svelte";
import type { DialogHostProps } from "./dialogs/workspace-context";
import type { ControlHandlers } from "./handlers";
import { islandProps } from "./island-props.svelte";
import type { Subscribable } from "./tracker.svelte";

/**
 * The workspace's dialogs: `WorkspaceShell` renders `DialogHost` with
 * `host`, and opens and closes them through these methods.
 */
export class WorkspaceDialogs {
  /** Which Settings page is open; Settings closing drops it and its entry. */
  readonly #settingsPages = new SettingsPages(
    (close) => this.#handlers.onOverlay(close),
    () => this.#about.open,
  );
  readonly #settings = new DialogState(
    (close) => this.#handlers.onOverlay(close),
    () => this.#settingsPages.reset(),
  );
  /** Stacks over Settings with its own history entry: back returns to Settings. */
  readonly #about = new DialogState(
    (close) => this.#handlers.onOverlay(close),
    () => this.#settingsPages.sync(),
  );
  readonly #usage = new DialogState((close) => this.#handlers.onOverlay(close));
  readonly #launchPreferences = new LaunchPreferences();
  readonly #spawn: SpawnState;
  /** `DialogHost`'s props, an `islandProps` object `update` keeps current. */
  readonly host: DialogHostProps;
  #handlers: ControlHandlers;

  constructor(
    handlers: ControlHandlers,
    changes: Subscribable,
    preferences: ComposerPreferences,
    chat: ChatPreferences,
  ) {
    this.#handlers = handlers;
    this.#spawn = new SpawnState(this.#launchPreferences, handlers);
    this.host = islandProps({
      ctx: {
        tree: [],
        handlers,
        changes,
        composer: preferences,
        chat,
        launch: this.#launchPreferences,
        // Outlives the Account section, so a request outlives a closed Settings.
        account: new AccountState(() => this.host.ctx.handlers),
      },
      settings: this.#settings,
      about: this.#about,
      usage: this.#usage,
      spawn: this.#spawn,
      settingsPages: this.#settingsPages,
      focusPair: false,
    });
  }

  update(tree: MachineNode[], handlers: ControlHandlers): void {
    this.#handlers = handlers;
    this.host.ctx.tree = tree;
    this.host.ctx.handlers = handlers;
    this.#launchPreferences.observeProjects(tree);
    this.#spawn.update(tree, handlers);
  }

  openUsage(): void {
    this.#usage.show();
  }

  /** Open Settings at its list; `"pair"` opens Machines with the pairing code field focused. */
  openSettings(focus?: "pair"): void {
    this.host.focusPair = focus === "pair";
    this.#settings.show();
    this.#settingsPages.reset(focus === "pair" ? "machines" : "");
  }

  /** Close Settings and the About page stacked on it, top first. */
  closeSettings(): void {
    this.#about.close();
    this.#settings.close();
  }

  /** The workspace goes: close every dialog. */
  dispose(): void {
    this.closeSettings();
    this.#spawn.dialog.close();
    this.#usage.close();
  }

  /** Open New session, on `machineId` or the one `SpawnState.open` picks;
   *  from a session, in its directory with its model. */
  openSpawn(machineId?: string, session?: SessionMeta): void {
    this.#spawn.open(machineId, session);
  }

  /** Open New session from a project heading's +; see
   *  {@link SpawnState.openProject}. */
  openSpawnInProject(machineId: string, root: string | undefined): void {
    this.#spawn.openProject(machineId, root);
  }

  /** Open New session again with the choices of a spawn that failed. */
  retrySpawn(machineId: string, opts: SpawnOptions): void {
    this.#spawn.retry(machineId, opts);
  }
}
