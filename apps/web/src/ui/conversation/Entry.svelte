<script lang="ts">
  // One transcript entry: a prompt (UserBubble), a reply or another role's
  // message, a failed turn or an error or warning of omp's own (TurnError), a
  // host notice (collapsed to its label and first line), a tool card or a
  // thinking row. Cards open as the chat preferences say (a tool card also
  // for its images) until the reader toggles
  // one: their choice is never redrawn over. A card's open state lives in
  // `cards`, by its key, so a card drawn again (moved into a group) opens as
  // it was. An entry that just came in fades in where it lands, once
  // (`arriving`).
  import type { DateTimePreference } from "@mystravil/hardpoint";
  import { enter } from "@mystravil/hardpoint/motion";
  import { turnErrorTitle } from "@omp-remote/protocol";
  import { untrack } from "svelte";
  import { noticeLabel, noticePreview, ompNoticeTone, unwrapNotice, withoutResultHeadline } from "../../core/notice";
  import type { ResendOutcome } from "../../core/resend";
  import type { TranscriptEntry } from "../../core/transcript";
  import { isTurnError } from "../../core/turn-errors";
  import { canCopy } from "../copy";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import CopyMessage from "./CopyMessage.svelte";
  import Markdown from "./Markdown.svelte";
  import Media from "./Media.svelte";
  import MessageTime from "./MessageTime.svelte";
  import Thinking from "./Thinking.svelte";
  import ToolCard from "./ToolCard.svelte";
  import TurnError from "./TurnError.svelte";
  import UserBubble from "./UserBubble.svelte";
  import type { CardStates } from "./card-states.svelte";
  import type { TranscriptLocks, TranscriptProps } from "./session-view";
  import { GLYPH } from "./tool-card";

  interface Props {
    /** The entry's key in the transcript (`entryKey`). */
    key: string;
    /** The entry; a new object whenever it changed, the same one while not. */
    entry: TranscriptEntry;
    /** It just came in (`Arrivals`): it fades in where it lands. Read once,
     *  as the entry is drawn: a later change never fades it. */
    arriving?: boolean;
    locks: TranscriptLocks;
    timestamps: boolean;
    /** Settings > Appearance > Date and time. */
    timeFormat: DateTimePreference;
    thinkingExpanded: boolean;
    toolOutputExpanded: boolean;
    cards: CardStates;
    onResend(clientId: string): Promise<ResendOutcome> | undefined;
    onDiscard?: ((clientId: string) => void) | undefined;
    /** On a failed turn's row: the prompt its Resend sends again, as typed. */
    turnPrompt?: string | undefined;
    onResendTurn?: TranscriptProps["onResendTurn"];
    /** The user messages' menu and what a rewind says on them. */
    onMessageMenu?: TranscriptProps["onMessageMenu"];
    rewinding?: string | undefined;
    notRewound?: string | undefined;
    onFetchOutput(callId: string): void;
    embeds?: TranscriptProps["embeds"];
    notes?: TranscriptProps["notes"];
    sessionId?: TranscriptProps["sessionId"];
    onOverlay: OverlayOpener;
  }

  let {
    key,
    entry,
    arriving = false,
    locks,
    timestamps,
    timeFormat,
    thinkingExpanded,
    toolOutputExpanded,
    cards,
    onResend,
    onDiscard,
    turnPrompt,
    onResendTurn,
    onMessageMenu,
    rewinding,
    notRewound,
    onFetchOutput,
    embeds,
    notes,
    sessionId,
    onOverlay,
  }: Props = $props();

  const media = $derived(entry.media ?? []);
  /** Where this message's embeds get their files: a finished reply's only, as
   *  a tag still being written may name another file. */
  const files = $derived(
    embeds && sessionId !== undefined && entry.kind === "message" && !entry.streaming
      ? { loads: embeds, notes, sessionId, msgId: entry.msgId }
      : undefined,
  );
  const card = $derived(entry.kind === "tool" ? "tool" : entry.role === "thinking" ? "thinking" : undefined);
  /** A card's `details`, once drawn. */
  let node = $state<HTMLDetailsElement>();
  /** Whether a card opens: the chat preferences, and a tool card's images. */
  const preferred = $derived(card === "thinking" ? thinkingExpanded : toolOutputExpanded || media.length > 0);
  // A new card opens as preferred; one drawn before keeps its state, and a
  // preference change reaches every card the reader has not toggled.
  let first = true;
  $effect.pre(() => {
    const want = preferred;
    untrack(() => {
      if (!card) return;
      if (first ? !cards.known(key) : !cards.touched(key)) cards.setOpen(key, want);
      first = false;
    });
  });

  /** The root of a bubble (`article`) or a failed turn's row, once drawn. */
  let root: HTMLElement | undefined;

  /** Still to fade in: once, on the first root drawn (a root drawn again, or
   *  another one for a changed role, does not fade). */
  let arrives = untrack(() => arriving);
  function landed(root: Element | null | undefined): void {
    if (!arrives || !root) return;
    arrives = false;
    enter(root, "arrive");
  }

  function bindNode(next: HTMLDetailsElement | undefined): void {
    node = next;
    if (next) cards.place(key, next);
    landed(next);
  }

  function bindRoot(next: HTMLElement | undefined): void {
    root = next;
    landed(next);
  }

  const streaming = $derived(entry.kind === "message" && entry.streaming && !locks.ended);
  /** The role line's words: a role other than the reader's and the model's,
   *  a notice's kind, and while a prompt waits or failed, what became of it. */
  const label = $derived.by(() => {
    if (entry.kind !== "message") return "";
    const base =
      entry.role === "user" || entry.role === "assistant"
        ? ""
        : entry.role === "system"
          ? noticeLabel(entry.msgKind, entry.outcome)
          : entry.role;
    const pending = entry.pending
      ? entry.pending === "steer"
        ? "steering in…"
        : "queued…"
      : entry.failed
        ? "not delivered"
        : "";
    return base && pending ? `${base} · ${pending}` : pending || base;
  });
  const timeShown = $derived(timestamps && entry.kind === "message" && entry.at !== undefined);
  const notice = $derived.by(() => {
    if (entry.kind !== "message" || entry.role !== "system") return "";
    const text = unwrapNotice(entry.text);
    return entry.outcome === undefined ? text : withoutResultHeadline(text);
  });
  /** On a message of omp's own to the reader: it shows without a tap. */
  const ompTone = $derived(entry.kind === "message" && entry.role === "system" ? ompNoticeTone(entry.msgKind) : undefined);
</script>

<!-- A picture the text names stands in the text (Markdown.svelte). -->
{#snippet images()}
  {@const below = media.filter((m) => m.src === undefined)}
  <div class="message-media">
    {#if below.length > 0}<Media entries={below} {onOverlay} />{/if}
  </div>
{/snippet}

{#if entry.kind === "tool"}
  <ToolCard
    {entry}
    bind:open={() => cards.isOpen(key), (open) => cards.setOpen(key, open)}
    bind:ref={() => node, bindNode}
    onToggle={() => cards.toggled(key, node)}
    onFetchOutput={() => onFetchOutput(entry.callId)}
    media={images}
  />
{:else if entry.role === "thinking"}
  <Thinking
    {entry}
    ended={locks.ended}
    {timestamps}
    {timeFormat}
    bind:open={() => cards.isOpen(key), (open) => cards.setOpen(key, open)}
    bind:ref={() => node, bindNode}
    onToggle={() => cards.toggled(key, node)}
    {onOverlay}
    media={images}
  />
{:else if entry.role === "user"}
  <UserBubble
    {entry}
    {locks}
    {timestamps}
    {timeFormat}
    {onResend}
    {onDiscard}
    onMenu={onMessageMenu}
    {rewinding}
    {notRewound}
    {onOverlay}
    bind:ref={() => root, bindRoot}
  />
{:else if isTurnError(entry) || ompTone !== undefined}
  <TurnError
    {entry}
    title={ompTone === undefined ? turnErrorTitle(entry.text) : label}
    tone={ompTone ?? "danger"}
    words={ompTone !== undefined}
    {locks}
    {timeShown}
    {timeFormat}
    prompt={turnPrompt}
    onResend={() => onResendTurn?.(entry.msgId)}
    bind:ref={() => root, bindRoot}
  />
{:else if entry.role === "system"}
  <!-- A host notice (a background result, a reminder): collapsed to its label
       and first line; it opens only when the reader asks. -->
  <details
    class={["tool-card notice-card", !streaming && "done", entry.outcome !== undefined && "has-outcome", entry.outcome]}
    {@attach landed}
  >
    <summary class="tool-summary">
      <Glyph d="m12 3 9 9-9 9-9-9zM12 11v5M12 8v.01" />
      <span class="tool-name">{label}</span>
      <span class="tool-detail">{noticePreview(notice)}</span>
      <MessageTime at={entry.at} format={timeFormat} shown={timeShown} />
      <Glyph d={GLYPH.chevron} />
    </summary>
    <!-- Markdown, styled by Hardpoint's prose rules like a message's. -->
    <div class="text notice-body hp-prose"><Markdown text={notice} {onOverlay} /></div>
    {@render images()}
  </details>
{:else}
  {@const known = entry.role === "assistant"}
  {@const copyable = canCopy()}
  <article
    class="message {known ? 'message-assistant' : 'message-other'}"
    class:streaming
    class:pending={entry.pending !== undefined}
    class:failed={entry.failed === true}
    {@attach landed}
  >
    <div class="role" hidden={!timeShown && label === "" && !(known && copyable && (streaming || entry.text !== ""))}>
      <span class="role-label">{label}</span>
      <MessageTime at={entry.at} format={timeFormat} shown={timeShown} />
      {#if known}<CopyMessage text={entry.text} hidden={entry.text === ""} reserved={streaming} />{/if}
    </div>
    <!-- .hp-prose: Hardpoint's prose rules, with no --measure cap. -->
    <div class="text hp-prose"><Markdown text={entry.text} {media} {files} {onOverlay} /></div>
    {@render images()}
  </article>
{/if}

<style>
  /* How a background job ended is never cut off: its preview gives way. */
  .notice-card.has-outcome .tool-name {
    flex: none;
    max-width: calc(100% - 71px);
    overflow: visible;
    white-space: normal;
  }
  /* A background job that failed: as a failed call's card. */
  .notice-card.failed .tool-summary {
    box-shadow: inset 2px 0 0 var(--danger);
  }
  .notice-card.failed .tool-name,
  .notice-card.failed .tool-summary > :global(.icon:first-child) {
    color: var(--danger);
  }
</style>
