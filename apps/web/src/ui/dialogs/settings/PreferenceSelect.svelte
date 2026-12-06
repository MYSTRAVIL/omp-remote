<script lang="ts" module>
  /** One option of a saved single choice. */
  export interface Choice<V extends string> {
    value: V;
    label: string;
  }
</script>

<script lang="ts" generics="V extends string">
  // A saved preference as a dropdown (Settings > Chat, Notifications, Appearance):
  // a choice is saved at once and said so through `onoutcome`. `value` is what is
  // saved, so the dropdown never shows a stale choice.
  import { NativeSelect } from "@mystravil/hardpoint";
  import { savedOutcome } from "./saved-outcome";

  interface Props {
    label: string;
    choices: readonly Choice<V>[];
    /** The saved choice. */
    value: V;
    hint?: string;
    /** Saves the choice; false when storage is unavailable. */
    save(value: V): boolean;
    /** Says what the choice did. */
    onoutcome(text: string): void;
    /** What a choice does, when "<label> set to <choice> in this browser." does not say it. */
    outcome?: (choice: Choice<V>) => string;
  }

  let { label, choices, value, hint, save, onoutcome, outcome }: Props = $props();

  const hintId = $props.id();

  function choose(next: string): void {
    const choice = choices.find((option) => option.value === next);
    if (!choice) return;
    onoutcome(
      savedOutcome(
        save(choice.value),
        outcome?.(choice) ??
          `${label} set to ${choice.label.toLowerCase()} in this browser.`,
      ),
    );
  }
</script>

<div class="preference">
  <NativeSelect
    {label}
    items={choices}
    {value}
    onchange={(event) => choose(event.currentTarget.value)}
    aria-describedby={hint ? hintId : undefined}
  />
  {#if hint}
    <p class="hp-caption hint" id={hintId}>{hint}</p>
  {/if}
</div>

<style>
  .preference {
    margin: var(--space-5) 0;
  }
  .hint {
    margin: var(--space-2) 0 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
</style>
