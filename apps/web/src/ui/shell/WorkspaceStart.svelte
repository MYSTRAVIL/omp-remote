<script lang="ts" module>
  import type { PendingSpawn } from "../../core/store";
  import type { LandingText } from "./workspace";

  /**
   * The workspace's content while no session is open: the landing (what the
   * tree holds, and Pair a machine or New session), or a start waiting for
   * its host (a spinner, then why it failed or where the session runs).
   * Either screen's root is a `.workspace-start`: the shell plays its
   * entrance there.
   */
  export type WorkspaceStartProps =
    | {
        kind: "landing";
        text: LandingText;
        /** The landing's action: pair a machine, or New session. */
        onaction(): void;
      }
    | {
        kind: "pending";
        pending: PendingSpawn;
        /**
         * Open a fork anyway (a resume held by an omp without the bridge):
         * false when it could not be sent. Undefined offers no fork.
         */
        onfork: (() => Promise<boolean>) | undefined;
        /** Try again after a failed start: New session with the same choices. */
        onretry(): void;
        /** Cancel the wait, or leave a settled screen for the sessions. */
        oncancel(): void;
      };
</script>

<script lang="ts">
  import { Button, Spinner } from "@mystravil/hardpoint";
  import { flushSync } from "svelte";
  import BrandMark from "./BrandMark.svelte";
  import Glyph from "./Glyph.svelte";
  import { pendingText } from "./workspace";

  let props: WorkspaceStartProps = $props();

  /** Open a fork anyway was pressed and its spawn is not sent yet. */
  let forking = $state(false);

  async function fork(onfork: () => Promise<boolean>): Promise<void> {
    if (forking) return;
    // The button turns off and back on at once, not a frame late.
    forking = true;
    flushSync();
    // Sent, the new spawn's waiting screen replaces this one; not sent (the
    // connection is down), the choice stays offered.
    await onfork().catch(() => false);
    forking = false;
    flushSync();
  }
</script>

{#if props.kind === "landing"}
  <section class="workspace-start">
    <div class="workspace-start-inner">
      <div class="workspace-start-mark"><BrandMark /></div>
      <p class="eyebrow">Your remote workspace</p>
      <h1 class="workspace-start-title">{props.text.title}</h1>
      <p class="workspace-start-copy">{props.text.copy}</p>
      {#if props.text.action !== undefined}
        <Button variant="primary" onclick={props.onaction}>{props.text.action}</Button>
      {/if}
      <p class="workspace-start-meta meta">{props.text.meta}</p>
    </div>
  </section>
{:else}
  {@const { pending, onfork, onretry, oncancel } = props}
  {@const text = pendingText(pending)}
  {@const settled = pending.status === "failed" || pending.status === "held"}
  <section class="workspace-start workspace-pending" role="status">
    <div class="workspace-start-inner">
      <!-- Every store change redraws this screen; the spinner stays the same
           node until the start settles, so its steps never restart. -->
      {#if settled}
        <div class="workspace-start-mark"><Glyph d="m5 6 5 6-5 6m8 0h6" /></div>
      {:else}
        <div class="workspace-start-spinner">
          <Spinner class="spawn-spinner" label="Waiting for the host" />
        </div>
      {/if}
      <p class="eyebrow">{text.eyebrow}</p>
      <h1 class="workspace-start-title">{text.title}</h1>
      <p class="workspace-start-copy">{text.copy}</p>
      <div class="workspace-start-actions">
        <!-- Held by an omp without the bridge: the user may open a fork instead. -->
        {#if pending.status === "held" && onfork !== undefined}
          <Button variant="primary" disabled={forking} onclick={() => fork(onfork)}
            >Open a fork anyway</Button
          >
        {/if}
        {#if pending.status === "failed"}
          <Button variant="primary" onclick={onretry}>Try again</Button>
        {/if}
        <Button variant="secondary" onclick={oncancel}>{settled ? "Back to sessions" : "Cancel"}</Button>
      </div>
    </div>
  </section>
{/if}

<style>
  .workspace-start {
    display: grid;
    place-items: center;
    box-sizing: border-box;
    height: 100%;
    padding: var(--space-12);
    overflow-y: auto;
  }
  .workspace-start-inner {
    width: 100%;
    max-width: 490px;
  }
  .workspace-start-mark {
    display: grid;
    place-items: center;
    width: 48px;
    height: 48px;
    margin-bottom: var(--space-8);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .workspace-start-mark :global(.icon) {
    width: 25px;
    height: 25px;
  }
  .workspace-start-spinner {
    min-height: 48px;
    margin-bottom: var(--space-8);
  }
  .workspace-start-title {
    margin: var(--space-3) 0 0;
    font-size: var(--type-display);
    font-weight: 500;
    line-height: 1.12;
    letter-spacing: -0.035em;
  }
  .workspace-start-copy {
    margin: var(--space-5) 0 var(--space-6);
    color: var(--muted);
    font-size: var(--type-body);
    line-height: 1.75;
  }
  .workspace-start-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
  }
  .workspace-start-meta {
    margin-top: var(--space-10);
    padding-top: var(--space-4);
    border-top: 1px solid var(--border);
  }
</style>
