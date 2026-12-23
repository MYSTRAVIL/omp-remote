<script lang="ts">
  // One machine in the rail. Its heading is the parent row: the name one
  // weight heavier than a session title, the count, and a chevron that
  // folds its projects shut or opens them again (kept on this device). It
  // also says whether its list is on its way ("Updating…", "Connecting…"
  // for a machine just paired) or the machine is offline.
  // Under it, indented: the pinned block, each project, and "Recently ended",
  // folded by default. Each project's heading ends in a + that starts New
  // session in that project. Keyed by machineId in the rail, so the fold and
  // focus survive every redraw. Unfolding the machine or "Recently ended"
  // opens it as Hardpoint's Disclosure opens; folding cuts. The machine, a
  // project's block and "Recently ended" fade in when they come and out when
  // they go, while `live` says so; a block fades as one, its rows with it.
  import { type PendingClock, type PendingSchedule, delayed } from "@mystravil/hardpoint";
  import { enter, listed } from "@mystravil/hardpoint/motion";
  import { tick, untrack } from "svelte";
  import type { CollapsedMachines } from "../../core/collapsed-machines";
  import ProjectIcon from "./ProjectIcon.svelte";
  import SessionRow from "./SessionRow.svelte";
  import type { MachineView } from "./tree-view";

  interface Props {
    machine: MachineView;
    /** Machines folded shut on this device; the heading folds this one. */
    folds: CollapsedMachines;
    /**
     * While the rail's first list staggers in, the place of each of this
     * machine's parts that enters: `machine` (its heading), a project's key
     * (that project's block: heading and list), `ended` (the "Recently
     * ended" block) and `row:` and a session id (that row). Undefined:
     * nothing enters.
     */
    entering?: ReadonlyMap<string, number>;
    /**
     * Whether a part arriving or leaving now fades (Hardpoint's `listed`):
     * asked at each change, as the rail decides it.
     */
    live(): boolean;
    /** Open a row's session. */
    onselect(sessionId: string): void;
    /** A project heading's + was tapped: New session in `root`, the
     *  project's own directory (undefined when the machine named none). */
    onnewsession(root: string | undefined): void;
    /** Fold "Recently ended" shut, or open it. */
    ontoggleended(): void;
    /** Times "Updating…" (`ControlHandlers.schedule`); the window's timer when undefined. */
    schedule?: PendingSchedule | undefined;
    /** The clock `schedule` runs on (`ControlHandlers.now`). */
    now?: PendingClock | undefined;
  }

  let { machine, folds, entering, live, onselect, onnewsession, ontoggleended, schedule, now }: Props =
    $props();

  const uid = $props.id();
  /** "Updating…" and the dimmed rows: its list on the way has lasted past Hardpoint's skeleton
   *  delay, so a snapshot that lands at once never flashes them, and once shown they stay the
   *  hold. Until then the cached rows read as current. */
  const updating = delayed(() => machine.updating, {
    schedule: untrack(() => schedule),
    now: untrack(() => now),
  });
  let collapsed = $state(untrack(() => folds.has(machine.machineId)));
  const ended = $derived(machine.ended.length);
  let projects = $state<HTMLElement>();
  let endedSessions = $state<HTMLElement>();

  async function toggleMachine(): Promise<void> {
    collapsed = folds.toggle(machine.machineId);
    if (collapsed) return;
    await tick();
    if (projects !== undefined && !collapsed) enter(projects, "expand");
  }

  async function toggleEnded(): Promise<void> {
    const opening = !machine.endedOpen;
    ontoggleended();
    if (!opening) return;
    await tick();
    if (endedSessions !== undefined && machine.endedOpen) enter(endedSessions, "expand");
  }
</script>

<section
  class="machine-group"
  aria-labelledby="{uid}-name"
  data-syncing={updating.current ? "" : undefined}
  data-offline={machine.offline === undefined ? undefined : ""}
  in:listed={{ live }}
  out:listed={{ live }}
>
  <h2
    class={["machine-heading", entering?.has("machine") && "hp-enter"]}
    style:--i={entering?.get("machine")}
  >
    <button
      type="button"
      class="machine-toggle"
      aria-expanded={!collapsed}
      aria-controls="{uid}-projects"
      onclick={toggleMachine}
    >
      <svg
        class="machine-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="square"
        aria-hidden="true"><path d="M3 4h18v13H3zM8 21h8m-4-4v4" /></svg
      >
      <!-- The status drops under the name when one line cannot hold both, so
           a name that fits its line is not broken to make room for it. -->
      <span class="machine-title">
        <span class="machine" id="{uid}-name">{machine.label}</span>
        <span
          class="machine-updating"
          hidden={!updating.current}
          title={machine.connecting
            ? "Just paired. Its sessions appear when it reports in."
            : "Showing this machine's last known list until it reports in."}
          >{machine.connecting ? "Connecting…" : "Updating…"}</span
        >
        <span
          class="machine-offline"
          hidden={machine.offline === undefined}
          title="Not connected to the relay. Its last known sessions stay listed until it reconnects."
          >{machine.offline ?? "Offline"}</span
        >
      </span>
      <span
        class="machine-count"
        hidden={machine.total === 0}
        aria-label="{machine.total} {machine.total === 1 ? 'session' : 'sessions'}">{machine.total}</span
      >
      <svg
        class="chevron"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="square"
        aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg
      >
    </button>
  </h2>
  <div class="machine-projects" id="{uid}-projects" hidden={collapsed} bind:this={projects}>
    {#if machine.total === 0 && machine.offline !== undefined}
      <p class="machine-offline-note">It reconnects on its own when it is on.</p>
    {/if}
    {#each machine.projects as project, index (project.key)}
      <!-- A project enters as one block: its bordered list fades in with its heading, not before. -->
      <section
        class={["project-group", project.pinned && "is-pinned", entering?.has(project.key) && "hp-enter"]}
        style:--i={entering?.get(project.key)}
        aria-labelledby="{uid}-project-{index}"
        in:listed={{ live }}
        out:listed={{ live }}
      >
        <h3 class={["project", project.icon && "has-icon", !project.pinned && "has-new"]}>
          {#if project.pinned}
            <svg
              class="pin"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="square"
              aria-hidden="true"><path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" /></svg
            >
          {/if}
          <ProjectIcon icon={project.icon} />
          <!-- The section is named by the project alone, not by the + too. -->
          <span class="project-label" id="{uid}-project-{index}">{project.name}</span>
          {#if !project.pinned}
            <button
              type="button"
              class="project-new"
              aria-label="New session in {project.name}"
              title="New session in {project.name}"
              onclick={() => onnewsession(project.root)}
              ><svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="square"
                aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg
              ></button
            >
          {/if}
        </h3>
        <div class="project-sessions">
          {#each project.rows as row (row.id)}
            <SessionRow {row} {live} {onselect} enter={entering?.get(`row:${row.id}`)} />
          {/each}
        </div>
      </section>
    {/each}
    {#if ended > 0}
      <section
        class={["project-group", "is-ended", entering?.has("ended") && "hp-enter"]}
        style:--i={entering?.get("ended")}
        aria-labelledby="{uid}-ended"
        in:listed={{ live }}
        out:listed={{ live }}
      >
        <h3 class="project" id="{uid}-ended">
          <button
            type="button"
            class="ended-toggle"
            aria-expanded={machine.endedOpen}
            aria-controls="{uid}-ended-sessions"
            onclick={toggleEnded}
          >
            <span class="project-label">Recently ended</span>
            <span
              class="machine-count"
              aria-label="{ended} ended {ended === 1 ? 'session' : 'sessions'}">{ended}</span
            >
            <svg
              class="chevron"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="square"
              aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg
            >
          </button>
        </h3>
        <div
          class="project-sessions"
          id="{uid}-ended-sessions"
          hidden={!machine.endedOpen}
          bind:this={endedSessions}
        >
          {#each machine.ended as row (row.id)}
            <SessionRow {row} {live} {onselect} enter={entering?.get(`row:${row.id}`)} />
          {/each}
        </div>
      </section>
    {/if}
  </div>
</section>

<style>
  .machine-group + :global(.machine-group) {
    margin-top: calc(var(--space-6) * var(--density));
    padding-top: calc(var(--space-6) * var(--density));
    border-top: 1px solid var(--border);
  }
  .machine-heading {
    margin: 0;
    font: inherit;
  }

  /* The whole heading folds the machine's projects shut or opens them
     again: 36px on fine pointers, 44px on touch. */
  .machine-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    box-sizing: border-box;
    width: 100%;
    min-height: var(--control-height);
    margin: 0;
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .machine-icon {
    flex: none;
    width: 18px;
    height: 18px;
    color: var(--muted);
  }
  .chevron {
    flex: none;
    width: 14px;
    height: 14px;
    color: var(--muted);
    transform: rotate(90deg);
    transition: transform var(--dur-hover) var(--settle);
  }
  [aria-expanded="false"] > .chevron {
    transform: none;
  }
  /* The name and its status share the line up to the count. The status sits
     at the line's end, or drops under the name, still at the end, when the
     line cannot hold both. */
  .machine-title {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: center;
    column-gap: var(--space-2);
    min-width: 0;
  }
  /* The parent of the rows below: body size, a phone's session title size
     and above the desktop's dense titles, one weight heavier than a title,
     as Hardpoint's body-size headings are. */
  .machine {
    min-width: 0;
    color: var(--text);
    font-size: var(--type-body);
    font-weight: 600;
    line-height: 22px;
    overflow-wrap: anywhere;
  }
  .machine-count,
  .machine-updating,
  .machine-offline {
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--type-label);
    line-height: 16px;
  }
  .machine-count {
    margin-left: auto;
    padding-left: var(--space-2);
    text-align: right;
  }
  /* Sits just left of the count, which keeps its place when the label clears. */
  .machine-updating,
  .machine-offline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    white-space: nowrap;
  }
  .machine-updating[hidden],
  .machine-offline[hidden],
  .machine-count[hidden] {
    display: none;
  }
  .machine-updating::before {
    content: "";
    width: 6px;
    height: 6px;
    background: var(--accent);
    animation: pending-pulse var(--dur-pulse) ease-in-out infinite;
  }
  /* A hollow mark: nothing is on its way from an offline machine. Offline is
     neither an error nor a wait on you, so it stays muted. */
  .machine-offline::before {
    content: "";
    width: 6px;
    height: 6px;
    border: 1px solid currentColor;
  }
  /* A machine that is off and has nothing listed says what it will do, on
     the project headings' text edge. */
  .machine-offline-note {
    margin: 0;
    padding: 2px var(--space-2) var(--space-3);
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
  }

  /* Its projects and rows sit one step in from the heading, so they read as
     the machine's contents. Rows awaiting a live snapshot stay fully usable;
     the fade only hints they may change. */
  .machine-projects {
    padding-left: var(--space-4);
    transition: opacity 0.2s var(--settle);
  }
  [data-syncing] > .machine-projects {
    opacity: 0.86;
  }
  /* An offline machine's last known sessions stay open to read, dimmed. */
  [data-offline] > .machine-projects {
    opacity: 0.7;
  }

  .project-group {
    margin-top: calc(var(--space-3) * var(--density));
  }
  .project {
    margin: 0;
    padding: 0 var(--space-2) 6px;
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--type-label);
    font-weight: 400;
    line-height: 16px;
    overflow-wrap: anywhere;
  }
  /* The pinned block heads its machine; a pin glyph marks it apart from a
     project that happens to share its name. A project's own icon sits the
     same way, in the line's 16px, so it never moves the rows below. */
  .is-pinned .project,
  .project.has-icon,
  .project.has-new {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .pin {
    flex: none;
    width: 12px;
    height: 12px;
  }
  /* A project's +, at the end of its heading's line, on the rows' right
     edge. Its hit area reaches 6px up into the gap above the heading and
     6px down over the heading's bottom padding, centred on the name: 28px
     keeps the 16px line on a fine pointer; the 44px touch target makes the
     line 32px. */
  .project-new {
    flex: none;
    display: grid;
    place-items: center;
    box-sizing: border-box;
    width: max(28px, var(--hit-target));
    height: max(28px, var(--hit-target));
    margin: -6px calc(-1 * var(--space-2)) -6px auto;
    padding: 0;
    border: 0;
    background: none;
    color: var(--muted);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .project-new:hover {
    color: var(--text);
  }
  .project-new svg {
    width: 14px;
    height: 14px;
  }
  .project-sessions {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .project-sessions > :global(* + *) {
    border-top: 1px solid var(--border);
  }
  .project-sessions[hidden] {
    display: none;
  }

  /* "Recently ended": the whole line folds it; 44px on touch. */
  .ended-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-height: max(28px, var(--hit-target));
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .ended-toggle .chevron {
    width: 12px;
    height: 12px;
  }
</style>
