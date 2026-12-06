<script lang="ts">
  // New session's project choice; the contract is in project-pick.ts.
  import { Button, Dialog, TextField } from "@mystravil/hardpoint";
  import { flushSync, onDestroy } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { KnownProject } from "../../core/launch-preferences";
  import { type ProjectGroup, filterGroups, groupProjects } from "../../core/project-groups";
  import ProjectIcon from "../shell/ProjectIcon.svelte";
  import { DialogState } from "./dialog-state.svelte";
  import { FILTER_AT, type ProjectPickerProps, type ProjectRowAction } from "./project-pick";

  let {
    projects,
    chosen,
    typed,
    disabled = false,
    onPick,
    onHide,
    onRemove,
    onOverlay,
    projectIcon,
  }: ProjectPickerProps = $props();

  const uid = $props.id();
  const popup = new DialogState((close) => onOverlay(close));

  let trigger = $state<HTMLButtonElement | null>(null);
  let panel = $state<HTMLElement | null>(null);
  let search = $state<HTMLInputElement | null>(null);
  /** Manage is on: each row offers Hide and Remove. */
  let managing = $state(false);
  let query = $state("");
  /** Repos whose worktrees are unfolded. */
  const unfolded = new SvelteSet<string>();

  const groups = $derived(groupProjects(projects));
  const filtering = $derived(projects.length >= FILTER_AT);
  const shownQuery = $derived(filtering ? query : "");
  const shown = $derived(filterGroups(groups, shownQuery));
  const unfoldAll = $derived(shownQuery !== "" || managing);
  const place = $derived(locate(chosen));

  /** Where a remembered path is listed: its group, and its worktree name in one. */
  function locate(cwd: string): { group: string; worktree?: string } | undefined {
    for (const group of groups) {
      if (group.checkouts.some((project) => project.cwd === cwd)) return { group: group.name };
      const entry = group.worktrees.find((item) => item.project.cwd === cwd);
      if (entry) return { group: group.name, worktree: entry.name };
    }
    return undefined;
  }

  function worktreeCount(group: ProjectGroup): string {
    const count = group.worktrees.length;
    return `${count} ${count === 1 ? "worktree" : "worktrees"}`;
  }

  /** The drawn button behind a key (`pick:<cwd>`, `hide:<cwd>`, `remove:<cwd>`, `custom`). */
  function keyed(key: string): HTMLElement | undefined {
    if (!panel) return undefined;
    return [...panel.querySelectorAll<HTMLElement>("[data-picker-key]")].find(
      (node) => node.dataset.pickerKey === key,
    );
  }

  function toggleFold(name: string): void {
    if (unfolded.has(name)) unfolded.delete(name);
    else unfolded.add(name);
  }

  /** Close the popup and report the pick; the host moves focus on. */
  function pick(cwd: string): void {
    setOpen(false);
    onPick(cwd);
  }

  /** Start on the chosen row, or the search box over a long list. */
  function focusOnOpen(event: Event): void {
    event.preventDefault();
    const row = keyed(chosen ? `pick:${chosen}` : "custom");
    (filtering ? search : (row ?? keyed("custom")))?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }

  /** Back to the button, unless the host has moved focus on (a pick). */
  function focusOnClose(event: Event): void {
    event.preventDefault();
    const active = document.activeElement;
    const movedOn =
      active instanceof HTMLElement &&
      active !== document.body &&
      active.isConnected &&
      !panel?.contains(active);
    if (!movedOn) trigger?.focus();
  }

  export function isOpen(): boolean {
    return popup.open;
  }

  export function setOpen(open: boolean): void {
    if (open === popup.open) return;
    if (!open) {
      popup.close();
      // Release the popup's focus trap now, so the host's next focus move holds.
      flushSync();
      return;
    }
    const at = locate(chosen);
    if (at?.worktree !== undefined) unfolded.add(at.group);
    managing = false;
    query = "";
    popup.show();
  }

  export function focus(options?: FocusOptions): void {
    trigger?.focus(options);
  }

  export function focusRow(cwd: string, action: ProjectRowAction): boolean {
    flushSync();
    const row = keyed(`${action}:${cwd}`);
    row?.focus();
    return row !== undefined;
  }

  // A picker that goes takes its open popup and the popup's history entry
  // with it (New session closing, or the last project leaving the list).
  onDestroy(() => popup.close());
</script>

<div class="picker" role="group" aria-labelledby="{uid}-label">
  <span class="hp-label" id="{uid}-label">Project</span>
  <span class="hp-well-chevron">
    <button
      bind:this={trigger}
      type="button"
      class="trigger hp-well"
      aria-haspopup="dialog"
      aria-expanded={popup.open}
      {disabled}
      onclick={() => setOpen(true)}
    >
      <!-- No whitespace between the parts: the button reads as name, worktree, path. -->
      <span class="copy"><span class="line"><span class="name">{place?.group ?? "Custom directory"}</span>{#if place?.worktree !== undefined}<span class="chip hp-mono">{place.worktree}</span>{/if}</span><span class="path hp-mono"><bdi>{place ? chosen : typed.trim() || "Type a path below"}</bdi></span></span>
    </button>
  </span>
</div>

<Dialog
  bind:open={popup.open}
  bind:ref={panel}
  title="Choose a project"
  closeLabel="Close project list"
  fullscreen
  class="picker-dialog"
  onOpenAutoFocus={focusOnOpen}
  onCloseAutoFocus={focusOnClose}
>
  <div class="tools">
    {#if filtering}
      <div class="search">
        <TextField
          bind:ref={search}
          bind:value={query}
          type="search"
          label="Search projects"
          labelHidden
          placeholder="Search projects"
          autocomplete="off"
          spellcheck={false}
          autocapitalize="off"
          {disabled}
        />
      </div>
    {/if}
    <Button
      class="manage"
      aria-pressed={managing}
      title="Hide or remove remembered projects"
      {disabled}
      onclick={() => (managing = !managing)}
    >{managing ? "Done" : "Manage"}</Button>
  </div>
  <div class="rows">
    <ul class="list" aria-label="Remembered projects">
      {#each shown as group (group.name)}
        {@const open = unfoldAll || unfolded.has(group.name)}
        <li class="group">
          {#each group.checkouts as project (project.cwd)}
            <div class="row">{@render row(project, project.project, undefined, true)}</div>
          {/each}
          {#if group.worktrees.length > 0}
            <button
              type="button"
              class="fold hp-focus-inset"
              class:named={group.checkouts.length === 0}
              aria-expanded={open}
              aria-label="{group.name}: {worktreeCount(group)}"
              {disabled}
              onclick={() => toggleFold(group.name)}
            >
              {#if group.checkouts.length === 0}<ProjectIcon icon={projectIcon?.(group.name)} /><span>{group.name}</span>{/if}
              <span class="count">{worktreeCount(group)}</span>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" aria-hidden="true">
                <path d="M6 3l5 5-5 5" />
              </svg>
            </button>
            <ul class="worktrees" aria-label="Worktrees of {group.name}" hidden={!open}>
              {#each group.worktrees as entry (entry.project.cwd)}
                <!-- A worktree is told apart by its name; by its path too when two share one. -->
                {@const twin = group.worktrees.filter((item) => item.name === entry.name).length > 1}
                <li class="row">{@render row(entry.project, entry.name, group.name, twin)}</li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
    {#if shownQuery !== "" && shown.length === 0}
      <p class="empty">No project matches "{shownQuery.trim()}"</p>
    {/if}
    <button
      type="button"
      class="option custom hp-focus-inset"
      aria-current={chosen === ""}
      data-picker-key="custom"
      {disabled}
      onclick={() => pick("")}
    >Custom directory…</button>
  </div>
</Dialog>

<!-- One directory: its pick, and Hide and Remove while managing. -->
{#snippet row(project: KnownProject, name: string, repo: string | undefined, showPath: boolean)}
  <button
    type="button"
    class="option hp-focus-inset"
    aria-current={project.cwd === chosen}
    aria-label={repo === undefined
      ? `${name} · ${project.cwd}`
      : `${name}, worktree of ${repo} · ${project.cwd}`}
    data-picker-key="pick:{project.cwd}"
    {disabled}
    onclick={() => pick(project.cwd)}
  >
    <!-- A checkout is named by its project, so it carries the project's icon; a worktree is named by itself. -->
    <span class="option-line"
      ><ProjectIcon icon={repo === undefined ? projectIcon?.(name) : undefined} /><span class="option-name">{name}</span></span
    >
    {#if showPath}
      <span class="path hp-mono"><bdi>{project.cwd}</bdi></span>
    {/if}
  </button>
  {#if managing}
    <span class="actions">
      <Button
        title="Hide it from this list. Unhide it in Settings > Projects."
        aria-label="Hide {project.project}"
        data-picker-key="hide:{project.cwd}"
        {disabled}
        onclick={() => onHide(project)}
      >Hide</Button>
      <Button
        title="Remove it from this device's list. It comes back only if you start a new session in this directory."
        aria-label="Remove {project.project} from this device's list"
        data-picker-key="remove:{project.cwd}"
        {disabled}
        onclick={() => onRemove(project)}
      >Remove</Button>
    </span>
  {/if}
{/snippet}

<style>
  /* One column no wider than the form: an implicit `auto` column would take
     the button's min-content, the long nowrap path, and push the well past
     the form's edge. */
  .picker {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-2);
    min-width: 0;
  }

  /* A select-like well, two lines high: the name (and worktree), then the path. */
  .trigger {
    display: flex;
    align-items: center;
    width: 100%;
    height: auto;
    min-height: 56px;
    padding-block: var(--space-2);
    text-align: left;
    cursor: pointer;
  }
  .copy {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    font-weight: 500;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  /* The worktree, an identifier. */
  .chip {
    flex: 0 1 auto;
    min-width: 0;
    padding: 0 var(--space-1);
    border: 1px solid var(--border-control);
    font-size: var(--type-caption);
    line-height: 18px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* A long path keeps its end in view: the folder that tells worktrees apart. */
  .path {
    display: block;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
    white-space: nowrap;
    text-overflow: ellipsis;
    direction: rtl;
    text-align: left;
  }
  .path > bdi {
    direction: ltr;
  }

  /* Search and Manage stay in view while the list scrolls under them; the
     bottom padding keeps the search box's focus contour off the rows. */
  .tools {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: end;
    gap: var(--space-2);
    min-width: 0;
    padding-bottom: var(--space-2);
    background: var(--canvas);
  }
  .search {
    flex: 1 1 auto;
    min-width: 0;
  }
  /* A full-screen picker (below 600px): the search row sizes to its content
     and the list takes the rest of the body's height, so a short list does
     not leave its rows floating over a blank panel. */
  :global(.picker-dialog .hp-dialog-body) {
    grid-template-rows: auto 1fr;
  }
  /* Grid items of the dialog body: never wider than the panel. */
  .rows {
    min-width: 0;
  }
  .tools :global(.manage) {
    flex: none;
    margin-left: auto;
  }
  .tools :global(.manage[aria-pressed="true"]) {
    box-shadow: inset 0 0 0 1px var(--accent);
  }

  .list,
  .worktrees {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .group + .group {
    border-top: 1px solid var(--border);
  }
  /* Worktrees sit indented under their repo, joined to it by a rule. */
  .worktrees {
    margin: 0 0 var(--space-2) var(--space-5);
    border-left: 1px solid var(--border);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .option {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    justify-content: center;
    min-width: 0;
    min-height: 48px;
    padding: var(--space-1) var(--space-3);
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--type-body);
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  /* The name, after its project's icon when it has one. */
  .option-line {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    max-width: 100%;
    min-width: 0;
  }
  .option-name {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .worktrees .option-name {
    font-family: var(--mono);
  }
  .option:active,
  .fold:active {
    background: var(--surface-hover);
  }
  /* The choice: an edge marker and the tint, as Hardpoint's Select marks it. */
  .option[aria-current="true"] {
    background: var(--surface-selected);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .option:disabled,
  .fold:disabled {
    color: var(--muted);
    cursor: not-allowed;
  }
  .custom {
    width: 100%;
    border-top: 1px solid var(--border);
    color: var(--muted);
  }
  .actions {
    display: flex;
    flex: none;
    gap: var(--space-1);
  }

  /* Unfolds a repo's worktrees; with no main checkout remembered it names the repo. */
  .fold {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-height: var(--control-height);
    padding: var(--space-1) var(--space-3) var(--space-1) var(--space-5);
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .fold.named {
    min-height: 48px;
    padding-left: var(--space-3);
  }
  .count {
    color: var(--muted);
    font-size: var(--type-caption);
  }
  .fold svg {
    flex: none;
    width: 14px;
    height: 14px;
    margin-left: auto;
    color: var(--muted);
    transition: transform var(--dur-pop-exit) var(--settle);
  }
  .fold[aria-expanded="true"] svg {
    transform: rotate(90deg);
    transition-duration: var(--dur-pop);
  }
  @media (prefers-reduced-motion: reduce) {
    .fold svg {
      transition: none;
    }
  }
  @media (hover: hover) and (pointer: fine) {
    .option:hover:not(:disabled),
    .fold:hover:not(:disabled) {
      background: var(--surface-hover);
    }
    .option[aria-current="true"]:hover {
      background: var(--surface-selected);
    }
  }

  .empty {
    margin: 0;
    padding: var(--space-3);
    color: var(--muted);
  }
</style>
