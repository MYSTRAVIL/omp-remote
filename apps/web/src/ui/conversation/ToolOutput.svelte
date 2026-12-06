<script lang="ts">
  // A call's output and its "Show full output" row; the contract is in tool-card.ts.
  import { Button } from "@mystravil/hardpoint";
  import type { ToolOutputProps } from "./tool-card";

  let { text, hidden, more, onFetch }: ToolOutputProps = $props();
</script>

<!-- The text is set as is: no whitespace around it inside the pre. -->
<pre class="tool-preview" {hidden}>{text}</pre>
{#if more}
  <!-- In the card's body, not its summary: a tap never opens or closes it. -->
  <div class="tool-more">
    {#if more === "expired"}
      <p class="tool-more-note">No longer available</p>
    {:else}
      <Button
        variant="tertiary"
        type="button"
        class="tool-more-button"
        disabled={more === "waiting"}
        onclick={onFetch}>{more === "waiting" ? "Loading…" : "Show full output"}</Button
      >
    {/if}
  </div>
{/if}

<style>
  /* Scroll-capped; the whole text, once fetched, fills the same box. */
  .tool-preview {
    overflow: auto;
    max-height: min(380px, 50dvh);
    margin: 0;
    padding: 15px 14px;
    border-top: 1px solid var(--border);
    color: var(--text);
    font-family: var(--mono);
    font-size: calc(var(--chat-text-size, 16px) - 2px);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 2;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--canvas);
  }
  /* Below a cut preview: "Show full output", or a quiet line once the host
     no longer keeps it. */
  .tool-more {
    display: flex;
    align-items: center;
    padding: 2px 4px;
    border-top: 1px solid var(--border);
  }
  .tool-more-note {
    margin: 0;
    padding: 12px 10px;
    color: var(--muted);
    font-size: var(--type-caption);
    font-style: italic;
  }
</style>
