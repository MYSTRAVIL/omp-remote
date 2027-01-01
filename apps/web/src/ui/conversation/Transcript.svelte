<script lang="ts">
  // The drawn window of a session's entries; the contract is in
  // session-view.ts (TranscriptProps). Entries are keyed by their identity,
  // so a streamed update redraws only the entry it changed. A row that just
  // came in fades in where it lands (see `Arrivals`).
  import { Button } from "@mystravil/hardpoint";
  import { enter } from "@mystravil/hardpoint/motion";
  import { untrack } from "svelte";
  import { typedText } from "../../core/turn-errors";
  import { timeFormatReader } from "../date-time";
  import { tracker } from "../tracker.svelte";
  import Entry from "./Entry.svelte";
  import ToolGroup from "./ToolGroup.svelte";
  import { Arrivals } from "./arrivals";
  import { groupKey } from "./card-states.svelte";
  import type { TranscriptProps, TranscriptRow } from "./session-view";
  import { type ToolRun, groupOpens, transcriptItems } from "./tool-runs";

  let {
    rows,
    earlier,
    older,
    locks,
    returning = false,
    known = false,
    loadingLine = false,
    chat,
    appearance,
    cards,
    onEarlier,
    onOlder,
    onResend,
    onDiscard,
    failedTurns,
    onResendTurn,
    onMessageMenu,
    rewinding,
    notRewound,
    onFetchOutput,
    embeds,
    notes,
    sessionId,
    onOverlay,
  }: TranscriptProps = $props();

  const trackChat = $derived(tracker(chat));
  const prefs = $derived.by(() => {
    trackChat();
    return {
      textSize: chat.textSize,
      timestamps: chat.timestamps,
      thinkingExpanded: chat.thinkingExpanded,
      toolOutputExpanded: chat.toolOutputExpanded,
      groupMin: chat.toolGroupMin,
    };
  });
  /** Its own read, so a theme change never regroups the rows. */
  const timeFormat = $derived(timeFormatReader(appearance));

  /** The runs drawn last, by key. */
  let runs = new Map<string, ToolRun>();
  const arrivals = new Arrivals();

  /** Rows on their own and runs under a group line (see `transcriptItems`),
   *  and the keys of the rows that just arrived. Taken with the items, so
   *  the first draw counts with no row in it, and an entry drawn again in
   *  another place (a run folding under its line) never arrives twice. */
  const drawn = $derived.by(() => {
    const next = transcriptItems(rows, prefs.groupMin, runs);
    runs = next.runs;
    // `loading` and `returning` alone draw no row.
    const arrived = arrivals.next(rows, untrack(() => locks.loading || returning));
    return { items: next.items, arrived };
  });

  /** Each group's `details`, by its key. */
  const groups = new Map<string, HTMLDetailsElement>();

  /** Binds a group's `details`; a group whose rows all just arrived (a run
   *  and the message that ends it in one draw) fades in as one, as its closed
   *  rows would show nothing. */
  function bindGroup(key: string, rows: readonly TranscriptRow[], node: HTMLDetailsElement | undefined): void {
    if (!node) {
      groups.delete(key);
      return;
    }
    const first = !groups.has(key);
    groups.set(key, node);
    if (first && untrack(() => rows.every((row) => drawn.arrived.has(row.key)))) enter(node, "arrive");
  }

  /** What an empty transcript says. Only a transcript the store knows
   *  invites a message; one still on its way shows nothing, then, once its
   *  wait has lasted while its machine sends history, that it loads. That
   *  line holds a moment after the wait ends (`loadingLine`), so a session
   *  found empty just after it showed does not flash it. */
  const empty = $derived.by(() => {
    if (locks.unreachable) return { title: "Not reachable.", copy: "Restart this omp session to reconnect." };
    if (locks.ended) return { title: "This session has ended.", copy: "No transcript was received in this browser." };
    if (loadingLine)
      return { title: "Loading conversation…", copy: "Syncing this session's history from its machine." };
    if (known)
      return {
        title: "Ready when you are.",
        copy: "Send a message to start working in this session. New activity will appear here.",
      };
    return undefined;
  });
</script>

{#snippet entry(row: TranscriptRow)}
  {@const failed = row.entry.kind === "message" ? failedTurns?.get(row.entry.msgId) : undefined}
  <Entry
    key={row.key}
    entry={row.entry}
    arriving={drawn.arrived.has(row.key)}
    {locks}
    timestamps={prefs.timestamps}
    timeFormat={timeFormat()}
    thinkingExpanded={prefs.thinkingExpanded}
    toolOutputExpanded={prefs.toolOutputExpanded}
    {cards}
    {onResend}
    {onDiscard}
    turnPrompt={failed && typedText(failed)}
    {onResendTurn}
    {onMessageMenu}
    {rewinding}
    {notRewound}
    {onFetchOutput}
    {embeds}
    {notes}
    {sessionId}
    {onOverlay}
  />
{/snippet}

<div class="transcript" class:text-small={prefs.textSize === "small"} class:text-large={prefs.textSize === "large"}>
  {#if earlier > 0}
    <Button variant="tertiary" type="button" class="transcript-earlier" onclick={onEarlier}
      >Show earlier · {earlier.toLocaleString()} more</Button
    >
  {:else if older !== undefined}
    <!-- Only once all held here is drawn: the host's older rows come next. -->
    <Button variant="tertiary" type="button" class="transcript-older" disabled={older === "loading"} onclick={onOlder}
      >{older === "loading" ? "Loading…" : "Load earlier messages"}</Button
    >
  {/if}
  {#each drawn.items as item (item.key)}
    {#if "tools" in item}
      {@const key = groupKey(item.key)}
      <!-- Closed until the reader opens it, unless it holds a card they opened;
           its state outlives a redraw. -->
      <ToolGroup
        tools={item.tools}
        bind:open={
          () => (cards.known(key) ? cards.isOpen(key) : groupOpens(item, cards)), (open) => cards.setOpen(key, open)
        }
        bind:ref={() => groups.get(key), (node) => bindGroup(key, item.rows, node)}
        onToggle={() => cards.toggled(key, groups.get(key))}
      >
        {#each item.rows as row (row.key)}{@render entry(row)}{/each}
      </ToolGroup>
    {:else}
      {@render entry(item)}
    {/if}
  {/each}
  {#if rows.length === 0 && empty !== undefined}
    <div class="transcript-empty">
      <span class="eyebrow">Conversation</span>
      <h2 class="empty-title">{empty.title}</h2>
      <p class="empty-copy">{empty.copy}</p>
    </div>
  {/if}
</div>
