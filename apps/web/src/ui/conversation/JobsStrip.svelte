<script lang="ts">
  // The session's work, between the conversation and the composer, one row
  // high: the todo list's progress, then a tile per piece of work running
  // (a subagent, an async job, a `task` call), each with its name, what it
  // does now and how long it has run. A tile that finishes stays a moment
  // marked with its end, then fades and goes; more tiles than fit scroll sideways.
  // The row never grows with the work: it shows while there is any (or a
  // session lists subagents or todos) and, once shown, keeps its place until
  // the turn ends. Tapping opens the todo list, or the agent tree, where a
  // subagent opens its transcript. A running async job also has Stop when
  // the session's controls list `cancelJob`; it asks first. Hidden for an
  // ended session. The contract is in running-work.ts.
  import { Button } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import { timeFormatReader } from "../date-time";
  import ConfirmDialog from "../dialogs/ConfirmDialog.svelte";
  import { ConfirmQuestion } from "../dialogs/confirm-question.svelte";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import { agentActivityText } from "../session-status";
  import AgentsSheet from "./AgentsSheet.svelte";
  import TodoSheet from "./TodoSheet.svelte";
  import {
    type JobsStripProps,
    type WorkOutcome,
    type WorkTile,
    WorkTiles,
    elapsedText,
    runningWork,
    tilePhase,
    todoProgress,
    workOutcome,
  } from "./running-work";

  let { transcript, ended, turn, visible, agentView, sessionId, controls, handlers }: JobsStripProps = $props();

  const todoSheet = new DialogState((close) => handlers.onOverlay(close));
  const agentsSheet = new DialogState((close) => handlers.onOverlay(close));
  const cancelConfirm = new ConfirmQuestion((close) => handlers.onOverlay(close));
  /** The host can stop one job of this session, and this app can ask it to. */
  const canCancel = $derived(controls.has("cancelJob") && handlers.onCancelJob !== undefined);

  const agents = $derived(ended ? [] : (transcript?.agents ?? []));
  const subs = $derived(agents.filter((agent) => agent.kind === "sub"));
  const timeFormat = $derived(timeFormatReader(handlers.appearance));
  const running = $derived(
    runningWork(transcript?.jobs?.running ?? [], transcript?.entries ?? [], transcript?.agents, ended, (agent) =>
      agentActivityText(agent, timeFormat(), Date.now()),
    ),
  );
  const progress = $derived(ended ? undefined : todoProgress(transcript?.todos));

  /** Ids of the jobs this strip asked the host to stop (see `workOutcome`). */
  const stopped = new Set<string>();
  /** This phone's clock as the tiles last moved; bumped as a finished tile changes phase. */
  let clock = $state(Date.now());
  const tiles = new WorkTiles();
  const shownTiles = $derived.by(() => {
    void clock;
    return tiles.update(running, Date.now(), (key) => workOutcome(key, transcript, stopped));
  });
  // A stopped job's mark goes once its tile is gone.
  $effect(() => {
    const keys = new Set(shownTiles.map((tile) => tile.key));
    untrack(() => {
      for (const id of stopped) if (!keys.has(`job:${id}`)) stopped.delete(id);
    });
  });
  // A finished tile moves on (marked, fading, gone) on its own schedule.
  $effect(() => {
    void shownTiles;
    const wait = untrack(() => tiles.nextChange(Date.now()));
    if (wait === undefined) return;
    const timer = setTimeout(() => {
      clock = Date.now();
    }, wait + 1);
    return () => clearTimeout(timer);
  });

  /** Subagents listed, none running: one tile opens the tree. */
  const summary = $derived(subs.length > 0 && !shownTiles.some((tile) => tile.agentId !== undefined));
  const hasWork = $derived(progress !== undefined || shownTiles.length > 0 || subs.length > 0);
  /** Shown during this turn: it keeps its place until the turn ends. */
  let heldTurn = $state(false);
  $effect(() => {
    if (!turn) heldTurn = false;
    else if (hasWork) heldTurn = true;
  });
  const shown = $derived(!ended && (hasWork || (heldTurn && turn)));

  /** Bumped once a second while a running tile counts its time. */
  let tick = $state(0);
  const now = $derived.by(() => {
    void tick;
    void shownTiles;
    return Date.now();
  });
  const ticking = $derived(
    visible && shownTiles.some((tile) => tile.finished === undefined && tile.startMs !== undefined),
  );
  $effect(() => {
    if (!ticking) return;
    const timer = setInterval(() => {
      tick += 1;
    }, 1000);
    return () => clearInterval(timer);
  });

  $effect(() => {
    if (!visible || ended)
      untrack(() => {
        todoSheet.close();
        agentsSheet.close();
        cancelConfirm.close();
      });
  });

  /** Stop's first tap asks; the second stops the job. A frame the link could not take leaves the job running. */
  function askCancel(jobId: string, label: string): void {
    void cancelConfirm.ask(`${label} stops now. What it already did stays.`).then(async (confirmed) => {
      if (!confirmed) return;
      stopped.add(jobId);
      if (!(await handlers.onCancelJob?.(sessionId, jobId))) stopped.delete(jobId);
    });
  }

  function elapsed(tile: WorkTile): string {
    if (tile.startMs === undefined) return "";
    return elapsedText((tile.finished?.at ?? now) - tile.startMs);
  }

  /** How a finished tile reads, and its mark; a stopped one has none. */
  const ENDS: Record<WorkOutcome, { text: string; mark: string }> = {
    done: { text: "Done", mark: "✓" },
    failed: { text: "Failed", mark: "✕" },
    stopped: { text: "Stopped", mark: "" },
  };

  function line(tile: WorkTile): string {
    return tile.finished === undefined ? (tile.activity ?? tile.type) : ENDS[tile.finished.outcome].text;
  }
</script>

{#snippet tileBody(name: string, meta: string, text: string, outcome: WorkOutcome | undefined)}
  <span class="tile-head">
    <span class="tile-name">{name}</span>
    <span class="tile-meta hp-mono hp-num">{meta}</span>
  </span>
  <span class={["tile-line", outcome && `is-${outcome}`]}>
    {#if outcome && ENDS[outcome].mark}<span class="tile-check" aria-hidden="true">{ENDS[outcome].mark}</span
      >{/if}{text}
  </span>
{/snippet}

<div class="jobs-strip" role="region" aria-label="Running work" hidden={!shown}>
  <ul class="jobs-strip-list">
    {#if progress !== undefined}
      <li class="tile-item">
        <button type="button" class="tile" aria-haspopup="dialog" onclick={() => todoSheet.show()}>
          {@render tileBody(
            "To-do",
            `${progress.done}/${progress.total}`,
            progress.current ?? (progress.done === progress.total ? "All done" : "Nothing in progress"),
            undefined,
          )}
        </button>
      </li>
    {/if}
    {#each shownTiles as tile (tile.key)}
      {@const phase = tilePhase(tile, now)}
      {@const cancelable = canCancel && tile.jobId !== undefined && tile.finished === undefined}
      <li class={["tile-item", phase === "fading" && "is-fading", cancelable && "has-cancel"]}>
        {#if subs.length > 0}
          <button type="button" class="tile" aria-haspopup="dialog" onclick={() => agentsSheet.show()}>
            {@render tileBody(tile.label, elapsed(tile), line(tile), tile.finished?.outcome)}
          </button>
        {:else}
          <div class="tile">
            {@render tileBody(tile.label, elapsed(tile), line(tile), tile.finished?.outcome)}
          </div>
        {/if}
        {#if cancelable && tile.jobId !== undefined}
          {@const jobId = tile.jobId}
          <Button
            variant="tertiary"
            tone="danger"
            aria-label={`Stop job ${tile.label}`}
            onclick={() => askCancel(jobId, tile.label)}>Stop</Button
          >
        {/if}
      </li>
    {/each}
    {#if summary}
      <li class="tile-item">
        <button type="button" class="tile" aria-haspopup="dialog" onclick={() => agentsSheet.show()}>
          {@render tileBody("Subagents", `${subs.length}`, "None running", undefined)}
        </button>
      </li>
    {/if}
    {#if !hasWork}
      <li class="tile-item tile-empty">No work running</li>
    {/if}
  </ul>
</div>

<TodoSheet dialog={todoSheet} phases={transcript?.todos ?? []} />
<AgentsSheet dialog={agentsSheet} {agents} {visible} {agentView} timeFormat={timeFormat()} />
<ConfirmDialog
  dialog={cancelConfirm.dialog}
  title="Stop this job?"
  action="Stop job"
  detail={cancelConfirm.detail}
  onconfirm={cancelConfirm.confirm}
/>

<style>
  /* One row of tiles, the same height whatever runs: work coming and going
     never moves the composer. Running work stays neutral: no status hue; only
     work that failed has the error's. */
  .jobs-strip {
    border-bottom: 1px solid var(--border);
  }
  .jobs-strip-list {
    display: flex;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-1) calc(var(--space-3) + env(safe-area-inset-right)) var(--space-1)
      calc(var(--space-3) + env(safe-area-inset-left));
    overflow-x: auto;
    list-style: none;
    scroll-snap-type: x proximity;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--surface);
  }
  @media (min-width: 900px) {
    .jobs-strip-list {
      padding-inline: var(--session-bar-left) var(--session-bar-right);
    }
  }
  .tile-item {
    flex: 0 0 auto;
    max-width: min(78%, 320px);
    scroll-snap-align: start;
    transition: opacity var(--dur-expand) var(--settle);
  }
  /* The only tile takes the row. */
  .tile-item:only-child {
    flex: 1 1 auto;
    max-width: 100%;
  }
  .tile-item.is-fading {
    opacity: 0;
  }
  /* The tile and its Cancel share the item; the tile gives way first. */
  .tile-item.has-cancel {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .tile-item.has-cancel .tile {
    flex: 1 1 auto;
    width: auto;
    min-width: 0;
  }
  .tile-item.has-cancel > :global(button:last-child) {
    flex: none;
  }
  .tile {
    display: flex;
    flex-direction: column;
    justify-content: center;
    box-sizing: border-box;
    width: 100%;
    min-width: 9em;
    height: var(--control-height);
    margin: 0;
    padding: 0 var(--space-2);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    -webkit-tap-highlight-color: transparent;
  }
  button.tile {
    cursor: pointer;
  }
  @media (hover: hover) and (pointer: fine) {
    button.tile:hover {
      background: var(--surface-hover);
    }
  }
  button.tile:active {
    background: var(--surface-raised);
  }
  .tile-head {
    display: flex;
    gap: var(--space-2);
    align-items: baseline;
    min-width: 0;
  }
  .tile-name,
  .tile-line {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tile-name {
    flex: 1 1 auto;
    min-width: 0;
    font-size: var(--type-caption);
    line-height: 16px;
  }
  .tile-meta {
    flex: none;
    color: var(--muted);
    font-size: var(--type-label);
    line-height: 16px;
  }
  .tile-line {
    color: var(--muted);
    font-size: var(--type-label);
    line-height: 16px;
  }
  .tile-check {
    margin-right: var(--space-1);
    color: var(--ok);
  }
  .tile-line.is-failed,
  .is-failed .tile-check {
    color: var(--danger);
  }
  .tile-empty {
    display: flex;
    align-items: center;
    height: var(--control-height);
    color: var(--muted);
    font-size: var(--type-caption);
  }
</style>
