<script lang="ts">
  // The model picker the composer drawer, New session and Settings share; the
  // props are documented on ModelPickerProps. Rows are our own buttons in
  // Hardpoint's list style (a tint and an edge mark the current one); Back is
  // a Hardpoint icon Button. While its catalog is pending no list says it is
  // empty: values and rows show Hardpoint skeletons once the wait lasts.
  import { Button, Skeleton, TextField, delayed } from "@mystravil/hardpoint";
  import { flushSync, untrack } from "svelte";
  import {
    LIST_TITLES,
    type ModelPickerProps,
    type PickRow,
    type PickerView,
    effortRows,
    matching,
    modelGroups,
    roleRows,
    searchable,
  } from "./model-pick";

  const uid = $props.id();
  let {
    heading,
    rootTitle,
    effort,
    defaultLabel,
    catalog,
    pending = false,
    schedule,
    now,
    inline = false,
    titleId = `${uid}-title`,
    headerEnd,
    rootEnd,
    onPick,
  }: ModelPickerProps = $props();

  let view = $state<PickerView>("root");
  /** The search box's text; leaving the Models list clears it. */
  let query = $state("");
  /** The catalog the list on screen was drawn from; a newer one waits for the
   *  next draw, unless the drawn one was empty (no rows to move). */
  let drawn = $state.raw(untrack(() => catalog));
  let root = $state<HTMLElement | null>(null);
  let back = $state<HTMLElement | null>(null);

  const search = $derived(query.trim().toLowerCase());
  const filterable = $derived(searchable(drawn.models));
  const shown = $derived(filterable ? matching(drawn.models, search) : drawn.models);
  const currentModel = $derived(drawn.models.find((model) => model.id === drawn.currentId));
  const groupHeading = $derived(heading === "h2" ? "h3" : "h4");
  /** The catalog has been pending past the skeleton delay (`delayed`, on the
   *  clock the picker was made with): its skeletons stay the skeleton hold,
   *  even if it lands sooner. */
  const pendingLate = delayed(() => pending, {
    schedule: untrack(() => schedule),
    now: untrack(() => now),
  });
  /** The lists wait for the catalog: blank, then skeletons. */
  const waiting = $derived(pending || pendingLate.current);

  // A catalog that was not known draws once it is.
  $effect(() => {
    if (waiting) return;
    untrack(() => {
      drawn = catalog;
    });
  });

  // A list with no rows has none to move under a finger: a catalog that comes
  // while the drawn one is empty (known to have no models and no roles) draws
  // at once. A list with rows keeps waiting for the next draw.
  $effect(() => {
    const next = catalog;
    if (waiting) return;
    untrack(() => {
      if (drawn.models.length === 0 && drawn.roles.length === 0) drawn = next;
    });
  });

  /** Back to the root list, e.g. as the drawer opens or after a pick. */
  export function reset(): void {
    show("root");
  }

  /** Redraw the list on screen from the catalog now; a focused row keeps focus. */
  export function render(): void {
    drawn = catalog;
  }

  function show(next: PickerView): void {
    const from = view;
    const focused = root?.contains(document.activeElement) ?? false;
    view = next;
    if (next !== "models") query = "";
    drawn = catalog;
    flushSync();
    if (!focused || next === from) return;
    // Keyboard focus follows the move: onto the chosen row of the list just
    // opened, or back onto the root row that opened the list just left.
    const rows = [...(root?.querySelectorAll<HTMLElement>("[data-picker-key]") ?? [])];
    const target =
      next === "root"
        ? rows.find((row) => row.dataset.pickerKey === from)
        : (rows.find((row) => row.getAttribute("aria-current") === "true") ?? rows[0]);
    (target ?? back)?.focus();
  }
</script>

{#snippet nav(list: Exclude<PickerView, "root">, value: string)}
  <button
    type="button"
    class="nav hp-dense hp-focus-inset"
    data-picker-key={list}
    onclick={() => show(list)}
    ><span class="name">{LIST_TITLES[list]}</span><span class="value"
      >{#if waiting}<Skeleton width="8ch" />{:else}{value}{/if}</span
    ></button
  >
{/snippet}

<!-- A list's rows while the catalog is pending. -->
{#snippet waitingRows()}
  {#each ["14ch", "10ch", "12ch"] as width, index (index)}
    <div class="waiting-row hp-dense"><Skeleton {width} /></div>
  {/each}
{/snippet}

{#snippet option(row: PickRow)}
  <button
    type="button"
    class={["option", "hp-dense", "hp-focus-inset", row.current && "is-current"]}
    aria-current={row.current ? "true" : undefined}
    data-picker-key={row.key}
    onclick={() => onPick(row.pick)}
    ><span class="name">{row.label}</span>{#if row.detail}<span class="detail">{row.detail}</span
      >{/if}</button
  >
{/snippet}

<div bind:this={root} class={["picker", inline && "inline"]} data-view={view}>
  <header class="header">
    <!-- A button, not a submit: New session draws the picker inside its form. -->
    <Button
      type="button"
      icon
      variant="tertiary"
      aria-label="Back"
      hidden={view === "root"}
      bind:ref={back}
      onclick={() => show("root")}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="square"
        aria-hidden="true"><path d="m14 5-7 7 7 7" /></svg
      >
    </Button>
    <svelte:element this={heading} id={titleId} class="title"
      >{view === "root" ? rootTitle : LIST_TITLES[view]}</svelte:element
    >
    {@render headerEnd?.()}
  </header>
  <div class="filter" hidden={!(view === "models" && filterable)}>
    <TextField
      bind:value={
        () => query,
        (value) => {
          query = value;
          drawn = catalog;
        }
      }
      type="search"
      label="Search models"
      labelHidden
      placeholder="Search models"
      autocomplete="off"
    />
  </div>
  <div class="body">
    {#if view === "root"}
      {#if defaultLabel !== undefined}
        {@render option({
          key: "default",
          label: defaultLabel,
          detail: "",
          current: !drawn.currentId,
          pick: { kind: "default" },
        })}
      {/if}
      {@render nav("roles", `${drawn.roles.length} configured`)}
      {@render nav("models", currentModel?.name ?? "—")}
      {#if effort}
        {@render nav("effort", drawn.currentEffort ?? "—")}
      {/if}
      {@render rootEnd?.()}
    {:else if waiting}
      {@render waitingRows()}
    {:else if view === "roles"}
      {#each roleRows(drawn) as row (row.key)}
        {@render option(row)}
      {:else}
        <p class="empty hp-caption">No roles configured</p>
      {/each}
    {:else if view === "models"}
      {#each modelGroups(drawn, shown) as group (group.provider)}
        <svelte:element this={groupHeading} class="group">{group.provider}</svelte:element>
        {#each group.rows as row (row.key)}
          {@render option(row)}
        {/each}
      {/each}
      {#if drawn.models.length === 0}
        <p class="empty hp-caption">No models available</p>
      {:else if shown.length === 0}
        <p class="empty hp-caption">No model matches "{search}"</p>
      {/if}
    {:else}
      {#each effortRows(drawn) as row (row.key)}
        {@render option(row)}
      {/each}
    {/if}
  </div>
</div>

<style>
  /* A sheet (the drawer): as tall as its host lets it be; the header stays
     and the list scrolls under it. */
  .picker:not(.inline) {
    display: flex;
    flex-direction: column;
    max-height: inherit;
  }
  .picker:not(.inline) .body {
    flex: 1 1 auto;
    min-height: 0;
    padding: var(--space-1) var(--space-3) var(--space-4);
    overflow-y: auto;
  }
  /* Inline in a form: a bordered well whose header shows only inside a list,
     and stays in view while a long model list scrolls the dialog. */
  .picker.inline {
    border: 1px solid var(--border);
  }
  .picker.inline[data-view="root"] > .header {
    display: none;
  }
  .picker.inline .body {
    padding: var(--space-1);
  }

  .header {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .inline .header {
    justify-content: flex-start;
    padding: 0 var(--space-3) 0 0;
  }
  .title {
    margin: 0;
    font-size: var(--type-body);
    font-weight: 500;
  }
  .inline .title {
    font-size: var(--type-dense);
  }

  .filter {
    margin: var(--space-2) var(--space-4);
  }
  .filter[hidden] {
    display: none;
  }

  /* Provider headings, as Hardpoint's Select heads a group: muted, the text
     as written. */
  .group {
    margin: var(--space-3) var(--space-3) var(--space-1);
    color: var(--muted);
    font-size: var(--type-label);
    font-weight: 500;
    line-height: 16px;
    overflow-wrap: anywhere;
  }

  .option,
  .nav {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: var(--space-1) var(--space-3);
    border: 0;
    background: transparent;
    color: var(--text);
    font-family: var(--sans);
    text-align: left;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  /* 36px rows on fine pointers, 44px on coarse. */
  .option {
    min-height: var(--control-height);
  }
  .option .name {
    overflow-wrap: anywhere;
  }
  .detail {
    color: var(--muted);
    font-size: var(--type-caption);
  }
  /* The current choice: Hardpoint's selection, a tint and a titanium edge. */
  .option.is-current {
    background: var(--surface-selected);
    box-shadow: inset 3px 0 0 var(--accent);
  }

  /* A row that opens a list: its name, the choice now, and a small ▸. */
  .nav {
    min-height: var(--space-12);
    border-bottom: 1px solid var(--border);
  }
  .inline .nav:last-child {
    border-bottom-color: transparent;
  }
  .nav .value {
    margin-left: auto;
    max-width: 55%;
    overflow: hidden;
    color: var(--muted);
    font-size: var(--type-caption);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .nav::after {
    content: "";
    flex: none;
    width: 6px;
    height: 8px;
    background: var(--muted);
    clip-path: polygon(0 0, 100% 50%, 0 100%);
  }

  @media (hover: hover) and (pointer: fine) {
    .option:not(.is-current):hover,
    .nav:hover {
      background: var(--surface-hover);
    }
  }
  .option:not(.is-current):active,
  .nav:active {
    background: var(--surface-raised);
  }

  .empty {
    margin: var(--space-4) var(--space-1);
    color: var(--muted);
  }
  /* A row's place while the catalog is pending, as tall as an option. */
  .waiting-row {
    display: flex;
    align-items: center;
    min-height: var(--control-height);
    padding: var(--space-1) var(--space-3);
  }
</style>
