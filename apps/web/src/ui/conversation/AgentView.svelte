<script lang="ts">
  // A subagent's transcript in its session's place: it covers the session
  // pane (the rail stays beside it from 900px; a phone shows it full screen)
  // with a header like the session's and its rows in a feed drawn as the
  // session's are. It lands on the newest row and follows new rows by the
  // session's rules (core/scroll-follow.ts). While it shows and the subagent
  // works, its newest rows are fetched again as it moves, at most once every
  // 3 s. Back, Escape and the back gesture return to the session. Where its
  // machine takes `agentChat`, a message bar under the feed (AgentChatBar)
  // sends the subagent a message, which steers into its turn; this phone's
  // messages show after the fetched rows as the session's own prompts do,
  // until the fetched rows hold them. Nothing here stops an agent.
  import { Button, delayed } from "@mystravil/hardpoint";
  import { pane } from "@mystravil/hardpoint/motion";
  import type { AgentRow } from "@omp-remote/protocol";
  import { untrack } from "svelte";
  import { type AgentTranscriptView, fetchDelay } from "../../core/agent-transcripts";
  import type { ChatPreferences } from "../../core/chat-preferences";
  import {
    type FollowEvent,
    type FollowState,
    type ScrollMetrics,
    initialFollowState,
    keepsPinned,
    nextFollow,
  } from "../../core/scroll-follow";
  import type { AgentChat } from "../../core/transcript";
  import { timeFormatReader } from "../date-time";
  import type { ControlHandlers } from "../handlers";
  import { agentActivityText } from "../session-status";
  import { tracker } from "../tracker.svelte";
  import AgentChatBar from "./AgentChatBar.svelte";
  import Transcript from "./Transcript.svelte";
  import type { AgentViewState } from "./agent-view.svelte";
  import { CardStates } from "./card-states.svelte";
  import { watchFollowFeed } from "./feed-follow";
  import { agentStatusText, elapsedText } from "./running-work";
  import type { TranscriptLocks } from "./session-view";
  import { TranscriptRows } from "./transcript-rows";

  interface Props {
    /** Its open state and history entry: Back closes it. */
    agentView: AgentViewState;
    sessionId: string;
    /** The subagent as the session lists it now; undefined once it left the list. */
    agent: AgentRow | undefined;
    /** Its rows as fetched so far. */
    fetched: AgentTranscriptView | undefined;
    /** What this phone sent it: the echoes and why the last one failed. */
    agentChat: AgentChat | undefined;
    /** The message bar shows: the machine takes `agentChat`, and this is a subagent. */
    canChat: boolean;
    /** The session's: ended, unreachable or offline locks the bar, and `held`
     *  names the echoes that wait for the link. */
    locks: TranscriptLocks;
    /** Why the session's composer cannot send now (its machine is offline). */
    refusal: string | undefined;
    readonly chat: ChatPreferences;
    handlers: ControlHandlers;
  }

  let { agentView, sessionId, agent, fetched, agentChat, canChat, locks: sessionLocks, refusal, chat, handlers }: Props =
    $props();

  const titleId = $props.id();
  let heading = $state<HTMLElement>();
  let feed = $state<HTMLDivElement>();
  /** The feed's scrollbar gutter, which the conversation column's right inset gives back (styles/app.css). */
  let feedGutter = $state(0);

  const drawn = new TranscriptRows();
  /** The fetched rows, then this phone's messages not in them yet. */
  const rows = $derived(drawn.rows([...(fetched?.transcript?.entries ?? []), ...(agentChat?.echoes ?? [])]));
  /** Rows the host sent: until one came, the view says why there are none. */
  const fetchedCount = $derived(fetched?.transcript?.entries.length ?? 0);
  /** No row came and the host has not answered: the view is waiting for them. */
  const loadingWanted = $derived(fetchedCount === 0 && (fetched === undefined || fetched.status === "loading"));
  /** "Loading the transcript…" shows once the wait has lasted past Hardpoint's
   *  skeleton delay, so a fast answer never flashes it, and stays the skeleton
   *  hold. Rows that arrive replace it at once; a confirmed empty answer waits
   *  out the hold, so the line never flips to "No rows yet." within it. Timed
   *  on the handlers' clock, as the session feed's is. */
  const loadingLine = delayed(() => loadingWanted, {
    schedule: untrack(() => handlers.schedule),
    now: untrack(() => handlers.now),
  });
  const cards = new CardStates(() => {});
  /** The session's locks for this phone's echoes: nothing here resends, and
   *  a subagent's rows never wait on the session's history. */
  const locks = $derived<TranscriptLocks>({ ...sessionLocks, resendable: false, loading: false });

  // The run time ticks once a second while the subagent runs.
  let now = $state(Date.now());
  const running = $derived(agent?.status === "running");
  $effect(() => {
    if (!running) return;
    now = Date.now();
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });
  const timeFormat = $derived(timeFormatReader(handlers.appearance));
  const failed = $derived(!running && agent?.outcome === "failed");
  const status = $derived.by(() => {
    if (agent === undefined) return "";
    const type = agent.type ? `${agent.type} · ` : "";
    const end = agent.status === "running" ? now : agent.lastActivity;
    const activity = agentActivityText(agent, timeFormat(), now);
    return `${type}${agentStatusText(agent)} · ${elapsedText(end - agent.createdAt)}${activity ? ` · ${activity}` : ""}`;
  });

  // Its rows: fetched as it opens, and again as it moves.
  $effect(() => {
    const shown = agent;
    const fetch = handlers.onAgentTranscriptFetch;
    if (shown === undefined || fetch === undefined) return;
    const delay = fetchDelay(fetched, shown.lastActivity, Date.now());
    if (delay === undefined) return;
    const timer = setTimeout(() => fetch(sessionId, shown.id, shown.lastActivity), delay);
    return () => clearTimeout(timer);
  });

  function retry(): void {
    if (agent !== undefined) handlers.onAgentTranscriptFetch?.(sessionId, agent.id, agent.lastActivity);
  }

  // The view takes focus as it opens, on its title, so a screen reader says
  // which subagent shows.
  $effect(() => {
    heading?.focus({ preventScroll: true });
  });

  // ---- Following the newest row, as the session's feed does ----------------

  let follow: FollowState = nextFollow(
    nextFollow(initialFollowState, { kind: "autoScroll", on: untrack(() => chat.autoScroll) }),
    { kind: "open" },
  );

  function metrics(): ScrollMetrics {
    return {
      scrollTop: feed?.scrollTop ?? 0,
      scrollHeight: feed?.scrollHeight ?? 0,
      clientHeight: feed?.clientHeight ?? 0,
    };
  }

  function apply(event: FollowEvent): void {
    follow = nextFollow(follow, event);
  }

  /** After rows or sizes changed: keep a landing or following reader at the
   *  newest row (`keepsPinned`). */
  function settle(): void {
    if (!feed) return;
    if (keepsPinned(follow, metrics())) {
      feed.scrollTop = feed.scrollHeight;
      apply({ kind: "programmatic", metrics: metrics() });
    }
    apply({ kind: "content", metrics: metrics() });
  }

  const trackChat = $derived(tracker(chat));
  $effect(() => {
    trackChat();
    const on = chat.autoScroll;
    untrack(() => {
      apply({ kind: "autoScroll", on });
      settle();
    });
  });

  $effect(() => {
    void rows;
    untrack(settle);
  });

  /** The feed's listeners and size watch, as the session's feed has them. */
  function watchFeed(node: HTMLDivElement): () => void {
    return watchFollowFeed(node, {
      apply,
      metrics,
      settle,
      onGutter: (px) => {
        feedGutter = px;
      },
      onScroll: () => apply({ kind: "scroll", metrics: metrics() }),
    });
  }

  function keydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    agentView.close();
  }
</script>

{#snippet glyph(path: string)}
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"><path d={path} /></svg
  >
{/snippet}

<!-- Escape from anywhere inside returns to the session, as a dialog's would.
     It comes in over the session from the right and leaves the same way. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="agent-view" aria-labelledby={titleId} onkeydown={keydown} in:pane out:pane>
  <header class="session-header">
    <Button icon variant="tertiary" aria-label="Back to session" title="Back to session" onclick={() => agentView.close()}>
      {@render glyph("m14 5-7 7 7 7")}
    </Button>
    <div class="heading">
      <p class={["status hp-mono", failed && "is-failed"]}>{status}</p>
      <h1 id={titleId} class="title hp-page-title" tabindex="-1" bind:this={heading}>{agent?.name ?? "Subagent"}</h1>
    </div>
  </header>
  <!-- The feed takes focus, so a keyboard can scroll it. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={feed}
    class="feed"
    tabindex="0"
    role="region"
    aria-label="Subagent transcript"
    style:--feed-gutter="{feedGutter}px"
    aria-busy={fetched?.asked !== undefined ? "true" : "false"}
    {@attach watchFeed}
  >
    <div class={["conversation-column", !canChat && "pads-safe-area"]}>
      {#if fetched?.status === "error"}
        <div class="agent-error" role="alert">
          <p class="agent-error-text">{fetched.error}</p>
          <Button variant="secondary" onclick={retry}>Retry</Button>
        </div>
      {/if}
      {#if fetched?.older}
        <p class="agent-note hp-caption">Earlier rows not shown.</p>
      {/if}
      {#if fetchedCount === 0}
        {#if loadingLine.current}
          <p class="agent-note" role="status">Loading the transcript…</p>
        {:else if fetched?.status === "ready"}
          <p class="agent-note">No rows yet.</p>
        {/if}
      {/if}
      {#if rows.length > 0}
        <Transcript
          {rows}
          earlier={0}
          older={undefined}
          {locks}
          {chat}
          appearance={handlers.appearance}
          {cards}
          onEarlier={() => {}}
          onOlder={() => {}}
          onResend={() => undefined}
          onFetchOutput={() => {}}
          onOverlay={(close) => handlers.onOverlay(close)}
        />
      {/if}
    </div>
  </div>
  {#if canChat && agent !== undefined}
    <AgentChatBar
      {sessionId}
      agentId={agent.id}
      name={agent.name}
      error={agentChat?.error}
      ended={sessionLocks.ended}
      unreachable={sessionLocks.unreachable}
      {refusal}
      loading={fetched === undefined || fetched.status === "loading"}
      onSend={(id, agentId, text) => handlers.onAgentChat?.(id, agentId, text) ?? Promise.resolve(false)}
    />
  {/if}
</section>

<style>
  /* Over the session it belongs to, in the same box: the content pane
     (WorkspaceShell.svelte) is its containing block. Header, feed and the
     message bar's box are the session's (styles/app.css): the bar is the
     last row, so the shell's height on the visual viewport (App.svelte)
     keeps it above a phone's keyboard as it keeps the session's composer. */
  .agent-view {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: grid;
    min-width: 0;
    min-height: 0;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr) auto;
    background: var(--canvas);
  }
  .heading {
    flex: 1;
    min-width: 0;
  }
  /* The status line where a session has its location, the name as its title. */
  .status {
    margin: 0 0 var(--space-1);
    color: var(--muted);
    font-size: var(--type-label);
    line-height: 1.5;
  }
  .status.is-failed {
    color: var(--danger);
  }
  .status,
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    margin: 0;
  }
  /* A session's conversation pads the safe area below it with its composer;
     without the message bar, the feed does. */
  .conversation-column.pads-safe-area {
    padding-bottom: calc(20px + env(safe-area-inset-bottom));
  }
  .agent-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
    margin-bottom: var(--space-4);
    padding: var(--space-2) var(--space-3);
    border-left: 2px solid var(--danger);
    background: var(--surface-hover);
  }
  .agent-error-text {
    flex: 1 1 200px;
    margin: 0;
  }
  .agent-note {
    margin: 0 0 var(--space-4);
    color: var(--muted);
  }
  @media (min-width: 900px) {
    .status {
      margin-bottom: 6px;
    }
  }
</style>
