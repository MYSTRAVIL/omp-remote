<script lang="ts">
  // A prompt the reader sent: its text as typed, its photos, Copy, and while
  // it was not delivered, Resend in its role line. While it waits, the role
  // line says for what: the connection (this phone holds it for the link),
  // or omp (steering in, or queued behind the running turn). Its "not
  // delivered" label resends too, with the same state. The outcome of a
  // resend that sent nothing is said under the bubble once the app reports it.
  // Discard, beside Resend, takes a bubble the reader no longer wants away; it
  // stays where Resend cannot go (the session ended, its machine offline).
  // Its menu (Rewind to here) opens from a button after Copy, where the
  // session can go back to it: a message omp has, never one still waiting.
  // A request a `/btw` side answer passed to the session is drawn as omp draws
  // it: labelled "btw → main", its text as Markdown (a model wrote it).
  import { Button, type DateTimePreference } from "@mystravil/hardpoint";
  import { BTW_INJECT_KIND } from "@omp-remote/protocol";
  import { untrack } from "svelte";
  import type { ResendOutcome } from "../../core/resend";
  import { type MessageEntry, hostRowKey } from "../../core/transcript";
  import { canCopy } from "../copy";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import CopyMessage from "./CopyMessage.svelte";
  import Markdown from "./Markdown.svelte";
  import Media from "./Media.svelte";
  import MessageTime from "./MessageTime.svelte";
  import { ResendAttempt } from "./resend-attempt.svelte";
  import { type TranscriptLocks, promptStatus, resendBlocked } from "./session-view";

  interface Props {
    /** The prompt; a new object whenever it changed, the same one while not. */
    entry: MessageEntry;
    locks: TranscriptLocks;
    timestamps: boolean;
    /** Settings > Appearance > Date and time. */
    timeFormat: DateTimePreference;
    onResend(clientId: string): Promise<ResendOutcome> | undefined;
    /** Undefined: no Discard. */
    onDiscard?: ((clientId: string) => void) | undefined;
    /** Opens the message's menu at its button. Undefined: no menu. */
    onMenu?: ((row: string, anchor: HTMLElement) => void) | undefined;
    /** The row keys of the message a rewind goes back to, and of the one the
     *  last rewind failed on. */
    rewinding?: string | undefined;
    notRewound?: string | undefined;
    onOverlay: OverlayOpener;
    /** Bindable: the bubble's `article` element. */
    ref?: HTMLElement | undefined;
  }

  let {
    entry,
    locks,
    timestamps,
    timeFormat,
    onResend,
    onDiscard,
    onMenu,
    rewinding,
    notRewound,
    onOverlay,
    ref = $bindable(),
  }: Props = $props();

  /** A `/btw` request, never a phone prompt: it has no send status. */
  const btw = $derived(entry.msgKind === BTW_INJECT_KIND);
  /** The row omp has it as; undefined for a `/btw` request and an echo. */
  const row = $derived(btw ? undefined : hostRowKey(entry));
  const label = $derived.by(() => {
    if (btw) return "btw → main";
    if (row !== undefined && row === rewinding) return "rewinding…";
    if (row !== undefined && row === notRewound) return "not rewound";
    return promptStatus(entry, locks.held);
  });
  const menu = $derived(row === undefined ? undefined : onMenu);
  const streaming = $derived(entry.streaming && !locks.ended);
  /** The prompt's `clientId` while it is not delivered. */
  const clientId = $derived(entry.failed === true ? entry.clientId : undefined);
  /** Offered: not delivered, a resend handler, and the session not ended. */
  const shown = $derived(clientId !== undefined && locks.resendable && !locks.ended);
  const blocked = $derived(resendBlocked(locks));
  // Resend and its notes, once first offered, stay (hidden while not offered).
  let offered = false;
  const made = $derived.by(() => {
    if (shown) offered = true;
    return offered;
  });
  const attempt = new ResendAttempt();
  const disabled = $derived(attempt.sending || blocked !== undefined);
  const timeShown = $derived(timestamps && entry.at !== undefined);

  // A word about the last attempt holds only while it is still not delivered.
  $effect.pre(() => {
    if (clientId !== undefined) return;
    untrack(() => {
      attempt.note = "";
    });
  });

  function resend(): void {
    const id = clientId;
    if (!shown || blocked !== undefined || id === undefined) return;
    attempt.run(
      () => onResend(id),
      () => clientId !== undefined,
    );
  }

  function labelKey(event: KeyboardEvent): void {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (!shown) return;
    event.preventDefault();
    resend();
  }
</script>

<article
  class="message message-user"
  class:message-btw={btw}
  class:streaming
  class:pending={entry.pending !== undefined}
  class:failed={entry.failed === true}
  bind:this={ref}
>
  <div
    class="role"
    hidden={!timeShown && label === "" && menu === undefined && !(canCopy() && !streaming && entry.text !== "")}
  >
    <!-- The label is a second way to the same action, with the same state. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_tabindex -->
    <span
      class="role-label"
      role={shown ? "button" : undefined}
      tabindex={shown ? 0 : undefined}
      aria-label={shown ? "Not delivered. Resend" : undefined}
      aria-disabled={shown && disabled ? "true" : undefined}
      title={shown ? blocked : undefined}
      onclick={resend}
      onkeydown={labelKey}>{label}</span
    >
    <span class="role-actions">
      {#if made}
        <Button
          variant="tertiary"
          type="button"
          class="resend-button"
          hidden={!shown}
          {disabled}
          title={blocked === undefined ? undefined : `Resend once it can go: ${blocked}`}
          aria-label={blocked === undefined ? undefined : `Resend. ${blocked}`}
          onclick={resend}>{attempt.sending ? "Sending…" : "Resend"}</Button
        >
      {/if}
      {#if clientId !== undefined && onDiscard !== undefined}
        <Button
          variant="tertiary"
          type="button"
          class="discard-button"
          disabled={attempt.sending}
          aria-label="Discard message"
          onclick={() => onDiscard(clientId)}>Discard</Button
        >
      {/if}
      <MessageTime at={entry.at} format={timeFormat} shown={timeShown} />
      <CopyMessage text={entry.text} hidden={streaming || entry.text === ""} />
      {#if menu !== undefined && row !== undefined}
        <Button
          variant="tertiary"
          icon
          class="message-menu"
          aria-label="Message actions"
          aria-haspopup="menu"
          onclick={(event: MouseEvent & { currentTarget: HTMLElement }) => menu(row, event.currentTarget)}
        />
      {/if}
    </span>
  </div>
  <div class="text hp-prose">{#if btw}<Markdown text={entry.text} {onOverlay} />{:else}{entry.text}{/if}</div>
  <div class="message-media">
    {#if entry.media?.length}<Media entries={entry.media} {onOverlay} />{/if}
  </div>
  {#if entry.failed && entry.attached === "gone"}
    <p class="resend-note">Its attachments are no longer on this phone.</p>
  {/if}
  {#if made}
    <p class="resend-note" role="status" hidden={!shown || attempt.note === ""}>{attempt.note}</p>
    <!-- A phone has no tooltip: the reason a disabled Resend waits is also said here. -->
    <p class="resend-note resend-blocked" hidden={!(shown && !attempt.sending && blocked !== undefined)}>
      {shown && !attempt.sending && blocked !== undefined ? `Resend is waiting. ${blocked}` : ""}
    </p>
  {/if}
</article>

<style>
  .message-user :global(.resend-button[hidden]) {
    display: none;
  }
  /* As Copy beside it (CopyMessage.svelte): the hit area reaches over the
     row's spacing, the glyph is a mask. */
  .message-user :global(.message-menu) {
    margin: -10px -10px -10px 0;
    color: var(--muted);
  }
  .message-user :global(.message-menu)::before {
    content: "";
    flex: none;
    width: var(--space-4);
    height: var(--space-4);
    background-color: currentColor;
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M3 10h4v4H3zM10 10h4v4h-4zM17 10h4v4h-4z'/%3E%3C/svg%3E")
      center / contain no-repeat;
  }
  @media (forced-colors: active) {
    .message-user :global(.message-menu)::before {
      forced-color-adjust: none;
      background-color: ButtonText;
    }
  }
</style>
