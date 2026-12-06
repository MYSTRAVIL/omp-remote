<script lang="ts" module>
  import type { ResumeChoice } from "./past-sessions";

  /** The window's timer, as `ControlHandlers.schedule` defaults to. */
  function windowSchedule(fn: () => void, ms: number): () => void {
    const timer = window.setTimeout(fn, ms);
    return () => window.clearTimeout(timer);
  }

  /** What the open list asked its machine (cwd undefined: every project), and
   *  whether the ask reached it. */
  interface Ask {
    readonly machineId: string;
    readonly cwd: string | undefined;
    readonly sent: boolean;
  }

  /** A stored session as its row shows it. */
  interface Row {
    readonly choice: ResumeChoice;
    /** The row's folder name; listed for every project only. */
    readonly project: string | undefined;
    readonly label: string;
  }
</script>

<script lang="ts">
  // New session > Past sessions: a toggle under the project, then the chosen
  // project's stored sessions, or every project's, each row a tap to resume,
  // with a filter box over them (title and project, any case). An older
  // host-agent, or a lost answer, never replies, so after PAST_ANSWER_MS the
  // list says so and offers Retry instead of loading for ever; a late answer
  // still lists. "Loading past sessions…" shows only once the wait has lasted
  // past Hardpoint's skeleton delay, and once shown it holds the skeleton hold,
  // the answer waiting with it, so it never flashes and never flips to the
  // answer at once. Props: `PastSessionsProps`.
  import { Button, TextField, delayed } from "@mystravil/hardpoint";
  import { displayTitle } from "@omp-remote/protocol";
  import { onDestroy, untrack } from "svelte";
  import { timeAgo } from "../../core/time-format";
  import { PAST_ANSWER_MS, type PastSessionsProps, pastSessionMatches, projectName } from "./past-sessions";

  let {
    machineId,
    cwd,
    history,
    schedule = windowSchedule,
    now,
    disabled = false,
    offline = false,
    onResume,
    toggleRef = $bindable(null),
  }: PastSessionsProps = $props();

  const uid = $props.id();

  /** The open list's ask; undefined while closed. */
  let past = $state.raw<Ask | undefined>();
  /** No answer came for `past` within PAST_ANSWER_MS. */
  let timedOut = $state(false);
  /** Drops `past`'s pending deadline. */
  let cancelDeadline: (() => void) | undefined;
  /** The filter box's text; cleared when the list closes. */
  let filter = $state("");

  const supportsAll = $derived(history?.allProjects(machineId) === true);
  /**
   * `past` while it still fits the chosen machine and project. A list for
   * one project leaves with that project; a list for every project only with
   * the machine, or once its agent stops saying it can list them (an older
   * one replaced it).
   */
  const current = $derived(
    past !== undefined &&
      history !== undefined &&
      past.machineId === machineId &&
      (past.cwd === undefined ? supportsAll : past.cwd === cwd)
      ? past
      : undefined,
  );
  const allProjects = $derived(current?.cwd === undefined);
  /** The answer, undefined until one lands. `history` is assigned on every
   *  draw, so this reads the store afresh each time. */
  const entries = $derived(
    current?.sent ? history?.entries(current.machineId, current.cwd) : undefined,
  );
  /** An ask is out and nothing came back yet, in time. */
  const waiting = $derived(current?.sent === true && entries === undefined && !timedOut);
  /** The wait has lasted past the skeleton delay (on the owner's clock): the
   *  list says it is loading, and stays so for the skeleton hold. */
  const loadingLine = delayed(() => waiting, {
    schedule: untrack(() => schedule),
    now: untrack(() => now),
  });
  const held = $derived(loadingLine.current);
  /** The answer as the list shows it: while the loading text is held, the
   *  answer waits too, so rows or "none" never replace it within the hold. */
  const shown = $derived(held ? undefined : entries);
  /** Nothing came back in time, or the ask never left: Retry asks again. */
  const stalled = $derived(
    current !== undefined && shown === undefined && (timedOut || !current.sent),
  );
  const status = $derived.by(() => {
    if (current === undefined) return "";
    if (!current.sent)
      return "Could not reach this machine. Check the connection, then try again.";
    if (shown === undefined) {
      if (timedOut) return "No answer from this machine. It may be busy or need an update.";
      return held ? "Loading past sessions…" : "";
    }
    if (shown.length > 0)
      return rows.length > 0 && shownRows.length === 0 ? `No past sessions match “${filter.trim()}”.` : "";
    return allProjects ? "No past sessions on this machine." : "No past sessions in this project.";
  });
  /** A list still loading is empty, never the last project's. */
  const rows: Row[] = $derived.by(() => {
    const ask = current;
    if (ask === undefined || shown === undefined) return [];
    const at = Date.now();
    return shown.flatMap((entry) => {
      // An all-projects row names its own folder; a one-project row is the project's.
      const folder = entry.cwd ?? ask.cwd;
      if (folder === undefined) return [];
      // Untitled: the id's first characters name it.
      const title = displayTitle(entry.title ?? "") || entry.sessionId.slice(0, 8);
      const ago = timeAgo(entry.lastActiveAt, at);
      const project = ask.cwd === undefined ? projectName(folder) : undefined;
      return [
        {
          choice: { machineId: ask.machineId, cwd: folder, sessionId: entry.sessionId, title, ago },
          project,
          label:
            project === undefined
              ? `${title}, last active ${ago}`
              : `${title}, ${project}, last active ${ago}`,
        },
      ];
    });
  });
  /** The rows the filter box lets through. */
  const shownRows = $derived(rows.filter((row) => pastSessionMatches(row.choice, filter)));

  function close(): void {
    cancelDeadline?.();
    cancelDeadline = undefined;
    past = undefined;
    filter = "";
  }

  /** Ask `machine` for `folder`'s stored sessions, or every project's when
   *  `folder` is undefined, and wait PAST_ANSWER_MS for the answer. */
  function ask(machine: string, folder: string | undefined): void {
    if (history === undefined) return;
    cancelDeadline?.();
    cancelDeadline = undefined;
    const next: Ask = { machineId: machine, cwd: folder, sent: history.request(machine, folder) };
    past = next;
    timedOut = false;
    if (!next.sent) return;
    cancelDeadline = schedule(() => {
      if (current !== next || history?.entries(machine, folder) !== undefined) return;
      timedOut = true;
    }, PAST_ANSWER_MS);
  }

  /** Open the list for the chosen project, or for every project when none is
   *  chosen and the agent can say; or close it. */
  function toggle(): void {
    if (disabled || history === undefined) return;
    if (current !== undefined) close();
    else if (cwd || supportsAll) ask(machineId, cwd || undefined);
  }

  /** Switch the open list between every project and the chosen one. */
  function toggleScope(): void {
    const open = current;
    if (disabled || open === undefined) return;
    // Back to one project needs a project chosen.
    if (open.cwd !== undefined) ask(open.machineId, undefined);
    else if (cwd) ask(open.machineId, cwd);
  }

  function retry(): void {
    if (!disabled && current !== undefined) ask(current.machineId, current.cwd);
  }

  function resume(choice: ResumeChoice): void {
    if (disabled) return;
    close();
    onResume(choice);
  }

  // The chosen machine or project moved away from the open list: close it.
  $effect(() => {
    if (past !== undefined && current === undefined) close();
  });
  onDestroy(() => cancelDeadline?.());
</script>

{#if history}
  <div class="past">
    <Button
      type="button"
      bind:ref={toggleRef}
      aria-expanded={current !== undefined}
      aria-controls="{uid}-panel"
      title="Resume a stored session"
      disabled={disabled || offline || (!cwd && !supportsAll)}
      onclick={toggle}>Past sessions</Button
    >
    <div id="{uid}-panel" class="panel" hidden={current === undefined} aria-busy={held}>
      {#if current !== undefined && supportsAll}
        <Button
          type="button"
          aria-pressed={allProjects}
          title="List the sessions of every project on this machine"
          disabled={disabled || (allProjects && !cwd)}
          onclick={toggleScope}>All projects</Button
        >
      {/if}
      {#if rows.length > 0}
        <TextField
          bind:value={filter}
          type="search"
          label="Filter past sessions"
          labelHidden
          clearLabel="Clear filter"
          placeholder="Filter by title or project"
          autocomplete="off"
          spellcheck={false}
          {disabled}
        />
      {/if}
      <p class="hp-caption status" role="status" hidden={status === ""}>{status}</p>
      {#if stalled}
        <Button type="button" {disabled} onclick={retry}>Retry</Button>
      {/if}
      {#if shownRows.length > 0}
        <ul aria-label="Past sessions">
          {#each shownRows as row (row.choice.sessionId)}
            <li>
              <button
                type="button"
                class="row hp-focus-inset"
                aria-label={row.label}
                {disabled}
                onclick={() => resume(row.choice)}
              >
                <span class="title">{row.choice.title}</span>
                {#if row.project !== undefined}
                  <span class="detail project" title={row.choice.cwd}>{row.project}</span>
                {/if}
                <span class="detail">{row.choice.ago}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
{/if}

<style>
  .past,
  .panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .panel[hidden] {
    display: none;
  }
  /* Buttons keep their label's width. */
  .past > :global(.hp-button),
  .panel > :global(.hp-button) {
    align-self: flex-start;
  }
  /* All projects, while the list shows every project. */
  .panel > :global(.hp-button[aria-pressed="true"]) {
    border-color: var(--accent);
  }
  .status {
    margin: 0;
    color: var(--muted);
  }
  /* The rows sit in a bordered well that scrolls on its own. */
  ul {
    max-height: 320px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
    border: 1px solid var(--border);
  }
  li + li {
    border-top: 1px solid var(--border);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    box-sizing: border-box;
    width: 100%;
    min-height: var(--control-height);
    padding: var(--space-2) var(--space-3);
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--type-body);
    text-align: start;
    cursor: pointer;
  }
  .row:active:not(:disabled) {
    background: var(--surface-raised);
  }
  .row:disabled {
    color: var(--muted);
    cursor: not-allowed;
  }
  @media (hover: hover) and (pointer: fine) {
    .row:hover:not(:disabled, :active) {
      background: var(--surface-hover);
    }
  }
  .title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail {
    flex: none;
    color: var(--muted);
    font-size: var(--type-caption);
    white-space: nowrap;
  }
  /* Every project: each row names its folder on a line of its own. */
  .project {
    order: 3;
    flex: 1 0 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
