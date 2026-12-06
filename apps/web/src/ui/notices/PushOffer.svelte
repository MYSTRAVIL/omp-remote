<script lang="ts">
  // The one-time offer to turn notifications on, while `offer.shown`. It is a
  // live region from the start, so the failed form's new text is heard: it
  // swaps the text and leaves one Close.
  import { Button, Notice } from "@mystravil/hardpoint";
  import type { PushOfferState } from "./push-offer.svelte";

  /** `offer`: the offer's state and steps. */
  let { offer }: { offer: PushOfferState } = $props();
</script>

<Notice role="status">
  {#if offer.failed}
    Notifications could not be turned on. Settings > Notifications says why and lets you try again.
  {:else}
    Get a notification when a session needs you? You can change this in Settings.
  {/if}
  {#snippet actions()}
    {#if offer.failed}
      <Button variant="secondary" onclick={() => offer.hide()}>Close</Button>
    {:else}
      <Button variant="secondary" disabled={offer.busy} onclick={() => offer.later()}>Not now</Button>
      <Button variant="primary" disabled={offer.busy} onclick={() => void offer.turnOn()}>Turn on</Button>
    {/if}
  {/snippet}
</Notice>
