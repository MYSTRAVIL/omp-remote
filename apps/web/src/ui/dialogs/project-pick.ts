import type { ProjectIcon } from "@omp-remote/protocol";
import type { KnownProject } from "../../core/launch-preferences";
import type { OverlayOpener } from "./dialog-state.svelte";

/**
 * `ProjectPicker.svelte`: New session's project choice. A button names the
 * chosen project and opens a popup (a Hardpoint `Dialog`: a bottom sheet on
 * phones) listing every remembered project, each repo's worktrees folded
 * under it, with Custom directory last. A long list gets a search box;
 * Manage adds Hide and Remove to each row. The host owns the list and the
 * choice, and moves focus on after a pick. Unmounting the picker closes an
 * open popup and retires its history entry.
 */
export interface ProjectPickerProps {
  /** The remembered projects to list. */
  projects: readonly KnownProject[];
  /** The chosen project's path; "" while Custom directory is chosen. */
  chosen: string;
  /** The custom directory typed so far, which the button shows while Custom directory is chosen. */
  typed: string;
  /** Turns off the button and every control in the popup, e.g. while a session starts. */
  disabled?: boolean;
  /** A row was picked, after the popup closed: a remembered project's path, or "" for Custom directory. */
  onPick(cwd: string): void;
  /** Manage's Hide on a row. */
  onHide(project: KnownProject): void;
  /** Manage's Remove on a row. */
  onRemove(project: KnownProject): void;
  /** Gives the open popup its history entry, so back closes it (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
  /** The icon of the project the machine lists under `name`, drawn beside a
   *  checkout's name and a repo's; undefined (or none) draws nothing. */
  projectIcon?: ((name: string) => ProjectIcon | undefined) | undefined;
}

/** A listed directory's buttons: its pick, and Hide and Remove while managing. */
export type ProjectRowAction = "pick" | "hide" | "remove";

/** What `mount(ProjectPicker, …)` returns, and `bind:this` holds. */
export interface ProjectPickerControls {
  /** Whether the popup is open. */
  isOpen(): boolean;
  /**
   * Open the popup, with the chosen project's repo unfolded, Manage off and
   * the search box empty, or close it. Closing returns focus to the button
   * unless the host has moved it on.
   */
  setOpen(open: boolean): void;
  /** Focus the button that opens the popup. */
  focus(options?: FocusOptions): void;
  /**
   * Focus a row's Hide or Remove, or its pick, after the host changed the
   * props; false when that row is not drawn.
   */
  focusRow(cwd: string, action: ProjectRowAction): boolean;
}

/** A list this long gets a search box. */
export const FILTER_AT = 8;
