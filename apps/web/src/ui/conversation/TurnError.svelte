<script lang="ts">
  // A model turn that failed (a usage limit, a refusal, a provider error): what
  // went wrong in a few words, always in view, and omp's whole message under it
  // once opened. That message is foreign text (JSON, a provider's HTML page):
  // it is drawn as text, never as Markdown. Where the turn did nothing, Resend
  // under it sends its prompt again as a new message. A card as a notice's is,
  // so find in the conversation reads and opens it the same way. omp's own
  // errors and warnings are drawn so too, their text open (`words`).
  import { Button, type DateTimePreference } from "@mystravil/hardpoint";
  import { noticePreview } from "../../core/notice";
  import type { ResendOutcome } from "../../core/resend";
  import type { MessageEntry } from "../../core/transcript";
  import Glyph from "../shell/Glyph.svelte";
  import CopyMessage from "./CopyMessage.svelte";
  import MessageTime from "./MessageTime.svelte";
  import { ResendAttempt } from "./resend-attempt.svelte";
  import { type TranscriptLocks, resendBlocked } from "./session-view";
  import { GLYPH } from "./tool-card";

  interface Props {
    entry: MessageEntry;
    /** What went wrong, in a few words. */
    title: string;
    tone?: "danger" | "warn";
    /** The text is omp's own words to the reader: it starts open. */
    words?: boolean;
    locks: TranscriptLocks;
    timeShown: boolean;
    /** Settings > Appearance > Date and time. */
    timeFormat: DateTimePreference;
    /** What the user typed for the turn, which Resend sends again; undefined: no Resend. */
    prompt?: string | undefined;
    onResend(): Promise<ResendOutcome> | undefined;
    /** Bindable: the row's root element. */
    ref?: HTMLElement | undefined;
  }

  let {
    entry,
    title,
    tone = "danger",
    words = false,
    locks,
    timeShown,
    timeFormat,
    prompt,
    onResend,
    ref = $bindable(),
  }: Props = $props();

  /** How much of its prompt a Resend button is named by. */
  const NAME_MAX = 60;

  const attempt = new ResendAttempt();
  const blocked = $derived(resendBlocked(locks));
  /** Which prompt the button sends again: several may wait in a row. */
  const name = $derived.by(() => {
    const line = noticePreview(prompt ?? "");
    if (line === "") return "Resend the message above";
    return `Resend “${line.length > NAME_MAX ? `${line.slice(0, NAME_MAX)}…` : line}”`;
  });

  function resend(): void {
    if (blocked === undefined) attempt.run(onResend, () => prompt !== undefined);
  }
</script>

<div class={["turn-error", tone === "warn" && "is-warn", words && "is-words"]} bind:this={ref}>
  <details class="tool-card notice-card done" open={words}>
    <summary class="tool-summary">
      <Glyph d={GLYPH.alert} />
      <span class="tool-name">{title}</span>
      <MessageTime at={entry.at} format={timeFormat} shown={timeShown} />
      <Glyph d={GLYPH.chevron} />
    </summary>
    <div class="text turn-error-body">
      <pre>{entry.text}</pre>
      <CopyMessage text={entry.text} hidden={false} />
    </div>
  </details>
  {#if prompt !== undefined}
    <div class="turn-error-actions">
      <Button
        variant="tertiary"
        type="button"
        class="resend-button"
        disabled={attempt.sending || blocked !== undefined}
        title={blocked === undefined ? undefined : `Resend once it can go: ${blocked}`}
        aria-label={attempt.sending ? undefined : blocked === undefined ? name : `${name}. ${blocked}`}
        onclick={resend}>{attempt.sending ? "Sending…" : "Resend"}</Button
      >
      <p class="resend-note" role="status" hidden={attempt.note === ""}>{attempt.note}</p>
      <!-- A phone has no tooltip: the reason a disabled Resend waits is also said here. -->
      <p class="resend-note" hidden={attempt.sending || blocked === undefined}>
        {blocked === undefined ? "" : `Resend is waiting. ${blocked}`}
      </p>
    </div>
  {/if}
</div>

<style>
  .turn-error {
    --tone: var(--danger);
    position: relative;
    margin: calc(10px * var(--density)) 0 calc(32px * var(--density));
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .turn-error.is-warn {
    --tone: var(--warn);
  }
  /* As a failed call's card: a red icon and a red bar, here beside all of it. */
  .turn-error::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 2px;
    background: var(--tone);
  }
  .tool-card {
    margin: 0;
    border: 0;
    background: none;
  }
  .tool-summary > :global(.icon:first-child) {
    flex: none;
    color: var(--tone);
  }
  /* What went wrong is the row: it wraps and is never cut off. */
  .tool-name {
    flex: 1;
    margin: 0;
    overflow: visible;
    overflow-wrap: anywhere;
    white-space: normal;
    color: var(--tone);
  }
  .turn-error-body {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 15px 14px;
    border-top: 1px solid var(--border);
  }
  pre {
    flex: 1;
    min-width: 0;
    margin: 0;
    color: var(--text);
    font-family: var(--mono);
    font-size: calc(var(--chat-text-size, 16px) - 2px);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 2;
  }
  .is-words pre {
    font-family: var(--sans);
    font-size: var(--chat-text-size, 16px);
  }
  /* Resend's label and its notes stand under the headline, past the icon. */
  .turn-error-actions {
    padding: 0 13px 4px 40px;
  }
  .turn-error-actions :global(.resend-button) {
    margin-left: calc(-1px - var(--space-3));
  }
  .resend-note {
    margin: 0 0 8px;
  }
  .turn-error-actions :global(.resend-button:not(:disabled)) {
    color: var(--text);
  }
</style>
