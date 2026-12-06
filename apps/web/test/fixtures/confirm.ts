import { mount, unmount } from "svelte";
import ConfirmDialog from "../../src/ui/dialogs/ConfirmDialog.svelte";
import { ConfirmQuestion } from "../../src/ui/dialogs/confirm-question.svelte";
import type { OverlayOpener } from "../../src/ui/dialogs/dialog-state.svelte";

// Test driver: a `ConfirmDialog` with its `ConfirmQuestion`, mounted on its
// own the way `SessionView.svelte` renders its End session question.

export interface Confirm {
  ask(detail: string): Promise<boolean>;
  close(): void;
  /** Closes the dialog, settles the question as no and unmounts it. */
  destroy(): void;
}

export function confirmDialog(options: {
  title: string;
  action: string;
  onOverlay: OverlayOpener;
}): Confirm {
  const question = new ConfirmQuestion(options.onOverlay);
  // The dialog portals to the body; the target only anchors the component.
  const instance = mount(ConfirmDialog, {
    target: document.createElement("div"),
    props: {
      dialog: question.dialog,
      title: options.title,
      action: options.action,
      get detail() {
        return question.detail;
      },
      onconfirm: question.confirm,
    },
  });
  return {
    ask: (detail) => question.ask(detail),
    close: () => question.dialog.close(),
    destroy() {
      question.close();
      void unmount(instance);
    },
  };
}
