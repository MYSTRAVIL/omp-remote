<script lang="ts">
  // An open session; the contract is in session-view.ts (SessionViewProps).
  //
  // Each new `data` is drawn in two steps. Before the DOM updates
  // (`$effect.pre`) the view notes where the reader is and picks the window of
  // entries to draw; after it (`$effect`) it keeps a pinned reader at the
  // bottom, a reader above it where they were (plus what landed above them),
  // and refreshes the search over the new text. Nothing here flushes inside
  // an effect: only event handlers flush, to measure what they changed.
  import { Button, Menu, MenuItem, delayed } from "@mystravil/hardpoint";
  import { turnErrorTitle } from "@omp-remote/protocol";
  import { flushSync, onDestroy, tick, untrack } from "svelte";
  import { decideSend } from "../../core/connection-state";
  import type { OverlayEntry } from "../../core/history-nav";
  import { noticeLabel, ompNoticeTone } from "../../core/notice";
  import type { ResendOutcome } from "../../core/resend";
  import { type Rewound, type SessionWork, rewindPending, stopsText } from "../../core/rewind";
  import {
    type FollowEvent,
    type FollowState,
    type ScrollMetrics,
    atBottom,
    initialFollowState,
    keepsPinned,
    nextFollow,
    pinsAsk,
    showsJump,
  } from "../../core/scroll-follow";
  import { sessionBusyFor, sessionOrb } from "../../core/session-activity";
  import { sessionGroup, withWorktree } from "../../core/session-tree";
  import { namedModel } from "../../core/store";
  import { type MessageEntry, type TranscriptEntry, hostRowKey, olderRows } from "../../core/transcript";
  import { earlierStart, entryKey, windowStart } from "../../core/transcript-window";
  import { failedTurnPrompts, isTurnError } from "../../core/turn-errors";
  import { timeFormatReader } from "../date-time";
  import ConfirmDialog from "../dialogs/ConfirmDialog.svelte";
  import { ConfirmQuestion } from "../dialogs/confirm-question.svelte";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import { cacheDetail, cacheLabel } from "../prompt-cache";
  import { sessionStatusText } from "../session-status";
  import SessionHeader from "../shell/SessionHeader.svelte";
  import { tracker } from "../tracker.svelte";
  import AgentView from "./AgentView.svelte";
  import Composer from "./Composer.svelte";
  import InteractionQueue from "./InteractionQueue.svelte";
  import JobsStrip from "./JobsStrip.svelte";
  import Orb from "./Orb.svelte";
  import SearchBar from "./SearchBar.svelte";
  import Transcript from "./Transcript.svelte";
  import TreeSheet from "./TreeSheet.svelte";
  import { AgentViewState } from "./agent-view.svelte";
  import { CardStates } from "./card-states.svelte";
  import { notSent } from "./composer";
  import { watchFollowFeed } from "./feed-follow";
  import { type ScrollAnchor, anchorShift, readAnchor } from "./scroll-anchor";
  import { type SearchMatch, TranscriptSearch, revealInScrollers } from "./search";
  import {
    NO_HELD_PROMPTS,
    type SessionViewData,
    type SessionViewProps,
    type TranscriptLocks,
    type TranscriptRow,
  } from "./session-view";
  import { TranscriptRows } from "./transcript-rows";

  let {
    sessionId,
    data,
    shown,
    handlers,
    connection,
    preferences,
    chat,
    drafts,
    asks,
    notes,
    recent,
  }: SessionViewProps = $props();
  const uid = $props.id();
  const titleId = `${uid}-title`;
  const searchId = `${uid}-search`;

  /** How much of a reply the live region says; the transcript holds the rest. */
  const ANNOUNCE_MAX = 400;

  let feed = $state<HTMLDivElement>();
  /** The feed's scrollbar gutter, which the conversation column's right inset gives back (styles/app.css). */
  let feedGutter = $state(0);
  let bottom = $state<HTMLDivElement>();
  let transcriptNode = $state<HTMLDivElement>();
  let header = $state<SessionHeader>();
  let composer = $state<Composer>();
  let queue = $state<InteractionQueue>();
  let searchBar = $state<SearchBar>();

  /** The session as last drawn; undefined until the first draw. */
  let current = $state.raw<SessionViewData>();
  /** Hidden until drawn, and again while another session shows. */
  let hidden = $state(true);
  /** This draw shows the view again after it was hidden: what came in
   *  meanwhile is history to the reader, not an arrival (see `Arrivals`). */
  let returning = $state(false);
  let rows = $state.raw<readonly TranscriptRow[]>([]);
  /** The failed turns that offer a Resend, read over the whole transcript
   *  once a draw: a prompt may wait behind "Show earlier". */
  let failedTurns = $state.raw<ReadonlyMap<string, MessageEntry>>();
  /** How many held entries wait behind "Show earlier". */
  let earlier = $state(0);
  let locks = $state.raw<TranscriptLocks>({
    ended: false,
    unreachable: false,
    offline: false,
    resendable: false,
    loading: false,
    held: NO_HELD_PROMPTS,
  });
  let announcement = $state("");
  /** Bumped by each draw of new data: the after-draw step follows it. */
  let drawn = $state(0);
  /** The drawn transcript is empty and not known while its machine sends history. */
  let lineWanted = $state(false);
  /** "Loading conversation…" shows: the wait has lasted past Hardpoint's
   *  skeleton delay, so a replay that lands sooner never flashes it; once
   *  shown it stays the skeleton hold. Timed on the handlers' clock as the
   *  view was made with it. */
  const loadingLine = delayed(() => lineWanted, {
    schedule: untrack(() => handlers.schedule),
    now: untrack(() => handlers.now),
  });

  // The drawn window (see `windowStart`).
  let entries: readonly TranscriptEntry[] = [];
  /** The oldest drawn entry's key. */
  let anchor: string | undefined;
  /** The index the window starts at; entries before it wait behind "Show earlier". */
  let start = 0;
  /** The keys drawn last. */
  let drawnKeys = new Set<string>();
  /** The drawn rows: an entry unchanged since the last draw keeps its row. */
  const drawnRows = new TranscriptRows();
  /** The key of the transcript's oldest entry at the last draw. */
  let oldestKey: string | undefined;
  /** What the after-draw step needs from before the DOM changed. */
  let before:
    | { scrollTop: number; scrollHeight: number; prepended: boolean; replaced: boolean; opened: boolean }
    | undefined;
  /** Assistant replies already said (or already there when the view opened or
   *  while the history was loading), by message id. */
  const announced = new Set<string>();
  let primed = false;
  /** The machine's id, once known: where the composer's text is saved. */
  let machineId = $state<string>();

  // Following the newest content.
  let follow: FollowState = nextFollow(initialFollowState, { kind: "autoScroll", on: untrack(() => chat.autoScroll) });
  let jumpShown = $state(false);
  let unseen = $state(false);
  /** The request the view lands on, from the top of its card: the first one
   *  waiting when the session opened, or that came with its history. One
   *  asked later, live, is new content like any other. */
  let landsOn: string | undefined;

  // Find in the conversation.
  const search = new TranscriptSearch();
  /** Each card's and group's open state; a reader's toggle also stops the
   *  search folding that card again. */
  const cards = new CardStates((node) => search.forget(node));
  let searchOpen = $state(false);
  let query = $state("");
  let searchCount = $state({ current: -1, count: 0 });
  /** The open search bar's history entry: back closes it. */
  let searchEntry: OverlayEntry | undefined;
  /** How long typing rests before the search runs. */
  const SEARCH_PAUSE_MS = 150;
  /** The query changed since the search last ran: the bar shows no count
   *  until it runs. */
  let searchStale = $state(false);
  /** Cancels the search the last keystroke scheduled. */
  let cancelSearch: (() => void) | undefined;
  onDestroy(() => cancelSearch?.());

  const endConfirm = new ConfirmQuestion((close) => handlers.onOverlay(close));
  /** Asks whether a resend whose attachments are gone sends its text alone.
   *  Every way out of the question but its action sends nothing. */
  const resendConfirm = new ConfirmQuestion((close) => handlers.onOverlay(close));
  /** A subagent's transcript over this session, opened from the agent tree. */
  const agentView = new AgentViewState((close) => handlers.onOverlay(close), agentViewClosed);
  const shownAgent = $derived(agentView.id);

  /** Focus left with the subagent's view (Back, Escape, the back gesture):
   *  the conversation takes it. Focus still inside the view counts as left:
   *  the view stays on screen, inert, while it moves out. A close that moved
   *  focus on (to the search field, the composer) leaves it there. */
  function agentViewClosed(): void {
    void tick().then(() => {
      const focused = document.activeElement;
      const lost = focused === null || focused === document.body || focused.closest(".agent-view") !== null;
      if (!hidden && lost) feed?.focus({ preventScroll: true });
    });
  }

  const session = $derived(current?.session);
  /** The icon of the project the session is listed under, if it has one. */
  const projectIcon = $derived(
    current?.machineId === undefined || session === undefined
      ? undefined
      : handlers.projectIcon?.(current.machineId, sessionGroup(withWorktree(session))),
  );
  // The store changes a transcript in place: a copy per draw makes what reads
  // it (the footer, the jobs, the title) read it again.
  const transcript = $derived(current ? { ...current.transcript } : undefined);
  const ended = $derived(transcript?.ended === true);
  /** A running session the host-agent cannot stream (its Collab host stopped). */
  const unreachable = $derived(session?.reachable === false);
  const pending = $derived(current?.pending ?? []);
  /** The queue keeps an answered card's place for the next part. */
  let holding = $state(false);
  /** Requests that wait on the user, counting a card that keeps its place
   *  for the next part: the session still asks meanwhile. */
  const waiting = $derived(pending.length > 0 ? pending.length : holding ? 1 : 0);
  /** The key of the transcript's newest entry: the queue's hold ends when it changes. */
  const newest = $derived.by(() => {
    const last = transcript?.entries.at(-1);
    return last && entryKey(last);
  });
  /** A turn is running: ending the session now stops it. */
  const active = $derived(!ended && transcript?.footer?.streaming === true);
  /** What the session's bridge handles (`SessionMeta.controls`); none for an older one. */
  const controls = $derived<ReadonlySet<string>>(new Set(session?.controls ?? []));
  /** What the session's machine's agent supports (`replayStart.features`); none while unknown. */
  const features = $derived<ReadonlySet<string>>(current?.features ?? new Set());
  /** Rename… names the session on its host, not on this device only. */
  const hostRename = $derived(controls.has("renameSession") && handlers.onHostRename !== undefined);
  /** Files dragged over the conversation: it shows an outline. */
  let dragDepth = $state(0);
  /** The wallpaper's orb: what the session does. None while it waits on the
   *  user, which its card or the composer's notice says, and while its last
   *  word is old: its machine is offline or dials it again. */
  const orb = $derived.by(() => {
    if (waiting > 0 || session?.relinking || current?.machineOffline) return null;
    const activity = sessionOrb(transcript, pending);
    return activity === "question" || activity === "approval" ? null : activity;
  });
  const timeFormat = $derived(timeFormatReader(handlers.appearance));
  /** The prompt cache the next message meets; none while a turn runs, which
   *  uses it, and for a session that takes no message. */
  const cache = $derived(ended || unreachable || active ? undefined : transcript?.footer?.promptCache);
  /** The time the cache's readouts are written for. */
  let cacheNow = $state(Date.now());
  $effect(() => {
    if (hidden || cache === undefined) return;
    cacheNow = Date.now();
    if (cache.state === "cold" || cache.expiresAt === undefined) return;
    const timer = setInterval(() => {
      cacheNow = Date.now();
    }, 10_000);
    return () => clearInterval(timer);
  });
  /** The session's catalog as last known; empty while it is on its way. */
  const catalog = $derived(current?.catalog.state === "ready" ? current.catalog.value : { models: [], roles: [] });
  /** The catalog is on its way, or the footer that says the model's effort
   *  when there is none (the store waits only for what can come): the chip
   *  shows its whole label at once or waits. */
  const catalogPending = $derived(current?.catalog.state === "pending");
  const composerModel = $derived.by(() => {
    if (catalogPending) return { label: "", provider: "", pending: true };
    const footer = transcript?.footer;
    // What the session reports: its footer, newer than its listing. A host
    // that knows them names the model's catalog id and display name.
    const reported = footer ?? session;
    const own = catalog.models.find((m) => m.id === catalog.currentId);
    // While the session has no catalog of its own, the models its machine
    // had when this device last heard name the model the session reports
    // (exactly, by its catalog id, when its host gave one), so a catalog that
    // comes later keeps the name shown.
    const cached =
      own === undefined && catalog.machineModels !== undefined
        ? namedModel(catalog.machineModels, reported?.modelId ?? reported?.model ?? "")
        : undefined;
    const label = own?.name ?? reported?.modelName ?? cached?.name ?? reported?.model ?? "";
    const effort = catalog.currentEffort ?? footer?.thinkingLevel;
    return {
      label: effort ? `${label} · ${effort}` : label,
      provider: own?.provider ?? cached?.provider ?? reported?.modelId?.split("/", 1)[0] ?? "",
      modelId: catalog.currentId,
      effort,
      pending: false,
    };
  });
  const refusal = $derived.by(() => {
    if (!current) return undefined;
    const send = decideSend({
      machine:
        current.machineLabel === undefined ? undefined : { label: current.machineLabel, offline: current.machineOffline },
    });
    return send.allowed ? undefined : send.notice;
  });
  const controlErrors = $derived(
    (transcript?.entries ?? [])
      .flatMap((entry) =>
        entry.kind === "message" && /^control-error:(setModel|setThinkingLevel|serviceTier|compact)/.test(entry.msgId)
          ? [`${entry.msgId}|${entry.text}`]
          : [],
      )
      .join("\n"),
  );
  /** Why the last Stop that did nothing did nothing, by its row in the transcript. */
  const stopError = $derived.by(() => {
    const row = transcript?.entries.findLast(
      (entry) => entry.kind === "message" && entry.msgId.startsWith("control-error:interrupt:"),
    );
    return row?.kind === "message" ? { id: row.msgId, text: row.text } : undefined;
  });

  // ---- Rewinding ---------------------------------------------------------------

  /** The session can move to another point of its tree now: its bridge and its
   *  machine's agent both do it, and both can be reached. */
  const canRewind = $derived(
    controls.has("rewind") &&
      features.has("rewind") &&
      handlers.rewind !== undefined &&
      !ended &&
      !unreachable &&
      current?.machineOffline !== true,
  );
  /** What a move stops: asked about first. */
  const work = $derived.by<SessionWork>(() => {
    const busy = sessionBusyFor(transcript);
    return {
      turn: active || busy === "retrying",
      compacting: busy === "compacting",
      jobs: transcript?.jobs?.running.length ?? 0,
      queued: transcript?.entries.filter((entry) => entry.kind === "message" && entry.pending !== undefined).length ?? 0,
    };
  });
  const rewind = $derived(transcript?.rewind);
  const rewindWaits = $derived(rewindPending(rewind));
  const rewindShown = delayed(() => rewindWaits, {
    schedule: untrack(() => handlers.schedule),
    now: untrack(() => handlers.now),
  });
  /** The message the session goes back to, or last failed to; undefined for a
   *  move from the tree, which says so itself. */
  const rewindRow = $derived(rewind !== undefined && "row" in rewind.target ? rewind.target.row : undefined);

  const treeDialog = new DialogState((close) => handlers.onOverlay(close));
  const messageMenu = new DialogState((close) => handlers.onOverlay(close));
  const rewindConfirm = new ConfirmQuestion((close) => handlers.onOverlay(close));
  /** The button the message menu opened from, and its message's row key. */
  let menuAnchor = $state<HTMLElement | null>(null);
  let menuRow = "";

  function openMessageMenu(row: string, anchor: HTMLElement): void {
    menuRow = row;
    menuAnchor = anchor;
    flushSync();
    messageMenu.show();
  }

  function closeRewinding(): void {
    treeDialog.close();
    messageMenu.close();
    rewindConfirm.close();
  }
  $effect(() => {
    if (!canRewind) untrack(closeRewinding);
  });

  /** Go back to before the user message of `row`: at once when nothing runs. */
  async function rewindTo(row: string): Promise<void> {
    const stops = stopsText(work);
    if (stops !== "" && !(await rewindConfirm.ask(stops))) return;
    if (canRewind) await handlers.rewind?.onRewind(sessionId, { row }, { stop: stops !== "", summarize: false });
  }

  // Said once each: that a rewind from a message is under way, and why it failed.
  $effect(() => {
    if (rewindRow === undefined) return;
    const said = rewindShown.current ? "Rewinding…" : rewind?.status === "failed" ? `Not rewound. ${rewind.error}` : "";
    if (said !== "")
      untrack(() => {
        announcement = said;
      });
  });

  /** The last move taken in: a redraw before the store lets it go repeats nothing. */
  let takenRewind: string | undefined;
  /** The session moved as this phone asked: the message it went back to goes
   *  into the message box, and the view lands on the newest entry, as it does
   *  on opening. In a Collab session the rows may still follow. */
  function takeRewound({ clientId, draft }: Rewound): void {
    if (clientId === takenRewind) return;
    takenRewind = clientId;
    const back = composer?.sessionMoved(draft) === true;
    announcement = back ? "Rewound. The message is in the message box." : "The session moved.";
    apply({ kind: "open" });
    pin();
    notePlace();
    // The message's button went with it.
    void tick().then(() => {
      if (!hidden && (document.activeElement === null || document.activeElement === document.body))
        feed?.focus({ preventScroll: true });
    });
    handlers.rewind?.onRewoundTaken(sessionId);
  }

  function metrics(): ScrollMetrics {
    return {
      scrollTop: feed?.scrollTop ?? 0,
      scrollHeight: feed?.scrollHeight ?? 0,
      clientHeight: feed?.clientHeight ?? 0,
    };
  }

  function apply(event: FollowEvent): void {
    follow = nextFollow(follow, event);
    jumpShown = showsJump(follow, metrics());
    unseen = follow.unseen;
  }

  /** Write scrollTop and tell the follow state it was us, not the reader. */
  function scrollTo(top: number): void {
    if (!feed) return;
    feed.scrollTop = top;
    apply({ kind: "programmatic", metrics: metrics() });
  }

  /** Pin the view where `keepsPinned` keeps it: the newest content, or while
   *  it lands on a waiting question the top of its card (as far down as the
   *  feed scrolls, so a card that fits shows whole). */
  function pin(): void {
    if (!feed) return;
    const card = pinsAsk(follow) ? queue?.firstCard() : undefined;
    if (!card) {
      scrollTo(feed.scrollHeight);
      return;
    }
    const margin = Number.parseFloat(getComputedStyle(card).scrollMarginTop) || 0;
    const above = card.getBoundingClientRect().top - feed.getBoundingClientRect().top - margin;
    scrollTo(feed.scrollTop + above);
  }

  /** The reader's place, as of the last scroll, draw or settle: what a
   *  layout change must not move. */
  let place: ScrollAnchor = [];

  function notePlace(): void {
    if (!hidden && feed && transcriptNode) place = readAnchor(transcriptNode, feed);
  }

  /** Put the first entry the reader saw back where it was, whatever moved
   *  above it (an image decoding, a card opening, a run folding); false when
   *  none of the noted entries is drawn any more. */
  function holdPlace(): boolean {
    if (!feed) return false;
    const shift = anchorShift(place, feed);
    if (shift === undefined) return false;
    if (Math.abs(shift) >= 0.5) scrollTo(feed.scrollTop + shift);
    return true;
  }

  /** After content or size changed: keep a landing or following reader
   *  pinned (see `keepsPinned`); otherwise keep the reader's place and note
   *  that new content arrived below. */
  function settle(): void {
    if (hidden || !feed) return;
    if (keepsPinned(follow, metrics())) pin();
    else holdPlace();
    apply({ kind: "content", metrics: metrics() });
    notePlace();
  }

  /** Pick the window of `entries` to draw: from where it started last time,
   *  newest first on a fresh view; `trim` lets a long window shrink back. */
  function drawWindow(trim: boolean, prepended: boolean): void {
    start = windowStart(entries, anchor, trim && query === "", prepended);
    const first = entries[start];
    anchor = first && entryKey(first);
    const next = drawnRows.rows(entries.slice(start));
    drawnKeys = new Set(next.map((row) => row.key));
    cards.prune(drawnKeys);
    rows = next;
    earlier = start;
  }

  /** Say each assistant reply that has finished since the last draw, once,
   *  never every streamed update, each turn that failed and what omp itself
   *  tells the reader. What was there when the view first drew, or arrived
   *  while the history was loading, is not said: that is a replay. */
  function announce(loading: boolean): void {
    const quiet = !primed || loading;
    primed = true;
    let latest: string | undefined;
    for (const entry of entries) {
      if (entry.kind !== "message") continue;
      const failed = isTurnError(entry);
      const told = entry.role === "system" && ompNoticeTone(entry.msgKind) !== undefined;
      if (!failed && !told && entry.role !== "assistant") continue;
      if (entry.streaming || entry.text.trim() === "") continue;
      if (announced.has(entry.msgId)) continue;
      announced.add(entry.msgId);
      latest = failed
        ? `Turn failed: ${turnErrorTitle(entry.text)}`
        : `${told ? noticeLabel(entry.msgKind) : "Reply"}: ${entry.text}`;
    }
    if (quiet || latest === undefined) return;
    const text = latest.replace(/\s+/g, " ").trim();
    announcement = text.length > ANNOUNCE_MAX ? `${text.slice(0, ANNOUNCE_MAX)}…` : text;
  }

  /** Before the DOM takes `next`: note the reader's place, pick the window. */
  function draw(next: SessionViewData): void {
    const opened = hidden;
    hidden = false;
    returning = opened;
    const was = metrics();
    // Only a view that pins to the bottom after this draw lets a long drawn
    // window shrink back: content leaving above a reader would move them.
    const trim = opened || follow.landing || (follow.following && follow.autoScroll);
    entries = next.transcript.entries;
    // Rows the host sent from further back go above everything: the reader
    // keeps what they were reading where it was.
    const oldest = entries[0];
    const key = oldest && entryKey(oldest);
    const above = oldestKey !== undefined && key !== oldestKey && entries.some((e) => entryKey(e) === oldestKey);
    oldestKey = key;
    // Everything held was drawn and the oldest entry now is one never drawn:
    // a "Load earlier messages" page landed above it.
    const page = start === 0 && oldest !== undefined && drawnKeys.size > 0 && !drawnKeys.has(entryKey(oldest));
    if (next.machineId !== undefined) machineId = next.machineId;
    announce(next.machineLoading);
    // The draw that ends the history may bring its question.
    const history = opened || (follow.landing && (locks.loading || next.machineLoading));
    if (landsOn === undefined ? history : !next.pending.some((request) => request.id === landsOn))
      landsOn = history ? next.pending[0]?.id : undefined;
    const nextLocks: TranscriptLocks = {
      ended: next.transcript.ended,
      unreachable: next.session.reachable === false,
      offline: next.machineOffline,
      resendable: handlers.onResend !== undefined,
      loading: next.machineLoading,
      held: next.heldPrompts ?? NO_HELD_PROMPTS,
    };
    // The same object while nothing changed: every drawn entry reads it.
    if (
      nextLocks.ended !== locks.ended ||
      nextLocks.unreachable !== locks.unreachable ||
      nextLocks.offline !== locks.offline ||
      nextLocks.resendable !== locks.resendable ||
      nextLocks.loading !== locks.loading ||
      nextLocks.held !== locks.held
    )
      locks = nextLocks;
    if (next.transcript.ended) resendConfirm.close();
    if (next.transcript.ended || next.session.reachable === false) endConfirm.close();
    if (next.transcript.rewound !== undefined) treeDialog.close();
    lineWanted = !next.known && entries.length === 0 && next.machineLoading;
    current = next;
    const held = new Set(entries.map(entryKey));
    const hostRows = rows.filter((row) => hostRowKey(row.entry) !== undefined);
    drawWindow(trim, page);
    failedTurns =
      handlers.onResendTurn === undefined || next.transcript.ended ? undefined : failedTurnPrompts(entries);
    before = {
      scrollTop: was.scrollTop,
      scrollHeight: was.scrollHeight,
      prepended: above,
      replaced: hostRows.length > 0 && !hostRows.some((row) => held.has(row.key)),
      opened,
    };
    drawn += 1;
  }

  /** Ask the host for what the drawn rows still need, on every draw and
   *  whenever the window takes in earlier rows. */
  function offerFetches(): void {
    if (!current) return;
    const id = current.session.id;
    for (const { entry } of rows) {
      // A drawn image whose bytes stayed on the host is offered each time;
      // `onMediaFetch` claims one transfer at a time (see `claimMediaFetch`).
      for (const m of entry.media ?? []) if (m.status === "deferred") handlers.onMediaFetch?.(id, m.mediaId);
      // A whole output to be asked for (never asked, or cut by a lost chunk or
      // a new socket) is offered each time; the store claims one at a time.
      if (entry.kind === "tool" && entry.output?.status === "wanted") handlers.onToolOutputFetch?.(id, entry.callId);
    }
  }

  /** After the DOM took the new data: offer what the host must still send,
   *  refresh the search, and keep the reader's place. */
  function afterDraw(): void {
    const was = before;
    before = undefined;
    if (!was || !feed || !current) return;
    offerFetches();
    if (transcriptNode) search.refresh(transcriptNode);
    searchCount = search.count;
    const grew = was.prepended ? feed.scrollHeight - was.scrollHeight : 0;
    // A session lands on its newest message, or on the question waiting there,
    // whenever it opens or comes back, and stays pinned there while its replay
    // and layout settle, until the reader first moves the feed; after that the
    // view follows new content only with auto-scroll on, and otherwise keeps
    // the first entry the reader sees where it was (by its old scroll offset,
    // plus what landed above, once no noted entry is left). With no row of
    // the host's left (a replay that does not reach them), the reader goes to
    // the oldest one there is now: "Load earlier" there leads back.
    if (was.opened) apply({ kind: "open" });
    apply({ kind: "ask", on: landsOn !== undefined });
    if (keepsPinned(follow, metrics())) pin();
    else if (was.replaced) scrollTo(0);
    else if (!holdPlace() && feed.scrollTop !== was.scrollTop + grew) scrollTo(was.scrollTop + grew);
    apply({ kind: "content", metrics: metrics() });
    notePlace();
  }

  /** Another session shows: close what belongs to this one on screen. */
  function hide(): void {
    if (hidden) return;
    closeSearch(false);
    header?.close();
    agentView.close();
    hidden = true;
    endConfirm.close();
    resendConfirm.close();
    closeRewinding();
  }

  $effect.pre(() => {
    const next = data;
    const visible = shown;
    void handlers;
    untrack(() => {
      if (!visible) hide();
      else if (next !== undefined && next !== current) draw(next);
    });
  });

  $effect(() => {
    void drawn;
    untrack(afterDraw);
  });

  $effect(() => {
    const moved = transcript?.rewound;
    if (moved !== undefined && !hidden) untrack(() => takeRewound(moved));
  });

  // Settings changes reach an open session at once: auto-scroll, and once
  // the transcript took a new text size or grouping, a pinned reader stays
  // at the bottom.
  const trackChat = $derived(tracker(chat));
  $effect(() => {
    trackChat();
    const on = chat.autoScroll;
    untrack(() => {
      apply({ kind: "autoScroll", on });
      settle();
    });
  });

  /** Run `change`, which may draw entries above the reader, and keep what
   *  they see where it was on screen. A reader above the bottom seeks: they
   *  stay where they read and new content does not pull them down. A reader
   *  at the bottom stays there, following as before. For event handlers only:
   *  it flushes to measure. */
  function keepPlace<T>(change: () => T): T {
    const was = metrics();
    const fromBottom = was.scrollHeight - was.scrollTop;
    const result = change();
    flushSync();
    if (!feed || feed.scrollHeight === was.scrollHeight) return result;
    const top = feed.scrollHeight - fromBottom;
    if (atBottom(was)) scrollTo(top);
    else {
      feed.scrollTop = top;
      apply({ kind: "seek", metrics: metrics() });
    }
    notePlace();
    return result;
  }

  /** Take a not-delivered prompt away and say so. Its button goes with it, so
   *  the conversation takes the focus first. */
  function discard(clientId: string): void {
    feed?.focus({ preventScroll: true });
    handlers.onDiscard?.(sessionId, clientId);
    // Emptied first, so a second one is said too.
    announcement = "";
    void tick().then(() => {
      announcement = "Message discarded.";
    });
  }

  function askWithoutPhotos(): Promise<boolean> {
    return resendConfirm.ask(
      "The attachments with this message are no longer on this phone. Send the text without them?",
    );
  }

  /** Send a failed turn's prompt again. Its button goes once the new message
   *  waits below, so the conversation takes the focus the button had. */
  function resendTurn(errorId: string): Promise<ResendOutcome> | undefined {
    return handlers.onResendTurn?.(sessionId, errorId, askWithoutPhotos).then((outcome) => {
      const focused = document.activeElement;
      if (outcome === "sent" && !hidden && (focused === document.body || transcriptNode?.contains(focused)))
        feed?.focus({ preventScroll: true });
      return outcome;
    });
  }

  function showEarlier(): void {
    keepPlace(() => {
      if (start === 0) return;
      const first = entries[earlierStart(entries, start)];
      anchor = first && entryKey(first);
      drawWindow(false, false);
    });
    offerFetches();
    // The last of the earlier entries took the button away with it.
    if (earlier === 0) feed?.focus({ preventScroll: true });
  }

  /** Search the text the reader sees; the whole transcript is drawn first, so
   *  the entries behind "Show earlier" are searched too. */
  function runSearch(): void {
    reveal(
      keepPlace(() => {
        if (query.trim() !== "" && start > 0) {
          const first = entries[0];
          anchor = first && entryKey(first);
          drawWindow(false, false);
          flushSync();
        }
        return transcriptNode ? search.search(transcriptNode, query) : undefined;
      }),
    );
    offerFetches();
  }

  /** The query changed: search once typing rests, or at once when it was
   *  cleared, so the highlights go with the text. */
  function typedSearch(): void {
    searchStale = true;
    cancelSearch?.();
    cancelSearch = undefined;
    if (query.trim() === "") searchNow();
    else cancelSearch = (handlers.schedule ?? windowSchedule)(searchNow, SEARCH_PAUSE_MS);
  }

  /** Run the search typing asked for, unless it ran already. */
  function searchNow(): void {
    if (!searchStale) return;
    searchStale = false;
    runSearch();
  }

  function stepSearch(step: 1 | -1): void {
    // Enter right after typing steps from the newest match of what was typed.
    searchNow();
    if (transcriptNode) reveal(search.step(transcriptNode, step));
  }

  /** The workspace's shortcuts act on the session: from a subagent's view
   *  they return to it first. For event handlers only: it flushes. */
  function leaveAgent(): void {
    if (!agentView.open) return;
    agentView.close();
    flushSync();
  }

  /** Open the search bar (or focus it, when open). */
  export function openSearch(): void {
    leaveAgent();
    if (!searchOpen) {
      searchOpen = true;
      searchEntry = handlers.onOverlay(() => closeSearch(true));
      flushSync();
    }
    searchBar?.focus();
  }

  /** Focus the message box. */
  export function focusComposer(): void {
    leaveAgent();
    composer?.focus();
  }

  /** Close the bar and clear the query, its highlights and its mark;
   *  `restoreFocus` hands focus back to the Search button. */
  function closeSearch(restoreFocus: boolean): void {
    if (!searchOpen) return;
    searchOpen = false;
    const entry = searchEntry;
    searchEntry = undefined;
    entry?.dismiss();
    cancelSearch?.();
    cancelSearch = undefined;
    searchStale = false;
    query = "";
    // The cards opened for the last match stay open, as the reader's choice.
    for (const node of search.clear()) cards.keep(node);
    searchCount = search.count;
    // A reader left at the newest content follows it again.
    if (!hidden && atBottom(metrics())) apply({ kind: "jump" });
    if (!restoreFocus) return;
    flushSync();
    header?.focusSearch();
  }

  /** Update the count, and bring `match` into view: centred in the part of
   *  the feed the composer leaves uncovered, unless it is already all there.
   *  Either way a seek, not a programmatic scroll: the view stops following
   *  the bottom, so new content does not move the match away. */
  function reveal(match: SearchMatch | undefined): void {
    searchCount = search.count;
    flushSync();
    if (!match || hidden || !feed) return;
    revealInScrollers(match.range, feed);
    let rect = match.range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) rect = match.entry.getBoundingClientRect();
    const box = feed.getBoundingClientRect();
    const cover = bottom?.getBoundingClientRect();
    const end =
      cover && cover.height > 0 && cover.top < box.bottom && cover.bottom > box.top ? Math.max(box.top, cover.top) : box.bottom;
    if (rect.top < box.top || rect.bottom > end) {
      const target = feed.scrollTop + rect.top - box.top - (end - box.top - rect.height) / 2;
      const max = Math.max(0, feed.scrollHeight - feed.clientHeight);
      feed.scrollTop = Math.max(0, Math.min(target, max));
    }
    apply({ kind: "seek", metrics: metrics() });
    notePlace();
  }

  /** The window's timer, as `ControlHandlers.schedule` defaults to. */
  function windowSchedule(fn: () => void, ms: number): () => void {
    const timer = window.setTimeout(fn, ms);
    return () => window.clearTimeout(timer);
  }

  /** The feed's listeners and size watch (`feed-follow.ts`): its own scrolls
   *  count only while the session shows. */
  function watchFeed(node: HTMLDivElement): () => void {
    return watchFollowFeed(node, {
      apply,
      metrics,
      settle,
      onGutter: (px) => {
        feedGutter = px;
      },
      onScroll: () => {
        if (hidden) return;
        apply({ kind: "scroll", metrics: metrics() });
        notePlace();
      },
    });
  }

  /** Focus was in the last pending request as it left (expired, or answered
   *  elsewhere): the composer takes it, or the title once the session ended.
   *  On touch the feed takes it: the composer would open the keyboard over
   *  the reply. */
  function queueFocusLost(): void {
    if (document.activeElement !== document.body) return;
    if (ended) header?.focusTitle();
    else if (window.matchMedia("(pointer: coarse)").matches) feed?.focus({ preventScroll: true });
    else composer?.focus();
  }

  /** The header's End session: asks first, then ends it. */
  function endSession(): void {
    void endConfirm
      .ask(
        active
          ? "A turn is running; ending the session stops it. omp exits on its machine, and this conversation takes no more messages."
          : "omp exits on its machine, and this conversation takes no more messages.",
      )
      .then(async (confirmed) => {
        if (confirmed && !(await handlers.onCloseSession(sessionId))) composer?.say(notSent("End session"));
      });
  }

  /** Rename…'s Save or `/rename <name>`: on the host where the bridge can,
   *  else on this device only ("" brings the session's own title back). */
  function renameTo(name: string): void {
    if (!hostRename) handlers.onRenameSession?.(sessionId, name);
    else if (name !== "") void handlers.onHostRename?.(sessionId, name);
  }

  /** Only a drag that carries files is a drop for the composer. */
  function carriesFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes("Files") === true;
  }

  function dropped(event: DragEvent): void {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    composer?.attachFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  // A drag given up (Escape, or dropped where nothing takes it) may end with
  // no dragleave here; the pointer moving again means it is over.
  $effect(() => {
    if (dragDepth === 0) return;
    const over = (): void => {
      dragDepth = 0;
    };
    window.addEventListener("pointermove", over, { once: true, passive: true });
    return () => window.removeEventListener("pointermove", over);
  });

  /** Unsent input a reload would lose. */
  export function hasDraft(): boolean {
    return (composer?.hasDraft() ?? false) || (queue?.hasDraft() ?? false);
  }
</script>

<section
  class="session-view"
  class:is-ended={ended}
  class:is-unreachable={unreachable}
  data-session-id={sessionId}
  aria-labelledby={titleId}
  {hidden}
  inert={agentView.open}
>
  <div class="session-wallpaper" aria-hidden="true">
    <Orb state={orb} size={64} class="session-wallpaper-orb" />
  </div>
  <SessionHeader
    bind:this={header}
    {titleId}
    ownTitle={transcript?.title || session?.title || ""}
    location={current?.machineLabel ? `${current.machineLabel} / ${session?.project ?? ""}` : (session?.project ?? "")}
    {projectIcon}
    cache={cache && cacheLabel(cache, cacheNow)}
    pref={current?.pref}
    pending={waiting}
    {connection}
    schedule={handlers.schedule}
    now={handlers.now}
    {searchId}
    {searchOpen}
    {hostRename}
    renaming={transcript?.rename}
    onBack={() => handlers.onBack()}
    onSearch={() => (searchOpen ? closeSearch(true) : openSearch())}
    onAttention={() => queue?.focusFirst()}
    onRetryConnection={() => handlers.onRetryConnection?.()}
    onPin={handlers.onPinSession === undefined ? undefined : (pinned) => handlers.onPinSession?.(sessionId, pinned)}
    onRename={hostRename || handlers.onRenameSession !== undefined ? renameTo : undefined}
    onTree={canRewind ? () => treeDialog.show() : undefined}
    onEnd={ended || unreachable ? undefined : endSession}
    onOverlay={(close) => handlers.onOverlay(close)}
  />
  <SearchBar
    bind:this={searchBar}
    id={searchId}
    open={searchOpen}
    bind:query
    count={searchStale ? undefined : searchCount}
    oninput={typedSearch}
    onstep={stepSearch}
    onclose={() => closeSearch(true)}
  />
  <!-- The feed takes focus, so a keyboard can scroll it. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={feed}
    class={["feed", dragDepth > 0 && "is-dropping"]}
    tabindex="0"
    role="region"
    aria-label="Conversation and pending requests"
    style:--feed-gutter="{feedGutter}px"
    {@attach watchFeed}
    ondragenter={(event) => {
      if (carriesFiles(event) && !ended && !unreachable) dragDepth += 1;
    }}
    ondragleave={(event) => {
      if (carriesFiles(event)) dragDepth = Math.max(0, dragDepth - 1);
    }}
    ondragover={(event) => {
      if (carriesFiles(event) && !ended && !unreachable) event.preventDefault();
    }}
    ondrop={dropped}
  >
    <div class="conversation-column">
      <div class="transcript-root" bind:this={transcriptNode}>
        <Transcript
          {rows}
          {earlier}
          older={handlers.onTranscriptFetch === undefined || !transcript ? undefined : olderRows(transcript)}
          {locks}
          {returning}
          known={current?.known === true}
          loadingLine={loadingLine.current}
          {chat}
          appearance={handlers.appearance}
          {cards}
          onEarlier={showEarlier}
          onOlder={() => handlers.onTranscriptFetch?.(sessionId)}
          onResend={(clientId) => handlers.onResend?.(sessionId, clientId, askWithoutPhotos)}
          onDiscard={handlers.onDiscard === undefined ? undefined : discard}
          {failedTurns}
          onResendTurn={resendTurn}
          onMessageMenu={canRewind ? openMessageMenu : undefined}
          rewinding={rewindShown.current ? rewindRow : undefined}
          notRewound={rewind?.status === "failed" ? rewindRow : undefined}
          onFetchOutput={(callId) => handlers.onToolOutputFetch?.(sessionId, callId)}
          embeds={features.has("embeds") ? handlers.embeds : undefined}
          notes={features.has("embedNotes") ? notes : undefined}
          {sessionId}
          onOverlay={(close) => handlers.onOverlay(close)}
        />
      </div>
      <!-- A polite live region: each assistant reply that finishes is said once. -->
      <div class="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>
      <InteractionQueue
        bind:this={queue}
        bind:holding
        {pending}
        {newest}
        {ended}
        schedule={handlers.schedule ?? windowSchedule}
        {chat}
        {asks}
        {machineId}
        onreply={(id, requestId, response) => handlers.onInteractionReply(id, requestId, response)}
        onOverlay={(close) => handlers.onOverlay(close)}
        onfocuslost={queueFocusLost}
      />
    </div>
  </div>
  <div class="session-bottom" bind:this={bottom}>
    <Button
      variant="secondary"
      type="button"
      class={["jump-latest", unseen && "has-new"]}
      hidden={!jumpShown}
      aria-label={unseen ? "Jump to latest, new messages" : "Jump to latest"}
      onclick={() => {
        apply({ kind: "jump" });
        if (feed) scrollTo(feed.scrollHeight);
      }}>Jump to latest</Button
    >
    <!-- The strip sits right above the composer. -->
    <JobsStrip {transcript} {ended} turn={active} visible={!hidden} {agentView} {sessionId} {controls} {handlers} />
    <Composer
      bind:this={composer}
      {sessionId}
      {machineId}
      visible={!hidden}
      {ended}
      unexpected={transcript?.unexpected === true}
      {unreachable}
      {active}
      hostStatus={ended || unreachable || refusal !== undefined
        ? undefined
        : sessionStatusText(session, transcript, timeFormat(), Date.now())}
      hostCompacting={transcript?.footer?.busy === "compacting"}
      moving={rewindShown.current && rewindRow === undefined
        ? rewind?.summarize
          ? "Summarizing the branch you leave…"
          : "Moving the session…"
        : undefined}
      asking={waiting > 0}
      {refusal}
      {catalog}
      model={composerModel}
      fastMode={transcript?.footer?.fastMode}
      cache={cache && cacheDetail(cache, timeFormat(), cacheNow)}
      context={{
        pct: transcript?.footer?.contextPct,
        tokens: transcript?.footer?.contextTokens,
        window: transcript?.footer?.contextWindow,
      }}
      {controlErrors}
      {stopError}
      {controls}
      modes={transcript?.modes}
      modeChange={transcript?.modeChange}
      commands={transcript?.commands ?? []}
      actions={{
        search: openSearch,
        rename: hostRename || handlers.onRenameSession !== undefined
          ? (name) => (name === "" ? header?.openRename() : renameTo(name))
          : undefined,
        end: ended || unreachable ? undefined : endSession,
      }}
      {handlers}
      {preferences}
      {drafts}
      {notes}
      {recent}
    />
  </div>
</section>
<!-- One subagent's view at a time, keyed by its id. An each block, so its
     pane transition (Hardpoint's `pane`) plays on opening, closing and a switch:
     inside an `if` around a `key` it would not play when the `if` closes. -->
{#each shownAgent === undefined ? [] : [shownAgent] as agentId (agentId)}
  {@const row = transcript?.agents?.find((agent) => agent.id === agentId)}
  <AgentView
    {agentView}
    {sessionId}
    agent={row}
    fetched={transcript?.agentTranscripts?.get(agentId)}
    agentChat={transcript?.agentChats?.get(agentId)}
    canChat={features.has("agentChat") && row?.kind === "sub" && handlers.onAgentChat !== undefined}
    {locks}
    {refusal}
    {chat}
    {handlers}
  />
{/each}
{#if menuAnchor !== null}
  <!-- One menu for every message, at the button it opened from. -->
  <Menu bind:open={messageMenu.open} label="Message actions" align="end" anchor={menuAnchor}>
    <MenuItem
      disabled={rewindWaits || !canRewind}
      onSelect={() => {
        // Closed first, so a question that follows gives focus back to the button.
        messageMenu.close();
        flushSync();
        void rewindTo(menuRow);
      }}>Rewind to here{stopsText(work) === "" ? "" : "…"}</MenuItem
    >
  </Menu>
{/if}
<ConfirmDialog
  dialog={rewindConfirm.dialog}
  title="Stop and rewind?"
  action="Stop and rewind"
  detail={rewindConfirm.detail}
  onconfirm={rewindConfirm.confirm}
/>
<TreeSheet
  dialog={treeDialog}
  {sessionId}
  tree={transcript?.tree}
  {rewind}
  {work}
  hasDraft={() => composer?.holdsDraft() === true}
  {handlers}
/>
<ConfirmDialog dialog={endConfirm.dialog} title="End session" action="End session" detail={endConfirm.detail} onconfirm={endConfirm.confirm} />
<ConfirmDialog
  dialog={resendConfirm.dialog}
  title="Send without attachments"
  action="Send text"
  detail={resendConfirm.detail}
  onconfirm={resendConfirm.confirm}
/>

<style>
  .transcript-root {
    display: contents;
  }
  .session-bottom :global(.jump-latest[hidden]) {
    display: none;
  }
  /* Files held over the conversation drop into the composer. */
  .feed.is-dropping {
    outline: 2px dashed var(--focus);
    outline-offset: -4px;
  }
</style>
