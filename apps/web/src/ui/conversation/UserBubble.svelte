<script lang="ts">
  // A prompt the reader sent: its text as typed, its photos, Copy, and while
  // it was not delivered, Resend in its role line. While it waits, the role
  // line says for what: the connection (this phone holds it for the link),
  // or omp (steering in, or queued behind the running turn). Its "not
  // delivered" label resends too, with the same state. The outcome of a
  // resend that sent nothing is said under the bubble once the app reports it.
  // Discard, beside Resend, takes a bubble the reader no longer wants away; it
  // stays where Resend cannot go (the session ended, its machine offline).
  // A request a `/btw` side answer passed to the session is drawn as omp draws
  // it: labelled "btw → main", its text as Markdown (a model wrote it).
  import { Button, type DateTimePreference } from "@mystravil/hardpoint";
  import { BTW_INJECT_KIND } from "@omp-remote/protocol";
  import { flushSync, untrack } from "svelte";
  import type { ResendOutcome } from "../../core/resend";
  import type { MessageEntry } from "../../core/transcript";
  import { canCopy } from "../copy";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import CopyMessage from "./CopyMessage.svelte";
  import Markdown from "./Markdown.svelte";
  import Media from "./Media.svelte";
  import MessageTime from "./MessageTime.svelte";
  import { RESEND_NOTES, type TranscriptLocks, promptStatus } from "./session-view";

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
    onOverlay: OverlayOpener;
    /** Bindable: the bubble's `article` element. */
    ref?: HTMLElement | undefined;
  }

  let { entry, locks, timestamps, timeFormat, onResend, onDiscard, onOverlay, ref = $bindable() }: Props = $props();

  /** A `/btw` request, never a phone prompt: it has no send status. */
  const btw = $derived(entry.msgKind === BTW_INJECT_KIND);
  const label = $derived(btw ? "btw → main" : promptStatus(entry, locks.held));
  const streaming = $derived(entry.streaming && !locks.ended);
  /** The prompt's `clientId` while it is not delivered. */
  const clientId = $derived(entry.failed === true ? entry.clientId : undefined);
  /** Offered: not delivered, a resend handler, and the session not ended. */
  const shown = $derived(clientId !== undefined && locks.resendable && !locks.ended);
  /** Why a resend cannot go now (machine offline, session unreachable). */
  const blocked = $derived(
    locks.unreachable ? "This session is not reachable." : locks.offline ? "Its machine is offline." : undefined,
  );
  // Resend and its notes, once first offered, stay (hidden while not offered).
  let offered = false;
  const made = $derived.by(() => {
    if (shown) offered = true;
    return offered;
  });
  /** A resend is in flight: one per bubble at a time. */
  let sending = $state(false);
  /** What became of the last resend that failed; hidden while empty. */
  let note = $state("");
  const disabled = $derived(sending || blocked !== undefined);
  const timeShown = $derived(timestamps && entry.at !== undefined);

  // A word about the last attempt holds only while it is still not delivered.
  $effect.pre(() => {
    if (clientId !== undefined) return;
    untrack(() => {
      note = "";
    });
  });

  /** Send it again, one attempt at a time; the outcome is drawn only once the app reports it. */
  function resend(): void {
    const id = clientId;
    if (!shown || sending || blocked !== undefined || id === undefined) return;
    const attempt = onResend(id);
    if (attempt === undefined) return;
    sending = true;
    note = "";
    flushSync();
    void attempt
      .then(
        (outcome) => RESEND_NOTES[outcome],
        () => RESEND_NOTES["not-taken"],
      )
      .then((said) => {
        sending = false;
        // A bubble delivered meanwhile needs no word about the attempt.
        if (clientId !== undefined) note = said;
        flushSync();
      });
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
  <div class="role" hidden={!timeShown && label === "" && !(canCopy() && !streaming && entry.text !== "")}>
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
          onclick={resend}>{sending ? "Sending…" : "Resend"}</Button
        >
      {/if}
      {#if clientId !== undefined && onDiscard !== undefined}
        <Button
          variant="tertiary"
          type="button"
          class="discard-button"
          disabled={sending}
          aria-label="Discard message"
          onclick={() => onDiscard(clientId)}>Discard</Button
        >
      {/if}
      <MessageTime at={entry.at} format={timeFormat} shown={timeShown} />
      <CopyMessage text={entry.text} hidden={streaming || entry.text === ""} />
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
    <p class="resend-note" role="status" hidden={!shown || note === ""}>{note}</p>
    <!-- A phone has no tooltip: the reason a disabled Resend waits is also said here. -->
    <p class="resend-note resend-blocked" hidden={!(shown && !sending && blocked !== undefined)}>
      {shown && !sending && blocked !== undefined ? `Resend is waiting. ${blocked}` : ""}
    </p>
  {/if}
</article>

<style>
  .message-user :global(.resend-button[hidden]) {
    display: none;
  }
</style>
