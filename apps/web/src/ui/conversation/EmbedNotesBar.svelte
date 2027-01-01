<script lang="ts">
  // The notes and picks on embeds that wait for a message: how many, in one
  // row above the draft, which stays while the reader types. It opens the
  // list, to read, change and delete them. Send now sends them alone.
  import { Button, Dialog } from "@mystravil/hardpoint";
  import { onDestroy } from "svelte";
  import type { EmbedNote } from "../../core/embed-notes";
  import { DialogState, type OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import EmbedNoteRow from "./EmbedNoteRow.svelte";

  interface Props {
    notes: readonly EmbedNote[];
    /** Nothing can be sent now. */
    disabled: boolean;
    onsend: () => void;
    onedit: (id: string, text: string) => void;
    onremove: (note: EmbedNote) => void;
    onOverlay: OverlayOpener;
  }

  let { notes, disabled, onsend, onedit, onremove, onOverlay }: Props = $props();

  const list = new DialogState((close) => onOverlay(close));
  onDestroy(() => list.close());

  const words = $derived.by(() => {
    const picks = notes.filter((note) => note.kind === "pick").length;
    const count = (n: number, one: string): string[] => (n === 0 ? [] : [`${n} ${one}${n === 1 ? "" : "s"}`]);
    return [...count(notes.length - picks, "note"), ...count(picks, "pick")].join(", ");
  });

  // The last one was deleted, or a message took them along.
  $effect(() => {
    if (notes.length === 0) list.close();
  });
</script>

{#if notes.length > 0}
  <div class="notes-bar" role="group" aria-label="Notes for your next message">
    <button
      type="button"
      class="notes-open"
      aria-haspopup="dialog"
      title="They go with your next message. Tap to read or change them."
      onclick={() => list.show()}
    >
      <Glyph d="M4 5h16v11h-9l-4 4v-4H4zM8 9h8M8 12h5" />
      <span class="notes-words" role="status">{words}</span>
    </button>
    <Button type="button" variant="tertiary" {disabled} onclick={onsend}>Send now</Button>
  </div>
{/if}

<Dialog
  bind:open={list.open}
  title="Notes"
  description="They go with your next message."
  closeLabel="Close the notes"
>
  <ul class="notes-list">
    {#each notes as note (note.id)}
      <EmbedNoteRow {note} onedit={(text) => onedit(note.id, text)} onremove={() => onremove(note)} />
    {/each}
  </ul>
</Dialog>

<style>
  .notes-bar {
    display: flex;
    align-items: center;
    border: 1px solid var(--border);
    border-left: 2px solid var(--accent);
    background: var(--surface-hover);
  }
  .notes-open {
    display: flex;
    flex: 1;
    gap: var(--space-2);
    align-items: center;
    min-width: 0;
    height: var(--control-height);
    margin: 0;
    padding: 0 var(--space-3);
    border: 0;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: var(--type-caption);
    text-align: start;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .notes-words {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .notes-list {
    display: grid;
    gap: var(--space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
</style>
