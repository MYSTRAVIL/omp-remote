<script lang="ts">
  // A confirm step in Settings > Account: the question, what happens, the
  // password (after a password sign-in, as the change's fresh check), then
  // Cancel beside the action. It shows while its step is not folded away.
  import { Button, TextField } from "@mystravil/hardpoint";
  import type { Attachment } from "svelte/attachments";
  import type { AccountState, StepKey } from "./account-state.svelte";

  interface Props {
    account: AccountState;
    step: StepKey;
    question: string;
    /** What happens, then how the fresh check goes. */
    detail: string;
    action: string;
    go: () => void;
    /** Takes a fresh check, so asks for the password after a password sign-in. Sign out doesn't. */
    checked?: boolean;
  }

  let { account, step, question, detail, action, go, checked = true }: Props = $props();
  const uid = $props.id();
  const mode = $derived(account.mode(step));
  const working = $derived(mode === "working");

  /**
   * Escape backs out of the step rather than closing all of Settings: the
   * dialog closes on an Escape that reaches the document.
   */
  const escapeFolds: Attachment<HTMLElement> = (node) => {
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || account.mode(step) !== "confirm") return;
      event.preventDefault();
      event.stopPropagation();
      account.cancel(step);
    };
    node.addEventListener("keydown", onKeydown);
    return () => node.removeEventListener("keydown", onKeydown);
  };

  /** Enter in the password field confirms, as the action button does. */
  function confirmOnEnter(event: KeyboardEvent): void {
    if (event.key !== "Enter" || account.mode(step) !== "confirm") return;
    event.preventDefault();
    go();
  }
</script>

{#if mode !== "view"}
  <div
    class="account-step"
    role="group"
    aria-labelledby="{uid}-question"
    aria-describedby="{uid}-detail"
    aria-busy={working || undefined}
    {@attach escapeFolds}
  >
    <p id="{uid}-question" class="question">{question}</p>
    <p id="{uid}-detail" class="field-hint">{detail}</p>
    {#if checked && account.asksPassword}
      <TextField
        label="Your password"
        type="password"
        autocomplete="current-password"
        autocapitalize="off"
        spellcheck={false}
        disabled={working}
        data-focus="{step}/password"
        bind:value={() => account.password(step), (value) => account.setPassword(step, value)}
        onkeydown={confirmOnEnter}
      />
    {/if}
    <div class="buttons">
      <Button variant="secondary" disabled={working} data-focus="{step}/cancel" onclick={() => account.cancel(step)}>Cancel</Button>
      <Button variant="primary" disabled={working} data-focus="{step}/go" onclick={go}>{action}</Button>
    </div>
  </div>
{/if}

<style>
  .account-step {
    display: grid;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
  .question {
    margin: 0;
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .field-hint {
    margin: 0;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
    margin-top: var(--space-2);
  }
</style>
