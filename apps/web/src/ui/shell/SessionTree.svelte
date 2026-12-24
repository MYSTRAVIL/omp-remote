<script lang="ts">
  // The rail's navigation: machines, projects and sessions; the props are
  // documented on SessionTreeProps. Above the machines, the filter box once
  // the list is long and a notice for each machine this phone has to pair
  // with again; under them, what the rail says when it has nothing to list.
  // Machines and rows are keyed, so focus and the filter's text survive the
  // redraws every streamed frame brings.
  import { Button, EmptyState, Skeleton } from "@mystravil/hardpoint";
  import { useMotion } from "@mystravil/hardpoint/motion";
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { CollapsedMachines } from "../../core/collapsed-machines";
  import RepairNotice from "../notices/RepairNotice.svelte";
  import MachineGroup from "./MachineGroup.svelte";
  import TreeFilter from "./TreeFilter.svelte";
  import { pendingValue } from "./pending-value.svelte";
  import { type MachineView, type SessionTreeProps, railView } from "./tree-view";

  let {
    tree,
    connecting,
    selectedId,
    sessionPulse,
    orbState,
    sessionNote,
    machineLastSeen,
    projectIcon,
    onselect,
    onnewsession,
    onpair,
    onentered,
    schedule,
    now,
  }: SessionTreeProps = $props();

  /** The filter box's text, kept while the box comes and goes. */
  let filter = $state("");
  /** Machines whose "Recently ended" is unfolded (folded by default). */
  const endedOpen = new SvelteSet<string>();
  /** Machines folded shut on this device. */
  const folds = new CollapsedMachines({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  });

  const view = $derived(
    railView(
      { tree, connecting, selectedId, sessionPulse, orbState, sessionNote, machineLastSeen, projectIcon },
      filter.trim(),
      endedOpen,
      Date.now(),
    ),
  );

  /** What the rail says while its list is on the way. */
  const CONNECTING = {
    title: "Connecting to your machines…",
    description: "Your sessions appear here as soon as your paired machines report in.",
  };
  const SYNCING = { title: "Syncing sessions…", description: undefined };
  /** That line, only once the wait has lasted past Hardpoint's skeleton delay and then for its
   *  hold, so a list that lands at once never flashes it. Before that the rail draws nothing:
   *  neither "No live sessions." nor the pair prompt is true until a source confirms it. */
  const waiting = pendingValue(
    () => {
      const state = view.state;
      if (state?.kind === "connecting") return CONNECTING;
      return state?.kind === "idle" && state.syncing ? SYNCING : undefined;
    },
    { schedule: untrack(() => schedule), now: untrack(() => now) },
  );

  function toggleEnded(machineId: string): void {
    if (!endedOpen.delete(machineId)) endedOpen.add(machineId);
  }

  // First-load stagger (Hardpoint's motion rule 7): in the expressive tier,
  // the first render that lists machines brings its machine headings,
  // project blocks and rows in one after another, in screen order. A
  // first list often comes in parts (the ended rows this device keeps, then
  // the live ones a frame later), so a part listed while the entrance runs
  // enters too, at its place then. The store builds a new tree on every
  // frame, so the entrance holds to keys, and a part keeps its place. It
  // ends once no entering part is still moving: from then on nothing that
  // is listed enters this way.
  const motion = useMotion();
  type Entering = ReadonlyMap<string, ReadonlyMap<string, number>>;
  /**
   * Per machine, the place in the stagger of each part that enters (see
   * MachineGroup's `entering`); null before the first list, when it came in
   * the quiet tier, and once its entrance is over.
   */
  let entering = $state.raw<Entering | null>(null);
  /** Before the first list, while it enters, and over (at once in the quiet tier). */
  let stage: "before" | "open" | "over" = "before";
  let nav: HTMLElement | undefined;

  $effect.pre(() => {
    if (stage === "over" || view.machines.length === 0) return;
    const machines = view.machines;
    untrack(() => {
      if (stage === "before") {
        stage = motion.expressive ? "open" : "over";
        void settle();
      }
      if (stage !== "open") return;
      const next = withNewParts(entering ?? new Map(), machines);
      if (next !== entering) entering = next;
    });
  });

  /**
   * A machine's parts on show, in screen order: its heading (`machine`),
   * each project's heading (its key) and rows (`row:` and the session id),
   * and the heading of "Recently ended" (`ended`). A part folded out of
   * sight is not on show.
   */
  function shownParts(machine: MachineView): string[] {
    const parts = ["machine"];
    if (folds.has(machine.machineId)) return parts;
    for (const project of machine.projects)
      parts.push(project.key, ...project.rows.map((row) => `row:${row.id}`));
    if (machine.ended.length > 0) parts.push("ended");
    if (machine.endedOpen) parts.push(...machine.ended.map((row) => `row:${row.id}`));
    return parts;
  }

  /**
   * `current` with each part of `machines` it lacks, placed where the rail
   * now shows it; `current` itself when nothing is new. A part already in
   * keeps its place.
   */
  function withNewParts(current: Entering, machines: readonly MachineView[]): Entering {
    let next: Map<string, ReadonlyMap<string, number>> | undefined;
    let place = 0;
    for (const machine of machines) {
      const parts = shownParts(machine);
      const known = current.get(machine.machineId);
      let grown: Map<string, number> | undefined;
      for (const [index, part] of parts.entries()) {
        if (known?.has(part)) continue;
        grown ??= new Map(known);
        grown.set(part, place + index);
      }
      if (grown !== undefined) {
        next ??= new Map(current);
        next.set(machine.machineId, grown);
      }
      place += parts.length;
    }
    return next ?? current;
  }

  /** The stagger's animations under the rail that are still to finish. */
  function entrances(): Animation[] {
    return (nav?.getAnimations({ subtree: true }) ?? []).filter(
      (animation) =>
        animation instanceof CSSAnimation &&
        animation.animationName === "hp-enter" &&
        animation.playState !== "finished",
    );
  }

  /**
   * Once the first list is on screen: wait out its entrance, looking again
   * after each wait for parts that started entering meanwhile, then end it.
   */
  async function settle(): Promise<void> {
    await tick();
    let running = entrances();
    while (running.length > 0) {
      await Promise.allSettled(running.map((animation) => animation.finished));
      running = entrances();
    }
    stage = "over";
    entering = null;
    onentered?.();
  }

  // A row, a project's block or a machine arriving or leaving fades
  // (Hardpoint's `listed`), but only as a change to a list already on
  // screen: never the first list (the stagger above brings that in, or it
  // comes at once), and never while the filter narrows the list, holds it
  // narrowed or widens it again. Each draw shifts what the rail drew into
  // `previous` before the DOM updates, so a part leaving (asked while the
  // DOM updates) and a part arriving (asked just after) see the same two
  // draws.
  interface Draw {
    /** It listed machines. */
    listed: boolean;
    /** The filter's trimmed text: what narrows the list. */
    filter: string;
  }
  let previous: Draw = { listed: false, filter: "" };
  let current: Draw = { listed: false, filter: "" };

  $effect.pre(() => {
    const draw: Draw = { listed: view.machines.length > 0, filter: filter.trim() };
    previous = current;
    current = draw;
  });

  /** Whether a part arriving or leaving now fades; false: it cuts. Asked at each change. */
  function live(): boolean {
    return (
      stage === "over" && previous.listed && previous.filter === "" && current.filter === ""
    );
  }
</script>

{#snippet placeholder()}
  <div class="placeholder" aria-hidden="true">
    {#each { length: 3 }}
      <Skeleton variant="block" height="calc(64px * var(--density))" />
    {/each}
  </div>
{/snippet}

<nav class="tree" aria-label="Machines, projects, and sessions" bind:this={nav}>
  {#if view.showFilter}
    <TreeFilter bind:value={filter} />
  {/if}
  {#each view.repairs as machine (machine.machineId)}
    <div class="tree-repair">
      <RepairNotice label={machine.label} onrepair={onpair} />
    </div>
  {/each}
  {#each view.machines as machine (machine.machineId)}
    <MachineGroup
      {machine}
      {folds}
      {live}
      entering={entering?.get(machine.machineId)}
      {onselect}
      onnewsession={(root) => onnewsession(machine.machineId, root)}
      ontoggleended={() => toggleEnded(machine.machineId)}
      {schedule}
      {now}
    />
  {/each}
  {#if view.state?.kind === "miss"}
    <EmptyState
      class="tree-filter-empty"
      role="status"
      title={`No sessions match “${view.state.query}”.`}
    />
  {:else if view.state !== undefined && waiting.current !== undefined}
    <!-- Rows on their way are not "no sessions" and an unanswered relay is not "pair": the wait is
         said only once it has lasted, and then it keeps its place for the hold even when the
         answer already came. -->
    <div class="tree-empty">
      <EmptyState
        role="status"
        titleAs="h2"
        title={waiting.current.title}
        description={waiting.current.description}
      />
      {@render placeholder()}
    </div>
  {:else if view.state?.kind === "pair"}
    <div class="tree-empty">
      <EmptyState
        titleAs="h2"
        title="Your machines belong here."
        description={`Enter the pairing code omp-remote run shows on the computer. For another computer, run omp-remote join ${location.origin} there. On a computer that already serves another device, omp-remote pair shows a code to enter here.`}
      >
        {#snippet actions()}
          <Button variant="secondary" onclick={onpair}>Pair a machine</Button>
        {/snippet}
      </EmptyState>
    </div>
  {:else if view.state?.kind === "idle" && !view.state.syncing}
    <div class="tree-empty">
      <EmptyState
        role="status"
        titleAs="h2"
        title="No live sessions."
        description="Start one, or reopen a past one, with New session."
      />
    </div>
  {/if}
</nav>

<style>
  .tree {
    flex: 1;
    min-height: 0;
    padding: var(--space-4) var(--space-4) var(--space-6);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-color: var(--border) var(--canvas);
    scrollbar-width: thin;
  }
  /* A machine this phone has to pair with again: above the machines, apart
     from them. */
  .tree-repair {
    margin: var(--space-1) 0 var(--space-5);
  }
  .tree-empty {
    max-width: 370px;
    margin: auto;
    padding: var(--space-8) var(--space-2);
  }
  .tree > :global(.tree-filter-empty) {
    padding: var(--space-4) var(--space-2);
  }
  /* Rows' shapes while a list is on their way. They mount once the wait has already lasted past
     the skeleton delay (`waiting`), so they show at once instead of waiting it out again. */
  .placeholder {
    --skeleton-delay: 0ms;
    display: grid;
    gap: 1px;
    margin-top: var(--space-6);
  }
</style>
