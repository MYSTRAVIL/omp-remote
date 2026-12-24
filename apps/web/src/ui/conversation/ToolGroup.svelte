<script lang="ts">
  // A run of tool calls under one line; the contract is in tool-card.ts.
  import { GLYPH, TOOL_ERROR, type ToolGroupProps, unappliedFiles } from "./tool-card";

  let { tools, open = $bindable(false), onToggle, children, ref = $bindable() }: ToolGroupProps = $props();

  /** A call that left a file unchanged counts: closed, the group is all that says so. */
  const failed = $derived(tools.filter((tool) => tool.status === TOOL_ERROR || unappliedFiles(tool) > 0).length);
  const done = $derived(tools.every((tool) => tool.done));
  /** The run's latest call, so a closed group still shows progress. */
  const latest = $derived.by(() => {
    const last = tools.at(-1);
    if (!last) return "";
    return last.title ? `${last.name} ${last.title}` : last.name;
  });
</script>

{#snippet glyph(path: string)}
  <svg
    class="icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"><path d={path} /></svg
  >
{/snippet}

<!-- Closed until the reader opens it, unless it holds a card they opened. -->
<details class="tool-group" class:failed={failed > 0} class:done bind:open bind:this={ref}>
  <summary class="tool-summary" onclick={onToggle}>
    {@render glyph(GLYPH.terminal)}
    <span class="tool-name">{tools.length} tool calls</span>
    <span class="tool-detail">{latest}</span>
    <span class="tool-status tool-group-failed" hidden={failed === 0}>{failed > 0 ? `${failed} failed` : ""}</span>
    {@render glyph(GLYPH.chevron)}
  </summary>
  <div class="tool-group-body">{@render children()}</div>
</details>

<style>
  .tool-group {
    margin: calc(10px * var(--density)) 0;
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .tool-group[open] > .tool-summary {
    background: var(--surface-hover);
  }
  .tool-group[open] > .tool-summary > .icon:last-child {
    transform: rotate(90deg);
  }
  .tool-group:not(.done) > .tool-summary {
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .tool-group.failed.done > .tool-summary {
    box-shadow: inset 2px 0 0 var(--danger);
  }
  /* "N failed": shown only while a call in the run failed. */
  .tool-group-failed {
    max-width: 45%;
    overflow-wrap: anywhere;
    color: var(--danger);
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    line-height: 1.5;
    text-align: right;
  }
  .tool-group-body {
    padding: 0 10px;
    border-top: 1px solid var(--border);
  }
  .tool-group + :global(.message) {
    margin-top: calc(32px * var(--density));
  }
</style>
