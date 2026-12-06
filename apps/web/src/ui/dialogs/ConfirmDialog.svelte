<script lang="ts">
  // A question with Cancel beside its action. The detail is the dialog's
  // description; Cancel takes focus, so a stray Enter confirms nothing.
  import { Button, Dialog } from "@mystravil/hardpoint";
  import type { DialogState } from "./dialog-state.svelte";

  interface Props {
    dialog: DialogState;
    title: string;
    action: string;
    detail: string;
    onconfirm: () => void;
  }

  let { dialog, title, action, detail, onconfirm }: Props = $props();
  let cancel = $state<HTMLElement | null>(null);
</script>

<Dialog
  bind:open={dialog.open}
  {title}
  description={detail}
  onOpenAutoFocus={(event: Event) => {
    event.preventDefault();
    cancel?.focus();
  }}
>
  {#snippet actions({ close })}
    <Button variant="secondary" bind:ref={cancel} onclick={close}>Cancel</Button>
    <Button variant="primary" onclick={onconfirm}>{action}</Button>
  {/snippet}
</Dialog>
