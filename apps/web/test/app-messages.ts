import { Toaster } from "@mystravil/hardpoint";
import { flushSync, mount, unmount } from "svelte";
import NoticeDock from "../src/ui/notices/NoticeDock.svelte";
import { noticeSlot } from "../src/ui/notices/notice-slot.svelte";
import type { PushOfferState } from "../src/ui/notices/push-offer.svelte";

/** Close the toast on screen, as its close button does. */
function dismissToast(): void {
  document
    .querySelector<HTMLButtonElement>(
      'section[aria-label="Notifications"] button[aria-label="Dismiss"]',
    )
    ?.click();
  flushSync();
}

/**
 * Mount on the body what main.ts mounts for the app's messages: the toast and
 * the notice dock. The toast and the dock's notice live in module scope and
 * outlast a test file, so whatever an earlier test left showing goes first.
 * `end()` clears both and unmounts them.
 */
export function mountMessages(dock: { pushOffer?: PushOfferState } = {}): {
  end(): void;
} {
  noticeSlot.dismiss();
  const instances = [
    mount(Toaster, { target: document.body }),
    mount(NoticeDock, { target: document.body, props: dock }),
  ];
  flushSync();
  dismissToast();
  return {
    end() {
      dismissToast();
      noticeSlot.dismiss();
      for (const instance of instances) void unmount(instance);
      flushSync();
    },
  };
}

/** What the page's live regions say: the toast's line and any notice. */
export function statusText(): string {
  flushSync();
  return [...document.querySelectorAll('[role="status"]')]
    .map((node) => node.textContent ?? "")
    .join("")
    .trim();
}
