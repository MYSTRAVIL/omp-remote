/// <reference lib="dom" />
import { toast } from "@mystravil/hardpoint";
import { type NoticeHandle, notice } from "./notices/notice-slot.svelte";

/**
 * The Clipboard API is here. A plain-HTTP origin has none, and then the app
 * offers no copy control at all.
 */
export function canCopy(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  );
}

/** "Could not copy", until it is dismissed or a later copy works. */
let failed: NoticeHandle | undefined;

/**
 * Write `text` to the clipboard. A toast says "Copied" only once it is; a
 * write the browser refused leaves a notice instead.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    failed = notice("Could not copy", { tone: "warn" });
    return;
  }
  failed?.dismiss();
  failed = undefined;
  toast("Copied");
}
