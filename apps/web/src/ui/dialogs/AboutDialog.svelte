<script lang="ts" module>
  /** What the About page tells people about their data, in reading order. */
  const DATA_PROTECTION: readonly { label: string; description: string }[] = [
    {
      label: "End-to-end encryption",
      description:
        "Session content is encrypted between this browser and your machine. The relay routes sealed data.",
    },
    {
      label: "Sign-in is the only check",
      description:
        "You sign in once, with a passkey or the server's password. After that, sending messages, answering requests, starting sessions, and interrupting need nothing more.",
    },
    {
      label: "Message drafts stay on this device",
      description:
        "Unsent message text is saved in this browser's storage for up to 7 days, so a reload keeps it; sending clears it. Photos and answer drafts stay in memory: reloading or closing this tab clears them.",
    },
    {
      label: "Recent prompts stay on this device",
      description:
        "The last 20 messages you sent from this browser are kept in its storage so you can send them again from the Send button's menu.",
    },
  ];
</script>

<script lang="ts">
  // About, stacked over Settings with its own history entry: back returns to
  // Settings.
  import { Button, Dialog } from "@mystravil/hardpoint";
  import type { DialogState } from "./dialog-state.svelte";

  let { dialog }: { dialog: DialogState } = $props();
  const uid = $props.id();
</script>

<Dialog bind:open={dialog.open} title="About" closeLabel="Close about">
  <section aria-labelledby="{uid}-protection">
    <h3 id="{uid}-protection" class="section-title hp-section-title">
      How your data is protected
    </h3>
    <dl class="security-facts">
      {#each DATA_PROTECTION as fact (fact.label)}
        <dt class="security-label">{fact.label}</dt>
        <dd class="security-description">{fact.description}</dd>
      {/each}
    </dl>
  </section>
  {#snippet actions({ close })}
    <Button variant="secondary" onclick={close}>Back to settings</Button>
  {/snippet}
</Dialog>
