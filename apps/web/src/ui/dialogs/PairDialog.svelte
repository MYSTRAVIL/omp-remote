<script lang="ts">
  // Pairing a machine, one step at a time: `PairPrompt` runs the steps. The
  // code to compare is an identifier, so our own mono line under the copy.
  // Each step's leading button takes focus; while the machine is saved there
  // is nothing to press, and the dialog itself holds it.
  import { Button, Dialog } from "@mystravil/hardpoint";
  import type { DialogActionsSnippetProps } from "@mystravil/hardpoint";
  import type { Attachment } from "svelte/attachments";
  import type { PairPrompt } from "./pair-dialog.svelte";

  let { prompt }: { prompt: PairPrompt } = $props();
  let panel = $state<HTMLElement | null>(null);
  /** The button the step leads with, while it is drawn. */
  let lead: HTMLElement | undefined;

  const step = $derived(prompt.step);

  const leads: Attachment<HTMLElement> = (node) => {
    lead = node;
    node.focus();
    return () => {
      if (lead === node) lead = undefined;
    };
  };

  $effect(() => {
    if (step.end === "none") panel?.focus();
  });
</script>

{#snippet stepActions({ close }: DialogActionsSnippetProps)}
  {#key step}
    {#if step.end === "close"}
      <Button variant="secondary" onclick={close} {@attach step.go ? undefined : leads}>Close</Button>
    {:else}
      <Button variant="secondary" onclick={close} {@attach step.go ? undefined : leads}>Cancel</Button>
    {/if}
    {#if step.go === "pair"}
      <Button variant="primary" onclick={() => prompt.go()} {@attach leads}>Pair</Button>
    {:else if step.go === "match"}
      <Button variant="primary" onclick={() => prompt.go()} {@attach leads}>Codes match</Button>
    {:else if step.go === "confirm"}
      <Button variant="primary" onclick={() => prompt.go()} {@attach leads}>Confirm</Button>
    {/if}
  {/key}
{/snippet}

<!--
  Each pairing draws a fresh dialog. Hardpoint dialogs share one layer and
  paint in document order, and a dialog's portal joins the end of the body
  when the dialog mounts. Mounted at boot, this one would sit under Settings
  (whose portal joins when the workspace draws); drawn per pairing, it opens
  over it.
-->
{#key prompt.run}
  <Dialog
    bind:open={prompt.dialog.open}
    bind:ref={panel}
    title={step.title}
    description={step.copy}
    closeLabel="Close pairing"
    tabindex={-1}
    interactOutsideBehavior="ignore"
    onOpenAutoFocus={(event: Event) => {
      event.preventDefault();
      (lead ?? panel)?.focus();
    }}
    actions={step.end === "none" ? undefined : stepActions}
  >
    {#if step.sas !== undefined}
      <p class="sas hp-mono">{step.sas}</p>
    {/if}
  </Dialog>
{/key}

<style>
  /* The code to compare with the host's: an identifier, so mono and large. */
  .sas {
    margin: var(--space-4) 0 0;
    color: var(--text);
    font-size: var(--type-page);
    line-height: 1.25;
    letter-spacing: 0.08em;
  }
</style>
