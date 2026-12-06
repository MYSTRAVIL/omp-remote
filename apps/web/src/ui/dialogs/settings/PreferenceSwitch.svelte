<script lang="ts">
  // A saved on/off preference as a switch: a choice is saved at once and said so
  // through `onoutcome`. `checked` is what is saved.
  import { Switch } from "@mystravil/hardpoint";
  import { savedOutcome } from "./saved-outcome";

  interface Props {
    label: string;
    hint?: string;
    /** The saved choice. */
    checked: boolean;
    /** Saves the choice; false when storage is unavailable. */
    save(on: boolean): boolean;
    /** Says what the choice did. */
    onoutcome(text: string): void;
    disabled?: boolean;
  }

  let { label, hint, checked, save, onoutcome, disabled = false }: Props = $props();

  function choose(on: boolean): void {
    onoutcome(
      savedOutcome(save(on), `${label} is ${on ? "on" : "off"} in this browser.`),
    );
  }
</script>

<div class="preference">
  <Switch {label} {hint} {disabled} bind:checked={() => checked, choose} />
</div>

<style>
  .preference {
    margin: var(--space-5) 0;
  }
</style>
