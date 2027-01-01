<script lang="ts">
  // One waiting note in the list: what it is on, its text to change, Delete.
  // A pick has no text.
  import { Button, TextArea } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import type { EmbedNote } from "../../core/embed-notes";

  interface Props {
    note: EmbedNote;
    onedit: (text: string) => void;
    onremove: () => void;
  }

  let { note, onedit, onremove }: Props = $props();

  /** As typed: what is kept is one trimmed line, and would take a space away
   *  from under the caret. */
  let text = $state(untrack(() => note.text));
  const label = $derived(`${note.kind === "pick" ? "Pick: " : ""}${note.where}`);
</script>

<li class="note">
  <div class="note-head">
    <span class="note-where hp-mono">{label}</span>
    <Button type="button" variant="tertiary" tone="danger" aria-label="Delete {label}" onclick={onremove}>Delete</Button>
  </div>
  {#if note.kind === "note"}
    <TextArea
      label="Note on {note.where}"
      labelHidden
      rows={1}
      placeholder="No text"
      bind:value={() => text, (value) => {
        text = value;
        onedit(value);
      }}
    />
  {/if}
</li>

<style>
  .note {
    display: grid;
    gap: var(--space-1);
  }
  .note-head {
    display: flex;
    gap: var(--space-2);
    align-items: center;
    justify-content: space-between;
  }
  .note-head > :global(button) {
    flex: none;
  }
  .note-where {
    min-width: 0;
    color: var(--muted);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
  }
</style>
