<script lang="ts">
  // Settings > Projects: the project New session starts in on each machine
  // with remembered projects, and the projects hidden in New session, each
  // with its Unhide.
  import { Button } from "@mystravil/hardpoint";
  import { flushSync } from "svelte";
  import type { HiddenProject } from "../../../core/launch-preferences";
  import type { WorkspaceContext } from "../workspace-context";
  import PreferenceSelect from "./PreferenceSelect.svelte";
  import { settingsMachines } from "./settings-machines";

  interface Props {
    ctx: WorkspaceContext;
  }

  let { ctx }: Props = $props();

  const uid = $props.id();
  /** Bumped by every write: LaunchPreferences has no subscribe. */
  let version = $state(0);
  let status = $state("");
  let hiddenHeading = $state<HTMLElement | null>(null);
  let hiddenList = $state<HTMLElement | null>(null);

  /** Each machine's default project, read again after each write here and on
   *  every draw (new projects, a forgotten machine). */
  const defaults = $derived.by(() => {
    version;
    return settingsMachines(ctx.tree, ctx.handlers.pairedMachines?.()).flatMap(
      ({ machineId, label }) => {
        const projects = ctx.launch.projectsFor(machineId);
        if (projects.length === 0) return [];
        return [
          {
            machineId,
            label,
            projects,
            value: ctx.launch.defaultProject(machineId) ?? "",
            choices: [
              { value: "", label: "None" },
              ...projects.map((project) => ({
                value: project.cwd,
                label: `${project.project} · ${project.cwd}`,
              })),
            ],
          },
        ];
      },
    );
  });

  /** Every hidden project, labelled with its machine. */
  const hidden = $derived.by(() => {
    version;
    const labels = new Map(ctx.handlers.pairedMachines?.() ?? []);
    for (const machine of ctx.tree) labels.set(machine.machineId, machine.label);
    return ctx.launch
      .hiddenProjects()
      .map((item) => ({
        ...item,
        machine: labels.get(item.machineId) ?? item.machineId,
      }))
      .sort(
        (a, b) =>
          a.machine.localeCompare(b.machine) ||
          a.project.localeCompare(b.project) ||
          a.cwd.localeCompare(b.cwd),
      );
  });

  function unhide(item: HiddenProject & { machine: string }, index: number): void {
    ctx.launch.unhideProject(item.machineId, item.cwd);
    status = `${item.project} is listed in New session again.`;
    version += 1;
    // The row is gone: focus the next Unhide, or the list's heading once none are left.
    flushSync();
    const rest = hiddenList?.querySelectorAll<HTMLButtonElement>("button") ?? [];
    (rest[Math.min(index, rest.length - 1)] ?? hiddenHeading)?.focus();
  }
</script>

<p class="section-copy">
  New session starts in a machine's default project. Hiding or removing that project clears it.
</p>
<fieldset class="defaults">
  <legend class="hp-label">Default project</legend>
  {#each defaults as row (row.machineId)}
    <PreferenceSelect
      label={row.label}
      choices={row.choices}
      value={row.value}
      save={(cwd) => {
        const stored = ctx.launch.setDefaultProject(row.machineId, cwd || undefined);
        version += 1;
        return stored;
      }}
      outcome={(choice) => {
        const project = row.projects.find((item) => item.cwd === choice.value);
        return project
          ? `New session on ${row.label} starts in ${project.project}.`
          : `New session on ${row.label} starts in the project you chose last.`;
      }}
      onoutcome={(text) => (status = text)}
    />
  {:else}
    <p class="field-hint">
      No remembered projects yet. New session remembers the directories your sessions run in.
    </p>
  {/each}
</fieldset>
<!-- Focus lands here once the last hidden project is unhidden. -->
<h4 id="{uid}-hidden" class="settings-subtitle" tabindex="-1" bind:this={hiddenHeading}>Hidden projects</h4>
<p class="section-copy">
  Projects you hide in New session are listed here. Unhide one to list it there again.
</p>
<ul aria-labelledby="{uid}-hidden" hidden={hidden.length === 0} bind:this={hiddenList}>
  {#each hidden as item, index (`${item.machineId}\n${item.cwd}`)}
    <li>
      <span class="copy">
        <span class="hp-mono name">{item.project}</span>
        <span class="hp-caption meta">{item.machine} · {item.cwd}</span>
      </span>
      <Button
        variant="secondary"
        aria-label="Unhide {item.project} on {item.machine}"
        onclick={() => unhide(item, index)}
      >
        Unhide
      </Button>
    </li>
  {/each}
</ul>
{#if hidden.length === 0}
  <p class="field-hint">No hidden projects.</p>
{/if}
<p class="field-hint preference-status" role="status">{status}</p>

<style>
  .defaults {
    min-width: 0;
    margin: var(--space-5) 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-bottom: var(--space-3);
    padding: 0;
    color: var(--muted);
  }
  h4 {
    margin-top: var(--space-6);
  }
  ul {
    margin: var(--space-4) 0 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border);
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-4);
  }
  li + li {
    border-top: 1px solid var(--border);
  }
  .copy {
    display: flex;
    flex: 1 1 180px;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
  }
  .name,
  .meta {
    overflow-wrap: anywhere;
  }
  .meta {
    color: var(--muted);
  }
</style>
