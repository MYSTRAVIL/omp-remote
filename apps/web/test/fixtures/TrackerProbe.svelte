<script lang="ts">
  // Fixture for tracker.test.ts: reads a core/-style object through tracker(),
  // or never reads it.
  import { tracker } from "../../src/ui/tracker.svelte";

  interface Props {
    source: { value: string; subscribe(listener: () => void): () => void };
    read: boolean;
    label: string;
  }

  let { source, read, label }: Props = $props();
  const track = $derived(tracker(source));
  const value = $derived.by(() => {
    track();
    return source.value;
  });
</script>

<p data-testid="label">{label}</p>
{#if read}
  <p data-testid="value">{value}</p>
{/if}
