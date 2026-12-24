<script lang="ts">
  // One tool call as a card; the contract is in tool-card.ts.
  import { TOOL_INTERRUPTED } from "@omp-remote/protocol";
  import Diff from "./Diff.svelte";
  import ToolOutput from "./ToolOutput.svelte";
  import { GLYPH, TOOL_ERROR, type ToolCardProps, diffSubtitle, moreState, toolStatusView } from "./tool-card";

  let {
    entry,
    open = $bindable(false),
    onToggle,
    onFetchOutput,
    media,
    ref = $bindable(),
  }: ToolCardProps = $props();

  // Each value is read through `entry`: the store changes a call's `output`
  // in place, so only a new entry object says it changed.
  const failed = $derived(entry.status === TOOL_ERROR);
  const files = $derived(entry.diff?.length ? entry.diff : undefined);
  const subtitle = $derived(files && diffSubtitle(files));
  const paths = $derived(subtitle && files ? files.map((file) => file.path).join("\n") : undefined);
  /** The whole output, once fetched, takes the preview's place. */
  const full = $derived(entry.output?.status === "ready" ? entry.output.text : undefined);
  const more = $derived(moreState(entry));
  const status = $derived(toolStatusView(entry));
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

<details
  class="tool-card"
  class:done={entry.done}
  class:interrupted={entry.status === TOOL_INTERRUPTED}
  class:failed
  class:partial={status.kind === "partial"}
  bind:open
  bind:this={ref}
>
  <!-- A click on the summary (or Enter or Space on it) is the reader's own toggle. -->
  <summary class="tool-summary" onclick={onToggle}>
    {@render glyph(failed ? GLYPH.alert : GLYPH.terminal)}
    <span class="tool-name" title={entry.name}>{entry.name}</span>
    <span class="tool-detail" title={paths}>{subtitle ?? entry.title}</span>
    <span class="tool-status {status.kind}" role="img" aria-label={status.label} title={status.label}>
      {@render glyph(status.path)}
    </span>
    {@render glyph(GLYPH.chevron)}
  </summary>
  {#if files}
    <Diff {files} />
  {/if}
  <!-- An edit's diff shows in place of its preview; a whole output, once
       fetched, shows below the diff. -->
  <ToolOutput
    text={full ?? entry.preview}
    hidden={files !== undefined && full === undefined}
    {more}
    onFetch={onFetchOutput}
  />
  {@render media?.()}
</details>

<style>
  /* The status is one icon in a fixed slot, so a long tool name truncates
     (`.tool-name`) and never pushes the corner. The words are its name and title. */
  .tool-status {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    color: var(--muted);
  }
  .tool-status > :global(.icon) {
    width: 14px;
    height: 14px;
  }
  .tool-status.running {
    color: var(--accent);
  }
  /* A call that failed: its icon in the error colour, an alert for the
     tool icon, and the card's left bar. */
  .tool-card.failed .tool-status {
    color: var(--danger);
  }
  .tool-card.failed .tool-summary > .icon:first-child {
    color: var(--danger);
  }
  .tool-card.failed .tool-summary {
    box-shadow: inset 2px 0 0 var(--danger);
  }
  /* An edit that changed only some of its files. */
  .tool-status.partial {
    color: var(--warn);
  }
  .tool-card.partial .tool-summary {
    box-shadow: inset 2px 0 0 var(--warn);
  }
</style>
