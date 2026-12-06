<script lang="ts">
  // The session's todo list as omp's `todo` tool last left it, by phase,
  // each task with its status in words and a mark. Read-only.
  import { Dialog } from "@mystravil/hardpoint";
  import type { TodoPhase } from "../../core/transcript";
  import type { DialogState } from "../dialogs/dialog-state.svelte";
  import { todoProgress } from "./running-work";

  interface Props {
    dialog: DialogState;
    phases: readonly TodoPhase[];
  }

  let { dialog, phases }: Props = $props();
  const uid = $props.id();

  /** How each of omp's statuses reads, and its mark. */
  const STATUS: Record<string, { label: string; mark: string }> = {
    completed: { label: "Done", mark: "✓" },
    in_progress: { label: "In progress", mark: "▸" },
    pending: { label: "To do", mark: "○" },
    blocked: { label: "Blocked", mark: "!" },
    abandoned: { label: "Abandoned", mark: "–" },
  };

  const progress = $derived(todoProgress(phases));
</script>

<Dialog
  bind:open={dialog.open}
  title="To-do"
  description={progress === undefined ? undefined : `${progress.done} of ${progress.total} done`}
  closeLabel="Close the to-do list"
>
  {#each phases as phase, p (p)}
    <section class="phase" aria-labelledby="{uid}-phase-{p}">
      <h3 class="phase-name hp-label" id="{uid}-phase-{p}">{phase.name}</h3>
      <ul class="tasks">
        {#each phase.tasks as task, t (t)}
          {@const status = STATUS[task.status] ?? { label: task.status, mark: "·" }}
          <li class={["task", `is-${task.status}`]}>
            <span class="task-mark" aria-hidden="true">{status.mark}</span>
            <span class="task-text">{task.content}</span>
            <span class="task-status hp-label">{status.label}</span>
          </li>
        {/each}
      </ul>
    </section>
  {/each}
</Dialog>

<style>
  .phase + .phase {
    margin-top: var(--space-4);
  }
  .phase-name {
    margin: 0 0 var(--space-2);
    color: var(--muted);
  }
  .tasks {
    display: grid;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .task {
    display: grid;
    grid-template-columns: 1.25em minmax(0, 1fr) auto;
    align-items: baseline;
    gap: var(--space-2);
    padding: var(--space-1) 0;
  }
  .task-mark {
    color: var(--muted);
    text-align: center;
  }
  .task-text {
    overflow-wrap: anywhere;
  }
  .task-status {
    color: var(--muted);
    white-space: nowrap;
  }
  .task.is-completed .task-mark {
    color: var(--ok);
  }
  .task.is-in_progress .task-text {
    font-weight: 600;
  }
  .task.is-blocked .task-mark,
  .task.is-blocked .task-status {
    color: var(--warn);
  }
  .task.is-abandoned .task-text {
    color: var(--muted);
    text-decoration: line-through;
  }
</style>
