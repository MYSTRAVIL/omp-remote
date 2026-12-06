<script lang="ts">
  // The send options' Recent: a toggle item, and while expanded the prompts
  // sent from this device, newest first. Render it inside a Hardpoint Menu.
  import { MenuGroup, MenuItem } from "@mystravil/hardpoint";

  interface Props {
    /** The prompts listed while expanded, newest first. */
    prompts: readonly string[];
    expanded: boolean;
    /** Expand or collapse the list; the menu stays open. */
    ontoggle: () => void;
    /** A prompt was chosen; the menu closes. */
    onrecall: (prompt: string) => void;
  }

  let { prompts, expanded, ontoggle, onrecall }: Props = $props();
  const uid = $props.id();
  const listId = `${uid}-recent`;
  const shown = $derived(expanded && prompts.length > 0);
</script>

<MenuItem
  class="composer-recent"
  title="Show prompts recently sent from this device."
  aria-expanded={shown ? "true" : "false"}
  aria-controls={shown ? listId : undefined}
  onSelect={(event: Event) => {
    event.preventDefault();
    ontoggle();
  }}>Recent</MenuItem
>
{#if shown}
  <MenuGroup id={listId} class="composer-recent-list" aria-label="Recent prompts">
    {#each prompts as prompt (prompt)}
      <MenuItem class="composer-recent-item" title={prompt} onSelect={() => onrecall(prompt)}
        >{prompt}</MenuItem
      >
    {/each}
  </MenuGroup>
{/if}

<style>
  /* A prompt is one line, cut with an ellipsis; its title holds the rest. */
  :global(.composer-recent-item) {
    color: var(--muted);
  }
  :global(.composer-recent-item .hp-menu-item-label) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
