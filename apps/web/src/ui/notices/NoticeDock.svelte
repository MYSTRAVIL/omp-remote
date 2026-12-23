<script lang="ts">
  // The notices that float over every screen (the login, the session list
  // and a session alike), mounted once on the body: the transient notice
  // (`notice()`: a tapped notification that cannot open, a copy or a save
  // that failed) and the one-time push offer. Each is a Hardpoint Notice in
  // our own fixed column, which Hardpoint leaves to the app: above the
  // bottom safe area and the on-screen keyboard, clear of the toast's row,
  // and with a session open just above its composer.
  import { Button, Notice } from "@mystravil/hardpoint";
  import PushOffer from "./PushOffer.svelte";
  import { noticeSlot } from "./notice-slot.svelte";
  import type { PushOfferState } from "./push-offer.svelte";

  /** `pushOffer`: shows the push offer while it is shown. */
  let { pushOffer }: { pushOffer?: PushOfferState } = $props();

  const shown = $derived(noticeSlot.current);

  /** The notice's action: it goes, then the action runs. */
  function run(): void {
    const action = shown?.action;
    noticeSlot.dismiss();
    action?.onclick();
  }
</script>

{#snippet noticeAction()}
  <Button variant="secondary" onclick={run}>{shown?.action?.label}</Button>
{/snippet}

<div class="notice-dock">
  {#if shown}
    <Notice
      role="status"
      tone={shown.tone}
      title={shown.title}
      actions={shown.action ? noticeAction : undefined}
      onclose={() => noticeSlot.dismiss()}
    />
  {/if}
  {#if pushOffer?.shown}
    <PushOffer offer={pushOffer} />
  {/if}
</div>

<style>
  /* The bottom of what the user sees: the bottom safe area and what the
     toast keeps clear above it (`--toast-bottom`, the rail's footer), or the
     top of the on-screen keyboard. `--app-top` and `--app-height` follow the
     visual viewport (ui/App.svelte), which the keyboard shortens on iOS; on
     Android the page resizes with it (`interactive-widget`). Above that, a
     toast's row stays free: a control high and its border. */
  .notice-dock {
    --dock-floor: max(
      env(safe-area-inset-bottom, 0px) + var(--toast-bottom, 0px),
      calc(100% - var(--app-top, 0px) - var(--app-height, 100%))
    );
    --dock-bottom: calc(
      var(--dock-floor) + var(--gutter) + var(--control-height) + 2px + var(--space-2)
    );

    position: fixed;
    right: calc(var(--gutter) + env(safe-area-inset-right, 0px));
    bottom: var(--dock-bottom);
    left: calc(var(--gutter) + env(safe-area-inset-left, 0px));
    z-index: calc(var(--layer-dialog) - 1);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-width: 30rem;
    margin: 0 auto;
    pointer-events: none;
  }
  .notice-dock > :global(*) {
    pointer-events: auto;
  }

  /* With a session open, just above its composer (`.session-bottom`), so
     Send stays reachable while a draft waits for Reload. */
  @supports (anchor-name: --a) {
    .notice-dock {
      bottom: calc(
        anchor(--session-bottom top, calc(var(--dock-bottom) - var(--space-3))) + var(--space-3)
      );
    }
  }

  /* Without anchor positioning the dock cannot know where the composer is:
     with a session open it sits at the top, where it covers no control the
     user needs while a draft is open. */
  @supports not (anchor-name: --a) {
    :global(html:has(.session-bottom)) .notice-dock {
      top: calc(env(safe-area-inset-top, 0px) + var(--space-3));
      bottom: auto;
    }
  }
</style>
