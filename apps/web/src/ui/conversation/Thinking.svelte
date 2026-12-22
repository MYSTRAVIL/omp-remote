<script lang="ts">
  // An assistant's thinking as a collapsible row; the contract is in tool-card.ts.
  import { messageTime } from "../date-time";
  import Markdown from "./Markdown.svelte";
  import type { ThinkingProps } from "./tool-card";

  let {
    entry,
    ended,
    timestamps,
    timeFormat,
    open = $bindable(false),
    onToggle,
    onOverlay,
    media,
    ref = $bindable(),
  }: ThinkingProps = $props();

  const at = $derived(entry.at);
  // The host time never changes once known: it is drawn from `at` and the format alone.
  const time = $derived(at === undefined ? undefined : messageTime(at, timeFormat, Date.now()));
</script>

<details
  class="message message-thinking"
  class:streaming={entry.streaming && !ended}
  bind:open
  bind:this={ref}
>
  <!-- A click on the summary (or Enter or Space on it) is the reader's own toggle. -->
  <summary class="role" onclick={onToggle}>
    <span class="role-label">thinking</span>
    {#if time}
      <time class="message-time" datetime={time.iso} title={time.title} hidden={!timestamps}>{time.text}</time>
    {/if}
  </summary>
  <!-- .hp-prose: Hardpoint's prose rules, with no --measure cap. -->
  <div class="text hp-prose"><Markdown text={entry.text} {onOverlay} /></div>
  {@render media?.()}
</details>

<style>
  .message-thinking {
    color: var(--muted);
  }
  .role {
    display: list-item;
    min-height: 44px;
    padding: 13px 0;
    margin-bottom: 0;
    cursor: pointer;
  }
  .text {
    padding: 6px 0 12px 14px;
    border-left: 1px solid var(--border);
  }
</style>
