<script lang="ts">
  // The session's tree: every branch omp keeps, oldest entry first, opened
  // where the session is. The branch it is on stays at the left edge under a
  // solid line; a branch it left steps in, folded to one row that says when it
  // was last worked on. Agent and tool entries between two messages fold into
  // a run of steps (core/entry-tree.ts). Picking an entry asks, in a dialog
  // over the tree, and moves the session there; the tree then says how far the
  // move is, why it failed, or offers Cancel while the model summarizes. The
  // session view closes it once the session moved.
  import { Button, Checkbox, Dialog, ErrorState, Notice, Tag, delayed } from "@mystravil/hardpoint";
  import { flushSync, tick, untrack } from "svelte";
  import { EntryTree, type TreeRow } from "../../core/entry-tree";
  import {
    type Rewind,
    type SessionWork,
    type TreeFetch,
    type TreeNode,
    rewindPending,
    stopsText,
  } from "../../core/rewind";
  import { messageTime, timeFormatReader } from "../date-time";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import type { ControlHandlers } from "../handlers";

  interface Props {
    dialog: DialogState;
    sessionId: string;
    tree: TreeFetch | undefined;
    /** This phone's last move of the session. */
    rewind: Rewind | undefined;
    /** What a move stops now. */
    work: SessionWork;
    /** The message box holds a draft, which a move leaves there. */
    hasDraft: () => boolean;
    handlers: ControlHandlers;
  }

  let { dialog, sessionId, tree, rewind, work, hasDraft, handlers }: Props = $props();

  const KIND: Record<TreeNode["kind"], string> = {
    user: "You",
    assistant: "Agent",
    tool: "Tool",
    compaction: "Compacted",
    summary: "Summary",
    other: "Other",
  };
  /** The deepest indent drawn: branches of branches stay readable at 320px. */
  const DEPTH_MAX = 4;

  const clock = untrack(() => ({ schedule: handlers.schedule, now: handlers.now }));
  const timeFormat = $derived(timeFormatReader(handlers.appearance));

  // ---- The tree ---------------------------------------------------------------

  // Asked for each time it opens, and again while open once its answer was
  // lost with the link or the session moved at the desk.
  let wasOpen = false;
  $effect(() => {
    const opens = dialog.open && !wasOpen;
    wasOpen = dialog.open;
    const missing = tree === undefined || (tree.state === "pending" && tree.asked === undefined);
    if (dialog.open && (opens || missing)) untrack(() => handlers.rewind?.onTreeFetch(sessionId));
  });

  const loading = delayed(() => dialog.open && (tree === undefined || tree.state === "pending"), clock);
  const entries = $derived(tree?.state === "ready" ? new EntryTree(tree.nodes, tree.leaf) : undefined);
  const now = $derived.by(() => {
    void entries;
    return Date.now();
  });
  /** The runs and branches unfolded, by row key. */
  let unfolded = $state.raw<ReadonlySet<string>>(new Set());
  /** The row Tab reaches; undefined: where the session is. */
  let reached = $state<string>();
  $effect.pre(() => {
    const next = entries;
    untrack(() => {
      unfolded = new Set(next?.opened());
      reached = undefined;
    });
  });
  const rows = $derived(entries?.rows(unfolded) ?? []);
  /** An answer that lands while the loading line holds waits with it. */
  const listed = $derived(entries !== undefined && !loading.current);
  const tabStop = $derived(
    rows.some((row) => row.key === reached) ? reached : (rows.find(isHere) ?? rows.at(-1))?.key,
  );

  let list = $state<HTMLElement>();

  function isHere(row: TreeRow): boolean {
    return row.type === "start" || (row.type === "entry" && row.here);
  }

  /** The list opens where the session is, which takes the focus. */
  function landed(node: HTMLElement): void {
    void tick().then(() => {
      const here = node.querySelector<HTMLElement>('[aria-selected="true"]') ?? node.lastElementChild;
      if (!(here instanceof HTMLElement)) return;
      here.scrollIntoView({ block: "center" });
      if (node.closest('[role="dialog"]')?.contains(document.activeElement)) here.focus({ preventScroll: true });
    });
  }

  function toggle(key: string): void {
    const next = new Set(unfolded);
    if (!next.delete(key)) next.add(key);
    unfolded = next;
  }

  function choose(row: TreeRow): void {
    reached = row.key;
    if (row.type === "steps" || row.type === "branch") toggle(row.key);
    else if (row.type !== "start" && !stays(row)) pick(row.node);
  }

  /** Nothing to do there: the session is at it already. A user message is
   *  still a move, to before it. */
  function stays(row: TreeRow): boolean {
    return row.type === "start" || (row.type === "entry" && row.here && row.node.kind !== "user");
  }

  /** The tree's keys: up, down, Home and End move; right and left unfold and
   *  fold, or go in and out a level. Enter and Space choose, as a button's. */
  function keydown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const at = rows.findIndex((row) => row.key === tabStop);
    const row = rows[at];
    if (row === undefined) return;
    const folds = row.type === "steps" || row.type === "branch";
    let to = -1;
    if (event.key === "ArrowDown") to = Math.min(at + 1, rows.length - 1);
    else if (event.key === "ArrowUp") to = Math.max(at - 1, 0);
    else if (event.key === "Home") to = 0;
    else if (event.key === "End") to = rows.length - 1;
    else if (event.key === "ArrowRight") {
      if (folds && !row.open) toggle(row.key);
      else if (folds) to = at + 1;
    } else if (event.key === "ArrowLeft") {
      if (folds && row.open) toggle(row.key);
      else to = rows.findLastIndex((other, index) => index < at && other.level < row.level);
    } else return;
    event.preventDefault();
    const target = rows[to];
    if (target === undefined) return;
    reached = target.key;
    flushSync();
    list?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }

  // ---- The move ---------------------------------------------------------------

  const confirm = new DialogState((close) => handlers.onOverlay(close));
  let picked = $state.raw<TreeNode>();
  let summarize = $state(false);
  /** A draft was in the message box as the question opened. */
  let draft = $state(false);
  let cancel = $state<HTMLElement | null>(null);
  $effect(() => {
    if (!dialog.open) untrack(() => confirm.close());
  });

  const waits = $derived(rewindPending(rewind));
  const waitShown = delayed(() => waits, clock);
  /** The last move that had ended when the tree opened or an entry was
   *  picked: what became of it is said no more. */
  let settled = $state<string>();
  $effect.pre(() => {
    if (dialog.open)
      untrack(() => {
        settled = waits ? undefined : rewind?.clientId;
      });
  });
  const outcome = $derived(
    waitShown.current || rewind === undefined || waits || rewind.clientId === settled ? undefined : rewind,
  );
  const progress = $derived(
    rewind?.status === "cancelling"
      ? "Cancelling…"
      : rewind?.summarize
        ? "Summarizing the branch you leave…"
        : "Moving the session…",
  );

  const stops = $derived(stopsText(work));
  /** Moving there leaves entries behind; a move on along the same branch leaves none. */
  const leaves = $derived(
    picked !== undefined && entries !== undefined && !entries.isBelow(picked.id, entries.leaf),
  );

  function pick(node: TreeNode): void {
    if (waits) return;
    settled = rewind?.clientId;
    picked = node;
    summarize = false;
    draft = hasDraft();
    confirm.show();
  }

  function move(): void {
    const node = picked;
    if (node === undefined || waits) return;
    confirm.close();
    void handlers.rewind?.onRewind(
      sessionId,
      { entry: node.id },
      { stop: stops !== "", summarize: summarize && leaves },
    );
  }
</script>

{#snippet time(at: number | undefined, before = "")}
  {#if at !== undefined}
    {@const text = messageTime(at, timeFormat(), now)}
    <time class="time" datetime={text.iso} title={text.title}>{before}{text.text}</time>
  {/if}
{/snippet}

{#snippet chevron(open: boolean)}
  <svg class={["mark chevron", open && "is-open"]} viewBox="0 0 16 16" fill="none" aria-hidden="true"
    ><path d="m6 3 5 5-5 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" /></svg
  >
{/snippet}

{#snippet body(row: TreeRow)}
  {#if row.type === "start"}
    <span class="mark dot" aria-hidden="true"></span>
    <span class="words">Before the first message</span>
    <Tag as="span">Session is here</Tag>
  {:else if row.type === "steps"}
    {@render chevron(row.open)}
    <span class="words">{row.count} steps</span>
  {:else if row.type === "branch"}
    {@render chevron(row.open)}
    <span class="about">
      <span class="kind">Branch</span>
      <span>{row.entries} {row.entries === 1 ? "entry" : "entries"}</span>
      {@render time(row.at, "Last active ")}
    </span>
    <!-- Open, its first message stands below it. -->
    {#if !row.open}<span class="words">{row.text}</span>{/if}
  {:else if row.type === "tip"}
    <svg class="mark" viewBox="0 0 16 16" fill="none" aria-hidden="true"
      ><path d="M8 2v11M3 8l5 5 5-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" /></svg
    >
    <span class="words">Go to the end of this branch</span>
  {:else}
    <span class="mark dot" aria-hidden="true"></span>
    <span class="about">
      <span class="kind">{KIND[row.node.kind]}</span>
      {#if row.node.label !== undefined}<span class="label">{row.node.label}</span>{/if}
      {@render time(row.node.at)}
    </span>
    <span class="words">{row.node.text || (row.node.kind === "assistant" ? "No text" : "")}</span>
    {#if row.here}<Tag as="span">Session is here</Tag>{/if}
  {/if}
{/snippet}

{#snippet footer()}
  {#if waitShown.current}
    <p class="progress">{progress}</p>
    {#if rewind?.summarize}
      <Button
        variant="secondary"
        disabled={rewind.status !== "moving"}
        onclick={() => void handlers.rewind?.onRewindCancel(sessionId)}>Cancel</Button
      >
    {/if}
  {:else if outcome?.status === "cancelled"}
    <Notice class="outcome" role="status">Cancelled. The session did not move.</Notice>
  {:else if outcome?.status === "failed"}
    <Notice class="outcome" role="alert" tone="danger" title="The session did not move">{outcome.error}</Notice>
  {/if}
{/snippet}

<Dialog
  bind:open={dialog.open}
  class="tree-dialog"
  title="Session tree"
  description="Pick an entry to move the session there. The solid line is the branch it is on."
  closeLabel="Close session tree"
  fullscreen
  interactOutsideBehavior="close"
  actions={waitShown.current || outcome !== undefined ? footer : undefined}
>
  <p class="visually-hidden" role="status">
    {loading.current ? "Loading the session tree…" : waitShown.current ? progress : ""}
  </p>
  {#if loading.current}
    <p class="note" aria-hidden="true">Loading the session tree…</p>
  {:else if tree?.state === "error"}
    <ErrorState
      role="alert"
      title="Couldn't load the session tree"
      description={tree.error}
      onretry={() => handlers.rewind?.onTreeFetch(sessionId)}
    />
  {:else if listed && rows.length === 1 && rows[0]?.type === "start"}
    <p class="note">This session has no entries yet.</p>
  {:else if listed}
    {#if tree?.state === "ready" && tree.truncated}
      <p class="note">Only the newest {tree.nodes.length.toLocaleString()} entries show. Older ones are left out.</p>
    {/if}
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="tree"
      role="tree"
      aria-label="Entries of this session"
      aria-busy={waits}
      bind:this={list}
      onkeydown={keydown}
      {@attach landed}
    >
      {#each rows as row (row.key)}
        <button
          type="button"
          role="treeitem"
          class={[
            "row hp-focus-inset",
            `is-${row.type}`,
            row.type === "entry" && `of-${row.node.kind}`,
            row.type === "entry" && row.step && "is-step",
            row.active && "is-active",
            isHere(row) && "is-here",
          ]}
          style:--depth={Math.min(row.depth, DEPTH_MAX)}
          tabindex={row.key === tabStop ? 0 : -1}
          aria-level={row.level}
          aria-expanded={row.type === "steps" || row.type === "branch" ? row.open : undefined}
          aria-selected={isHere(row)}
          aria-disabled={stays(row) || (waits && row.type !== "steps" && row.type !== "branch") ? "true" : undefined}
          onclick={() => choose(row)}
        >
          {#each row.rails as rail (rail)}
            <span
              class={["rail", rail === 0 && "is-trunk"]}
              style:--rail={Math.min(rail, DEPTH_MAX)}
              aria-hidden="true"
            ></span>
          {/each}
          {@render body(row)}
        </button>
      {/each}
    </div>
  {/if}
</Dialog>

<Dialog
  bind:open={confirm.open}
  class="tree-confirm"
  title={picked?.kind === "user" ? "Go back to before this message?" : "Go on from this entry?"}
  onOpenAutoFocus={(event: Event) => {
    event.preventDefault();
    cancel?.focus();
  }}
>
  {#if picked}
    <blockquote class="picked"><span class="kind">{KIND[picked.kind]}</span> {picked.text}</blockquote>
    <p class="says">
      {#if picked.kind === "user"}
        {draft
          ? "The session goes back to before this message. Your draft stays in the message box."
          : "The session goes back to before this message, which goes into the message box to edit or send again."}
      {:else}
        Your next message follows this entry.
      {/if}
      {leaves ? "The branch it leaves stays in this tree." : ""} Files on the machine do not change.
    </p>
    {#if stops !== ""}
      <Notice tone="warn">{stops}</Notice>
    {/if}
    {#if leaves}
      <Checkbox
        bind:checked={summarize}
        label="Summarize the branch I leave"
        hint="Takes a moment and uses tokens."
      />
    {/if}
  {/if}
  {#snippet actions({ close })}
    <Button variant="secondary" bind:ref={cancel} onclick={close}>Cancel</Button>
    <Button variant="primary" onclick={move}>{stops === "" ? "Move here" : "Stop and move here"}</Button>
  {/snippet}
</Dialog>

<style>
  .note,
  .says,
  .progress {
    margin: 0;
  }
  .note {
    color: var(--muted);
  }
  :global(.tree-dialog .outcome) {
    flex: 1 1 100%;
  }
  .progress {
    flex: 1 1 0;
    align-self: center;
    min-width: 0;
  }

  /* Each row: its chain's line, a mark on it, then the entry. Rows far off
     screen are not laid out, so a session of thousands opens at once. */
  .tree {
    min-width: 0;
  }
  .row {
    --step: var(--space-5);
    --line: calc(var(--depth) * var(--step) + 7px);
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: var(--space-2);
    align-content: center;
    align-items: center;
    box-sizing: border-box;
    width: 100%;
    min-height: var(--control-height);
    margin: 0;
    padding: var(--space-1) var(--space-2) var(--space-1) calc(var(--line) + var(--space-4));
    border: 0;
    background: transparent;
    color: var(--muted);
    font: var(--type-dense) / 20px var(--sans);
    text-align: left;
    cursor: pointer;
    content-visibility: auto;
    contain-intrinsic-size: auto 44px;
    -webkit-tap-highlight-color: transparent;
  }
  .row[aria-disabled="true"] {
    cursor: default;
  }
  /* Inside an open run. */
  .row.is-step {
    padding-left: calc(var(--line) + var(--space-8));
  }
  .row::before,
  .rail {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--line);
    border-left: 1px dashed var(--border-control);
  }
  .rail {
    left: calc(var(--rail) * var(--step) + 7px);
  }
  .row.is-active::before,
  .rail.is-trunk {
    margin-left: -1px;
    border-left: 2px solid var(--text);
  }
  /* The session's branch ends where the session is. */
  .row.is-here::before {
    bottom: 50%;
  }
  @media (hover: hover) and (pointer: fine) {
    .row:not([aria-disabled="true"]):hover {
      background: var(--surface-hover);
    }
  }
  .row:not([aria-disabled="true"]):active {
    background: var(--surface-raised);
  }

  .mark {
    position: absolute;
    top: 50%;
    left: var(--line);
    width: 16px;
    height: 16px;
    translate: -50% -50%;
    background: var(--canvas);
    color: var(--text);
  }
  .dot {
    width: 5px;
    height: 5px;
    background: var(--border-control);
  }
  .is-active .dot {
    background: var(--text);
  }
  .of-user .dot {
    width: 9px;
    height: 9px;
    background: var(--text);
  }
  .is-here .dot {
    box-sizing: border-box;
    width: 13px;
    height: 13px;
    border: 3px solid var(--text);
    background: var(--canvas);
  }
  .chevron.is-open {
    rotate: 90deg;
  }

  .words {
    grid-column: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .about {
    grid-column: 1 / -1;
    display: flex;
    gap: var(--space-2);
    align-items: baseline;
    min-width: 0;
    font: 400 var(--type-label) / 16px var(--mono);
    white-space: nowrap;
  }
  .kind {
    flex: none;
    color: var(--muted);
    font-size: var(--type-label);
  }
  .time {
    flex: none;
    margin-left: auto;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  /* The name the user gave the entry at the desk. */
  .label {
    flex: 0 1 auto;
    min-width: 0;
    padding: 0 var(--space-1);
    overflow: hidden;
    border: 1px solid var(--border-control);
    color: var(--text);
    text-overflow: ellipsis;
  }

  /* The user's own messages are what a reader looks for. */
  .of-user {
    padding-block: var(--space-3);
    color: var(--text);
    font-size: var(--type-body);
    font-weight: 500;
    line-height: 22px;
  }
  .of-user .kind,
  .is-branch .kind {
    color: var(--text);
    font-weight: 600;
  }
  .of-user .words {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  /* A branch of a branch leaves little room for a date with its day. */
  .is-branch .about {
    flex-wrap: wrap;
  }
  .is-branch,
  .is-tip,
  .is-here {
    color: var(--text);
  }

  .picked {
    display: -webkit-box;
    margin: 0;
    padding-left: var(--space-3);
    overflow: hidden;
    border-left: 2px solid var(--border-control);
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow-wrap: anywhere;
  }
</style>
