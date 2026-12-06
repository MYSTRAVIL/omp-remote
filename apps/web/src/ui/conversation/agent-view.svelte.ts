import {
  DialogState,
  type OverlayOpener,
} from "../dialogs/dialog-state.svelte";

/**
 * Which subagent's transcript covers the session pane, if any, kept in step
 * with its history entry as a dialog is (`DialogState`): `show` gives the
 * view an entry, so back returns to the session; Back, Escape or `close()`
 * pop it.
 */
export class AgentViewState {
  #id = $state<string>();
  readonly #view: DialogState;

  /** `onClosed` runs once per close, however the view closed. */
  constructor(onOverlay: OverlayOpener, onClosed?: () => void) {
    this.#view = new DialogState(onOverlay, () => {
      this.#id = undefined;
      onClosed?.();
    });
  }

  /** The subagent shown; undefined while the session shows. */
  get id(): string | undefined {
    return this.#id;
  }

  get open(): boolean {
    return this.#view.open;
  }

  /** Show `agentId`'s transcript; another one already shown gives way to it. */
  show(agentId: string): void {
    this.#id = agentId;
    this.#view.show();
  }

  close(): void {
    this.#view.close();
  }
}
