<script lang="ts">
  // One passkey or machine in Settings > Account: its name and dates, Revoke,
  // and the step that confirms it. Revoke shows while that step is folded away.
  import { Button } from "@mystravil/hardpoint";
  import type { Snippet } from "svelte";
  import AccountStep from "./AccountStep.svelte";
  import type { AccountState, StepKey } from "./account-state.svelte";

  interface Props {
    account: AccountState;
    step: StepKey;
    /** Revoke's accessible name: it says which row it revokes. */
    revokeLabel: string;
    disabled: boolean;
    /** The line saying why Revoke is off, when one does. */
    describedby?: string | undefined;
    question: string;
    detail: string;
    action: string;
    go: () => void;
    /** The row's name, and "This device" where it applies. */
    name: Snippet;
    /** When it was added and last used or seen. */
    meta: Snippet;
  }

  let {
    account,
    step,
    revokeLabel,
    disabled,
    describedby,
    question,
    detail,
    action,
    go,
    name,
    meta,
  }: Props = $props();
</script>

<li class="account-row">
  <div class="summary">
    <div class="copy">
      <span class="name">{@render name()}</span>
      <span class="meta">{@render meta()}</span>
    </div>
    {#if account.mode(step) === "view"}
      <Button
        variant="secondary"
        aria-label={revokeLabel}
        aria-describedby={describedby}
        {disabled}
        data-focus="{step}/opener"
        onclick={() => account.open(step)}>Revoke</Button
      >
    {/if}
  </div>
  <AccountStep {account} {step} {question} {detail} {action} {go} />
</li>

<style>
  .account-row {
    padding: var(--space-3) var(--space-4);
  }
  .account-row:not(:first-child) {
    border-top: 1px solid var(--border);
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3) var(--space-4);
  }
  .copy {
    display: flex;
    flex: 1 1 180px;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
  }
  .name {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-1) var(--space-2);
    font-family: var(--mono);
    overflow-wrap: anywhere;
  }
  .meta {
    color: var(--muted);
    overflow-wrap: anywhere;
  }
</style>
