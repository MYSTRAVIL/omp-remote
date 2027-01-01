<script lang="ts">
  // The signed-in workspace; its props are documented on WorkspaceProps. A
  // Hardpoint ListDetail holds the rail (the list) and the open session, its
  // pending start or the landing (the detail). From 900px they sit side by
  // side; narrower, the detail shows while a session is open or starting and
  // the session header's back button returns to the rail, whose scroll
  // position the ListDetail keeps. The store's selection picks the pane:
  // `handlers.onSelect`/`onBack` move it through history (core/history-nav),
  // so Android back leaves a session too.
  import { Button, ListDetail, type ListDetailSnippetProps } from "@mystravil/hardpoint";
  import { Motion, enter } from "@mystravil/hardpoint/motion";
  import type { SessionMeta } from "@omp-remote/protocol";
  import { onDestroy, tick, untrack } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { AskDrafts } from "../../core/ask-drafts";
  import { ChatPreferences } from "../../core/chat-preferences";
  import { ComposerDrafts } from "../../core/composer-drafts";
  import { ComposerPreferences } from "../../core/composer-preferences";
  import { EMBED_NOTES_KEY, EmbedNotes } from "../../core/embed-notes";
  import { firstLoad } from "../../core/first-load";
  import { RecentPrompts } from "../../core/recent-prompts";
  import { emptyTranscript } from "../../core/transcript";
  import SessionView from "../conversation/SessionView.svelte";
  import type { SessionViewControls, SessionViewData } from "../conversation/session-view";
  import { timeFormatReader } from "../date-time";
  import { WorkspaceDialogs } from "../dialogs";
  import DialogHost from "../dialogs/DialogHost.svelte";
  import { sessionRowText } from "../session-status";
  import { tracker } from "../tracker.svelte";
  import Brand from "./Brand.svelte";
  import ConnectionStatus from "./ConnectionStatus.svelte";
  import Glyph from "./Glyph.svelte";
  import SessionTree from "./SessionTree.svelte";
  import WorkspaceStart from "./WorkspaceStart.svelte";
  import { keptViews } from "./kept-views";
  import { pendingValue } from "./pending-value.svelte";
  import { shortcutFor, stepSession } from "./shortcuts";
  import { QUIET_LANDING, type WorkspaceProps, landingText, newSessionTitle } from "./workspace";

  let { store, changes, handlers, sessionPulse, orbState, connection, update }: WorkspaceProps = $props();
  const uid = $props.id();
  const contentId = `${uid}-content`;
  const track = $derived(tracker(changes));
  const timeFormat = $derived(timeFormatReader(handlers.appearance));
  /** The store as the screen shows it: a pending start hides the selection. */
  const shown = $derived.by(() => {
    track();
    const pending = store.pendingSpawn();
    return {
      tree: store.tree(),
      connecting: store.connecting(),
      pending,
      session: pending === undefined ? store.selectedSession() : undefined,
    };
  });
  const detailShown = $derived(shown.session !== undefined || shown.pending !== undefined);

  /** The landing's words for the tree now; the ones that wait on a source say nothing until the
   *  wait has lasted past Hardpoint's skeleton delay, and then stay the hold. */
  const landing = $derived(landingText(shown.tree, shown.connecting));
  const landingWait = pendingValue(() => (landing.pending ? landing : undefined), {
    schedule: untrack(() => handlers.schedule),
    now: untrack(() => handlers.now),
  });
  const landingShown = $derived(landing.pending ? (landingWait.current ?? QUIET_LANDING) : (landingWait.current ?? landing));

  /** One copy for Settings and every session view, so a change applies at once. */
  const preferences = new ComposerPreferences();
  const chat = new ChatPreferences();
  /** Composer text per session, kept on this device across reloads. */
  const drafts = new ComposerDrafts({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: (key) => window.localStorage.removeItem(key),
  });
  /** Answers half-filled into waiting questions, kept the same way; the store
   *  drops them once a question is over. */
  const asks = new AskDrafts({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: (key) => window.localStorage.removeItem(key),
  });
  /** Notes on embeds that wait for a message of their session, kept the same way. */
  const notes = new EmbedNotes({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: (key) => window.localStorage.removeItem(key),
  });
  // Another tab added notes, or sent them.
  $effect(() => {
    const reload = (event: StorageEvent): void => {
      if (event.key === EMBED_NOTES_KEY || event.key === null) notes.reload();
    };
    window.addEventListener("storage", reload);
    return () => window.removeEventListener("storage", reload);
  });
  /** Prompts sent from this device, newest first, for the Send menu's Recent list. */
  const recent = new RecentPrompts({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  });
  const dialogs = new WorkspaceDialogs(untrack(() => handlers), untrack(() => changes), preferences, chat);

  /** The open session as the store has it now: a new object on each change. */
  const session = $derived.by((): SessionViewData | undefined => {
    track();
    const meta = shown.session;
    if (meta === undefined) return undefined;
    const machine = shown.tree.find((item) =>
      item.projects.some((project) => project.sessions.some((row) => row.id === meta.id)),
    );
    return {
      session: meta,
      transcript: store.transcriptFor(meta.id) ?? emptyTranscript(),
      known: store.transcriptKnown(meta.id),
      pending: store.pendingInteractions(meta.id),
      catalog: store.catalogFor(meta.id),
      machineLabel: machine?.label,
      machineOffline: machine?.offline === true,
      machineId: machine?.machineId,
      pref: store.sessionPref(meta.id),
      machineLoading: machine?.offline !== true && (machine?.syncing === true || machine?.replaying === true),
      heldPrompts: store.heldPrompts(),
      features: machine?.features,
    };
  });

  // One view per session opened while it is listed: only the open one shows.
  // The open one and the three shown last before it stay mounted, so a switch
  // back finds their scroll, search and cards as left; so does any other that
  // holds input living only in it (see `keptViews`). The rest go, and draw
  // afresh (their saved draft with them) when opened again; a view also goes
  // once its session leaves the tree. Checked on every tree change (each frame
  // in the app: the store builds a new tree on every read).
  let opened = $state.raw<string[]>([]);
  /** When each kept view was last shown: a count, larger is later. */
  const shownAt = new Map<string, number>();
  let shows = 0;
  let lastShown: string | undefined;
  let prunedTree: unknown;
  const views = new Map<string, SessionViewControls>();
  $effect.pre(() => {
    const id = shown.session?.id;
    const { tree } = shown;
    untrack(() => {
      if (tree === prunedTree && id === lastShown) return;
      if (id !== undefined && id !== lastShown) {
        shows += 1;
        shownAt.set(id, shows);
      }
      lastShown = id;
      // Only a new tree can drop a session from the list.
      let listed: (item: string) => boolean = () => true;
      if (tree !== prunedTree) {
        prunedTree = tree;
        const ids = new Set<string>();
        for (const machine of tree)
          for (const project of machine.projects) for (const row of project.sessions) ids.add(row.id);
        listed = (item) => ids.has(item);
      }
      const next = keptViews({
        views: opened,
        open: id,
        shownAt,
        listed,
        held: (item) => views.get(item)?.hasDraft() === true,
      });
      for (const item of shownAt.keys()) if (!next.includes(item)) shownAt.delete(item);
      if (next.length !== opened.length || next.some((item, i) => item !== opened[i])) opened = next;
    });
  });

  // A session switch or a new start closes Settings; Settings opened beside a
  // session stays through its redraws.
  let shownId: string | undefined;
  let shownPending = false;
  $effect.pre(() => {
    const id = shown.session?.id;
    const pending = shown.pending !== undefined;
    untrack(() => {
      if ((pending && !shownPending) || (id !== undefined && id !== shownId)) dialogs.closeSettings();
      shownPending = pending;
      shownId = id;
    });
  });

  // The dialogs follow the tree and the handlers.
  $effect(() => {
    const { tree } = shown;
    const current = handlers;
    untrack(() => dialogs.update(tree, current));
  });

  // The workspace's first load in this tab is an infrequent moment: it draws
  // in Hardpoint's expressive tier until the rail's rows are in or the user
  // first presses or types, whichever comes first. From then on it is quiet,
  // so a dialog or a session opened later moves as every other time.
  let expressive = $state(firstLoad("workspace"));
  function quiet(): void {
    expressive = false;
  }

  // A change to what the detail shows moves. One pane at a time (below
  // 900px), Hardpoint's ListDetail moves the panes as the detail opens or
  // closes: a session or a start comes in from the right, the list from the
  // left. A switch inside the open detail, and every change side by side,
  // fades the detail to what it shows now. The first draw shows at once, and
  // so does a step by Alt+Up or Alt+Down: it would move again at every press.
  const openId = $derived(shown.session?.id);
  const starting = $derived(shown.pending !== undefined);
  /** The ListDetail's root: it carries `data-stacked` while one pane shows. */
  let layout = $state<HTMLDivElement | null>(null);
  /** The detail pane's content: the session views and the landing or start. */
  let content = $state<HTMLElement>();
  /** What the detail showed at the last change seen. */
  let last = { id: untrack(() => openId), starting: untrack(() => starting) };
  /** The session Alt+Up or Alt+Down just selected: the change that shows it
   *  cuts. Any change clears it, so a step that showed nothing (a start was
   *  on screen) never cuts a later open. */
  let stepped: string | undefined;
  /** Counts the changes, so a move only plays for the latest. */
  let moves = 0;
  $effect(() => {
    const id = openId;
    const pending = starting;
    if (id === last.id && pending === last.starting) return;
    const was = last.id !== undefined || last.starting;
    last = { id, starting: pending };
    moves += 1;
    const cut = stepped !== undefined && stepped === id;
    stepped = undefined;
    if (cut) return;
    void move(moves, id, pending, was);
  });

  /** Once the new view shows: fades it in unless a later change came first.
   *  `was`: the detail showed a session or a start before this change. */
  async function move(count: number, id: string | undefined, pending: boolean, was: boolean): Promise<void> {
    await tick();
    if (count !== moves) return;
    // Stacked, the detail opening or closing is ListDetail's page change.
    const stacked = layout?.hasAttribute("data-stacked") === true;
    if (stacked && was !== (id !== undefined || pending)) return;
    const node = shownNode(id);
    if (node) enter(node, "fade");
  }

  /** What the detail shows for session `id`; without one, the landing or a start. */
  function shownNode(id: string | undefined): Element | null | undefined {
    if (id !== undefined) {
      const views = content?.querySelectorAll<HTMLElement>(".session-view") ?? [];
      return [...views].find((view) => view.dataset.sessionId === id);
    }
    // The landing and the start are WorkspaceStart's, each a `.workspace-start`.
    return content?.querySelector(".workspace-start");
  }

  onDestroy(() => {
    dialogs.dispose();
  });

  /** Whether a session view holds input a reload would lose or interrupt:
   *  attachments, composer text this device could not save, or an answer
   *  typed into a pending question (kept on this device, but never taken from
   *  under the user by a reload of the app's own). */
  export function hasDraft(): boolean {
    for (const view of views.values()) if (view.hasDraft()) return true;
    return false;
  }

  /** The rail: its rows, as shown, are the list order Alt+Up and Alt+Down step through. */
  let railNode = $state<HTMLElement>();
  /** Command, not Ctrl, is the shortcut key on an Apple keyboard. */
  const apple = /Mac|iPhone|iPad/.test(navigator.userAgent);
  /** What holds keys of its own while open or focused. An embed's stage is a
   *  dialog only on the full screen (`EmbedStage.svelte`). */
  const OVERLAY = '[role="dialog"], [role="alertdialog"], dialog:not(.embed-stage), .embed-stage.is-full, [role="menu"], [role="listbox"], [aria-modal="true"]';

  /** A dialog or menu is on screen or has focus, or a field other than the
   *  composer has focus: the keys are theirs. */
  function keysTaken(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target.closest(OVERLAY)) return true;
    for (const modal of document.querySelectorAll('[aria-modal="true"]'))
      if (modal.getClientRects().length > 0) return true;
    const field =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable);
    return field && target.closest(".composer") === null;
  }

  /** Ctrl/Cmd+F finds in the open conversation, Ctrl/Cmd+K focuses its
   *  composer (with no session open, the browser keeps both), and Alt+Up
   *  and Alt+Down open the session above or below in the list. */
  function shortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    const action = shortcutFor(event, apple);
    if (action === undefined || keysTaken(event.target)) return;
    const id = shown.session?.id;
    if (action === "previous" || action === "next") {
      const order = [...(railNode?.querySelectorAll<HTMLElement>(".session[data-session-id]") ?? [])]
        .filter((row) => row.closest("[hidden], [inert]") === null)
        .flatMap((row) => row.dataset.sessionId ?? []);
      const next = stepSession(order, id, action === "next" ? 1 : -1);
      if (next === undefined) return;
      event.preventDefault();
      stepped = next;
      handlers.onSelect(next);
      return;
    }
    const view = id === undefined ? undefined : views.get(id);
    if (!view) return;
    event.preventDefault();
    if (action === "search") view.openSearch();
    else view.focusComposer();
  }

  /** While the rail fills the screen (`alone`), the toast sits above its
   *  footer: Hardpoint's `--toast-bottom` takes the footer's height ("Update
   *  now" adds a row) without the bottom safe area, which the Toaster adds
   *  itself. Beside a session the toast stays at the bottom, over neither. */
  function raiseToast(alone: boolean): Attachment<HTMLElement> {
    return (footer) => {
      if (!alone) return;
      const root = document.documentElement.style;
      const measure = new ResizeObserver(() => {
        root.setProperty(
          "--toast-bottom",
          `calc(${footer.offsetHeight}px - env(safe-area-inset-bottom, 0px))`,
        );
      });
      measure.observe(footer);
      return () => {
        measure.disconnect();
        root.removeProperty("--toast-bottom");
      };
    };
  }

  /** New session: from an open session, on its machine in its directory with its model. */
  function newSession(): void {
    let selected: SessionMeta | undefined;
    let machineId: string | undefined;
    for (const machine of shown.tree) {
      for (const project of machine.projects) {
        const session = project.sessions.find((item) => item.id === shown.session?.id);
        if (session) {
          selected = session;
          machineId = machine.machineId;
        }
      }
    }
    dialogs.openSpawn(machineId, selected);
  }

  /** Try again after a failed start: New session with that start's choices. */
  function retry(): void {
    const spawn = shown.pending;
    handlers.onCancelSpawn();
    if (spawn?.options === undefined) dialogs.openSpawn(spawn?.machineId);
    else dialogs.retrySpawn(spawn.machineId, spawn.options);
  }
</script>

{#snippet rail({ stacked }: ListDetailSnippetProps)}
  <aside class="rail" aria-label="Workspace navigation" bind:this={railNode}>
    <div class="rail-top">
      <div class="rail-brand">
        <Brand />
        <ConnectionStatus
          status={connection}
          onRetry={() => handlers.onRetryConnection?.()}
          schedule={handlers.schedule}
          now={handlers.now}
        />
      </div>
    </div>
    <SessionTree
      tree={shown.tree}
      connecting={shown.connecting}
      selectedId={shown.session?.id}
      {sessionPulse}
      {orbState}
      sessionNote={(session) => sessionRowText(session, store.transcriptFor(session.id), timeFormat(), Date.now())}
      machineLastSeen={(machineId) => handlers.machineLastSeen?.(machineId)}
      projectIcon={(machineId, name) => handlers.projectIcon?.(machineId, name)}
      onselect={(sessionId) => handlers.onSelect(sessionId)}
      onnewsession={(machineId, root) => dialogs.openSpawnInProject(machineId, root)}
      onpair={() => dialogs.openSettings("pair")}
      onentered={quiet}
      schedule={handlers.schedule}
      now={handlers.now}
    />
    <div class="rail-footer" {@attach raiseToast(stacked && !detailShown)}>
      {#if update?.waiting}
        <Button variant="secondary" attention class="update" onclick={() => update?.reloadNow()}
          ><Glyph d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5" />Update now</Button
        >
      {/if}
      <Button
        variant="primary"
        class="new-session"
        disabled={shown.tree.length === 0}
        title={newSessionTitle(shown.tree, shown.connecting)}
        onclick={newSession}><Glyph d="M12 5v14M5 12h14" />New session</Button
      >
      <Button variant="secondary" class="usage" onclick={() => dialogs.openUsage()}
        ><Glyph d="M4 18a8 8 0 1 1 16 0M12 18l4-6" />Usage</Button
      >
      <Button variant="secondary" class="settings" onclick={() => dialogs.openSettings()}
        ><Glyph
          d="M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0"
        />Settings</Button
      >
    </div>
  </aside>
{/snippet}

{#snippet detail()}
  <main id={contentId} class="content" tabindex="-1" bind:this={content}>
    {#each opened as id (id)}
      <SessionView
        bind:this={() => views.get(id), (view) => (view ? views.set(id, view) : views.delete(id))}
        sessionId={id}
        data={id === shown.session?.id ? session : undefined}
        shown={id === shown.session?.id}
        {handlers}
        {connection}
        {preferences}
        {chat}
        {drafts}
        {asks}
        {notes}
        {recent}
      />
    {/each}
    {#if shown.pending}
      <WorkspaceStart
        kind="pending"
        pending={shown.pending}
        onfork={handlers.onForkSpawn}
        onretry={retry}
        oncancel={() => handlers.onCancelSpawn()}
      />
    {:else if shown.session === undefined}
      <WorkspaceStart
        kind="landing"
        text={landingShown}
        onaction={() => {
          if (shown.tree.length > 0) dialogs.openSpawn();
          else dialogs.openSettings("pair");
        }}
      />
    {/if}
  </main>
{/snippet}

<svelte:window onkeydown={shortcut} onkeydowncapture={quiet} onpointerdowncapture={quiet} />

<Motion tier={expressive ? "expressive" : "quiet"}>
  <div class="workspace">
    <a class="skip-link" href="#{contentId}">Skip to workspace</a>
    <ListDetail bind:ref={layout} splitFrom="expanded" showDetail={detailShown} list={rail} {detail} />
    <DialogHost {...dialogs.host} />
  </div>
</Motion>

<style>
  /* A joined navigation frame, not a collection of dashboard cards. The rail
     and the session view pad the side safe areas themselves. */
  .workspace {
    --list-detail-width: 296px;
    --list-detail-padding: 0px;
    --list-detail-inset: 0px;
    box-sizing: border-box;
    height: 100%;
    overflow: hidden;
    background: var(--canvas);
  }
  /* The rail scrolls as one, so the ListDetail keeps its place while a
     session covers it; its head and foot stick. Its scrollbar's room stays
     reserved on both sides, so nothing in the rail moves when the list grows
     or shrinks past its height (a machine group folding, say), and its
     content stays centred. Overlay scrollbars (phones, macOS) reserve none. */
  .workspace :global(.hp-list-detail-list) {
    background: var(--surface);
    scrollbar-gutter: stable both-edges;
    scrollbar-color: var(--border) var(--canvas);
    scrollbar-width: thin;
  }
  /* The session view scrolls its own feed, so the pane never scrolls and
     keeps no scrollbar gutter: the session reaches the window's right edge. */
  .workspace :global(.hp-list-detail-detail) {
    overflow: hidden;
    scrollbar-gutter: auto;
  }
  .skip-link {
    position: fixed;
    top: -100px;
    left: calc(var(--space-4) + env(safe-area-inset-left));
    z-index: var(--layer-shell);
    padding: 14px 18px;
    border: 1px solid var(--muted);
    background: var(--canvas);
    color: var(--text);
  }
  .skip-link:focus {
    top: calc(var(--space-4) + env(safe-area-inset-top));
  }

  .rail {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    min-height: 100%;
    padding: 0 env(safe-area-inset-right) 0 env(safe-area-inset-left);
  }
  .rail-top {
    position: sticky;
    top: 0;
    z-index: var(--layer-sticky);
    background: var(--surface);
  }
  .rail-brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: calc(var(--space-6) + env(safe-area-inset-top)) var(--space-6) var(--space-5);
    /* Divides the header from the session list. */
    border-bottom: 1px solid var(--border);
  }
  /* The tree grows with its rows; the rail is the scroller. */
  .rail :global(.tree) {
    flex: 1 0 auto;
    overflow: visible;
  }
  /* Pulsing and focused rows sit at z-index 1; both sticky edges stay above them. */
  .rail-footer {
    position: sticky;
    bottom: 0;
    z-index: var(--layer-sticky);
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--space-3);
    padding: var(--space-4) var(--space-5) calc(var(--space-5) + env(safe-area-inset-bottom));
    border-top: 1px solid var(--border);
    background: var(--surface);
  }
  /* "Update now", while a new build waits, takes the first row, above New
     session; Usage and Settings share the last. */
  .rail-footer :global(.hp-button) {
    justify-content: center;
    gap: var(--space-2);
  }
  .rail-footer :global(.new-session),
  .rail-footer :global(.update) {
    grid-column: 1 / -1;
  }
  .rail :global(.hp-button .icon) {
    width: 17px;
    height: 17px;
  }

  /* A subagent's view covers its session in here (AgentView.svelte). */
  .content {
    position: relative;
    box-sizing: border-box;
    height: 100%;
    min-width: 0;
    min-height: 0;
  }
  .content:focus-visible {
    outline-offset: -5px;
  }

  @media (min-width: 900px) {
    .workspace :global(.hp-list-detail-list) {
      border-right: 1px solid var(--border);
    }
    .rail-brand {
      padding: 26px var(--space-6);
    }
    .rail-footer {
      grid-template-columns: 1fr;
      padding: 18px var(--space-5) calc(18px + env(safe-area-inset-bottom));
    }
    .rail-footer :global(.usage),
    .rail-footer :global(.settings),
    .rail-footer :global(.update) {
      justify-content: flex-start;
    }
    .rail-footer :global(.usage .icon),
    .rail-footer :global(.settings .icon),
    .rail-footer :global(.update .icon) {
      color: var(--muted);
    }
  }
  @media (min-width: 1200px) {
    .workspace {
      --list-detail-width: 312px;
    }
  }
  /* Keep the rail's list usable when a phone keyboard reduces the viewport. */
  @media (max-height: 650px) {
    .rail-brand {
      padding-top: calc(var(--space-4) + env(safe-area-inset-top));
      padding-bottom: var(--space-4);
    }
    .rail-footer {
      padding-top: var(--space-3);
      padding-bottom: calc(var(--space-3) + env(safe-area-inset-bottom));
    }
  }
</style>
