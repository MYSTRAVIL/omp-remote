import type { NotificationTarget } from "../../core/sw-push";
import {
  type NoticeAction,
  type NoticeHandle,
  notice,
} from "./notice-slot.svelte";

/** What the list says when a tapped notification's session has ended. */
export const TAP_ENDED_NOTICE = "That session has ended";
/** What the list says when a tapped notification's machine is not paired here. */
export const TAP_UNPAIRED_NOTICE = "That machine isn't paired on this device.";

export interface TapNoticeDeps {
  /** The sessions this device lists under Recently ended (`AppStore.recentlyEnded`). */
  recentlyEnded(): readonly {
    readonly machineId: string;
    readonly session: { readonly id: string };
  }[];
  /** A machine's name as the list shows it. */
  machineLabel(machineId: string): string | undefined;
  /** Open a session, as a tap in the session list does. */
  open(sessionId: string): void;
}

/**
 * What the session list says when a tapped notification cannot open its
 * session (see `NotificationTaps`), in the dock's notice: one at a time, until
 * the user dismisses it or opens a session (`dismiss`).
 */
export class TapNotices {
  readonly #deps: TapNoticeDeps;
  #shown: NoticeHandle | undefined;

  constructor(deps: TapNoticeDeps) {
    this.#deps = deps;
  }

  /** The session ended. Open shows its ended view, offered only while this device still lists it. */
  ended(target: NotificationTarget): void {
    const listed = this.#deps
      .recentlyEnded()
      .some(
        ({ machineId, session }) =>
          machineId === target.machineId && session.id === target.sessionId,
      );
    this.#show(
      TAP_ENDED_NOTICE,
      listed
        ? { label: "Open", onclick: () => this.#deps.open(target.sessionId) }
        : undefined,
    );
  }

  /** The session's machine is offline, so it cannot open now. */
  offline(machineId: string): void {
    this.#show(
      `${this.#deps.machineLabel(machineId) ?? machineId} is offline. Open the session once it reconnects.`,
    );
  }

  /** The session's machine is not paired on this device. */
  notPaired(): void {
    this.#show(TAP_UNPAIRED_NOTICE);
  }

  /** A session opened: what the tap could not do no longer applies. */
  dismiss(): void {
    this.#shown?.dismiss();
    this.#shown = undefined;
  }

  #show(title: string, action?: NoticeAction): void {
    this.#shown = notice(title, { action });
  }
}
