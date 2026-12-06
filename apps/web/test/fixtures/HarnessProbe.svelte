<script lang="ts">
  // Fixture for svelte-harness.test.ts: runes, a Hardpoint Button and a Bits UI
  // portal (Dialog), the three things every omp-remote component relies on.
  import { Button, Dialog } from "@mystravil/hardpoint";

  let open = $state(false);
  let opened = $state(0);
</script>

<Button
  variant="secondary"
  onclick={() => {
    opened += 1;
    open = true;
  }}>Open probe</Button
>
<p data-testid="count">Opened {opened}</p>

<Dialog bind:open title="Harness probe" description="A dialog in a test.">
  <p>Probe body</p>
  {#snippet actions({ close })}
    <Button variant="primary" onclick={close}>Done</Button>
  {/snippet}
</Dialog>
