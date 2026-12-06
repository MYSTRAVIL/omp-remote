<script lang="ts">
  // A machine whose host-agent cannot open this device's lines: it no longer
  // trusts this device (it was removed, or the machine's identity changed), so
  // this device has to pair with it again. It heads the
  // session list, above the machines, while the store says so; Re-pair opens
  // Settings, where a new code is entered.
  import { Button, Notice } from "@mystravil/hardpoint";

  /**
   * `label`: the machine's name as the list shows it.
   * `onrepair`: open Settings at pairing.
   */
  let { label, onrepair }: { label: string; onrepair: () => void } = $props();
</script>

<Notice tone="warn" titleAs="h2" role="status" title={`This device is no longer paired with ${label}`}>
  {`${label} no longer trusts this device, so nothing sent from here reaches it. Run omp-remote pair on ${label}, then enter the code it shows here.`}
  {#snippet actions()}
    <Button variant="secondary" onclick={onrepair}>Re-pair</Button>
  {/snippet}
</Notice>
