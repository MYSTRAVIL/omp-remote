<script lang="ts">
  // The composer's command list: what a draft starting with `/` can run,
  // above the input. The input keeps focus (and a phone its keyboard): it
  // drives the highlight with the arrow keys and chooses with Enter; a tap
  // chooses too. Each row: the command, what it does, and where it comes
  // from (this app, a skill, a prompt command).
  import type { CommandItem } from "../../core/commands";

  interface Props {
    /** The listbox's id: the input's `aria-controls`. */
    id: string;
    items: readonly CommandItem[];
    /** The highlighted row. */
    active: number;
    /** What the list says when nothing matches; "" hides the list. */
    empty: string;
    onchoose: (item: CommandItem) => void;
    onhover: (index: number) => void;
  }

  let { id, items, active, empty, onchoose, onhover }: Props = $props();

  const SOURCE: Record<"app" | "skill" | "prompt", string> = {
    app: "App",
    skill: "Skill",
    prompt: "Prompt",
  };

  let list = $state<HTMLElement | null>(null);

  // The highlighted row stays in view as the keys move it.
  $effect(() => {
    const index = active;
    list?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  });
</script>

{#if items.length > 0 || empty !== ""}
  <ul bind:this={list} {id} class="command-list" role="listbox" aria-label="Commands">
    {#each items as item, index (`${item.kind}:${item.name}`)}
      <!-- The input keeps focus and drives the rows with its keys. -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <li
        id="{id}-{index}"
        class={["command", index === active && "is-active"]}
        role="option"
        aria-selected={index === active ? "true" : "false"}
        data-index={index}
        onpointerdown={(event) => event.preventDefault()}
        onpointermove={() => onhover(index)}
        onclick={() => onchoose(item)}
      >
        <span class="command-name hp-mono">/{item.name}</span>
        <span class="command-source hp-label">{SOURCE[item.kind === "app" ? "app" : item.source]}</span>
        {#if item.description}
          <span class="command-description">{item.description}</span>
        {/if}
      </li>
    {/each}
    {#if items.length === 0}
      <li class="command-empty" role="presentation">{empty}</li>
    {/if}
  </ul>
{/if}

<style>
  /* Over the conversation, right above the input, never moving the composer. */
  .command-list {
    position: absolute;
    right: 0;
    bottom: calc(100% + var(--space-1));
    left: 0;
    z-index: var(--layer-popover);
    max-height: min(320px, 40dvh);
    margin: 0;
    padding: var(--space-1) 0;
    overflow-y: auto;
    border: 1px solid var(--border-control);
    background: var(--surface-raised);
    list-style: none;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--surface-raised);
  }
  .command {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    column-gap: var(--space-3);
    min-height: var(--control-height);
    padding: var(--space-1) var(--space-3);
    color: var(--text);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .command.is-active {
    background: var(--surface-hover);
    box-shadow: inset 2px 0 0 var(--text);
  }
  .command-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--type-dense);
  }
  .command-source {
    color: var(--muted);
  }
  .command-description {
    grid-column: 1 / -1;
    overflow: hidden;
    color: var(--muted);
    font-size: var(--type-caption);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .command-empty {
    padding: var(--space-2) var(--space-3);
    color: var(--muted);
    font-size: var(--type-caption);
  }
  @media (forced-colors: active) {
    .command.is-active {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
  }
</style>
