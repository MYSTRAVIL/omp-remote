<script lang="ts">
  // Copy for a whole message, inline after its timestamp in the role row: only
  // where the Clipboard API exists, and hidden while there is nothing to copy
  // (empty). While a reply still streams (`reserved`) the button keeps its
  // place, unseen and out of the tab order, so the row does not shift when it
  // finishes. An icon button: 44px hit area on touch (its negative margins
  // reach over the row's spacing but stop short of the message text), 36px
  // with a mouse.
  //
  // Hardpoint's tertiary icon Button (a plain <button> since 0.3.0), its icon
  // a CSS mask rather than an inline SVG: every prompt and reply of a long
  // transcript draws one, so it stays cheap.
  import { Button } from "@mystravil/hardpoint";
  import { canCopy, copyText } from "../copy";

  let { text, hidden, reserved = false }: { text: string; hidden: boolean; reserved?: boolean } = $props();

  const copyable = canCopy();
</script>

{#if copyable}
  <span class="message-actions" class:reserved
    ><Button
      variant="tertiary"
      icon
      class="message-copy"
      aria-label="Copy message"
      {hidden}
      onclick={() => void copyText(text)}
    /></span
  >
{/if}

<style>
  .message-actions {
    display: inline-flex;
    align-items: center;
  }
  /* Still streaming: the row holds its height; the button is not there yet. */
  .message-actions.reserved {
    visibility: hidden;
  }
  .message-actions :global(.message-copy) {
    margin: -10px -10px -10px 0;
    color: var(--muted);
  }
  .message-actions :global(.message-copy[hidden]) {
    display: none;
  }
  /* The copy glyph (two offset squares on the 24px icon grid, stroked 1.6,
     square caps, as `.icon` draws Glyphs), in currentColor through a mask. A
     data: URL in the stylesheet: the CSP allows data: images, never inline
     styles. */
  .message-actions :global(.message-copy)::before {
    content: "";
    flex: none;
    width: var(--space-4);
    height: var(--space-4);
    background-color: currentColor;
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M9 9h11v11H9zM5 15H4V4h11v1' fill='none' stroke='%23000' stroke-width='1.6' stroke-linecap='square'/%3E%3C/svg%3E")
      center / contain no-repeat;
  }
  /* High contrast forces backgrounds to the canvas color: keep the glyph in
     the button's text color. */
  @media (forced-colors: active) {
    .message-actions :global(.message-copy)::before {
      forced-color-adjust: none;
      background-color: ButtonText;
    }
  }
</style>
