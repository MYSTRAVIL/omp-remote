<script lang="ts">
  // One session in the rail: a button that opens it, with its title, the
  // model (or where it comes from) and worktree chip, its orb, and its state.
  // A resting session's pulse colours its border, and the words for it stand
  // beside the model; any other state is read out beside the row. Keyed by
  // session id in its group, so focus survives every redraw. It fades in when
  // it joins a listed group and out when it leaves one, while `live` says so.
  import { listed } from "@mystravil/hardpoint/motion";
  import Orb from "../conversation/Orb.svelte";
  import { type RowView, UNREACHABLE_HINT } from "./tree-view";

  interface Props {
    row: RowView;
    /** Its place in the rail's first-load stagger; undefined: it does not enter. */
    enter?: number;
    /** Whether a row arriving or leaving now fades (Hardpoint's `listed`); asked at each change. */
    live(): boolean;
    /** Open the row's session. */
    onselect(sessionId: string): void;
  }

  let { row, enter, live, onselect }: Props = $props();
</script>

<button
  type="button"
  class={[
    "session",
    row.selected && "is-selected",
    row.unreachable && "is-unreachable",
    row.ended && "is-ended",
    row.unexpected && "is-unexpected",
    enter !== undefined && "hp-enter",
  ]}
  style:--i={enter}
  data-session-id={row.id}
  data-pulse={row.pulse ?? undefined}
  aria-current={row.selected ? "page" : undefined}
  onclick={() => onselect(row.id)}
  in:listed={{ live }}
  out:listed={{ live }}
>
  <span class="session-row-copy">
    <span class="session-row-title">{row.title}</span>
    <span class={["session-row-meta", row.worktree !== undefined && "has-tree", row.statusInline && "has-state"]}>
      <span class="session-row-model">{row.meta}</span>
      {#if row.statusInline}<span class="session-status-label session-row-state">{row.status}</span>{/if}
      <span class="session-row-tree" hidden={row.worktree === undefined}>{row.worktree ?? ""}</span>
    </span>
    <span class="session-row-hint" hidden={!row.hint}>{UNREACHABLE_HINT}</span>
  </span>
  <span class="orb"><Orb size={20} state={row.orb} class="session-row-orb" /></span>
  {#if !row.statusInline}<span class="session-status-label">{row.status}</span>{/if}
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

<style>
  .session {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    min-height: calc(64px * var(--density));
    margin: 0;
    padding: calc(var(--space-2) * var(--density)) var(--space-3)
      calc(var(--space-2) * var(--density)) var(--space-4);
    border: 0;
    background: var(--surface);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--dur-hover) var(--settle);
    -webkit-tap-highlight-color: transparent;
  }
  /* The open session: Hardpoint's selection, a tint and an edge. */
  .session.is-selected {
    background: var(--surface-selected);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .session:focus-visible {
    z-index: 1;
    outline-offset: -2px;
  }
  .session:active {
    background: var(--surface-raised);
  }

  .session-row-copy {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .session-row-title {
    overflow: hidden;
    font-size: var(--type-body);
    font-weight: 500;
    line-height: 22px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* One compact line: the model, then the worktree chip. The model keeps its
     width and the chip takes what is left, down to a stub, so on a narrow row
     the chip truncates first. */
  .session-row-meta {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
  }
  .session-row-model {
    flex: 0 0 auto;
    max-width: 100%;
    overflow: hidden;
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--type-label);
    line-height: 16px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .has-tree .session-row-model {
    max-width: calc(100% - 5ch - var(--space-2));
  }
  /* The state is never cut: the chip gives way first, then the model. */
  .has-state .session-row-model {
    flex-shrink: 1;
    min-width: 0;
  }
  .has-state .session-row-tree {
    flex-shrink: 100;
  }
  .session-row-tree {
    flex: 0 1 auto;
    min-width: 5ch;
    padding: 0 var(--space-1);
    overflow: hidden;
    border: 1px solid var(--border);
    color: var(--text);
    font-family: var(--mono);
    font-size: var(--type-label);
    line-height: 16px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-row-tree[hidden] {
    display: none;
  }
  /* Says what Unreachable means and what to do: wraps, never dimmed. */
  .session-row-hint {
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
  }
  .session-row-hint[hidden] {
    display: none;
  }

  /* The orb's canvas (conversation/Orb.svelte) sits in the row's flex line. */
  .orb {
    display: contents;
  }
  .orb :global(.session-row-orb) {
    flex: none;
    opacity: 0.85;
    filter: var(--orb-filter);
  }

  /* The pulse in words, beside the model. */
  .session-row-state {
    flex: none;
    color: var(--text);
    font-family: var(--mono);
    font-size: var(--type-label);
    line-height: 16px;
    white-space: nowrap;
  }
  /* Read out beside the row; shown for an ended or unreachable one. */
  .session-status-label:not(.session-row-state) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .is-ended .session-status-label,
  .is-unreachable .session-status-label {
    position: static;
    width: auto;
    height: auto;
    overflow: visible;
    clip-path: none;
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--type-label);
  }
  .is-unexpected .session-status-label {
    color: var(--danger);
  }
  .chevron {
    flex: none;
    width: 14px;
    height: 14px;
    color: var(--muted);
  }

  /* A running omp session the host-agent cannot stream (its Collab host
     stopped): kept in the list, dimmed, with a visible "Unreachable" label. */
  .is-unreachable .session-row-title,
  .is-unreachable .session-row-meta,
  .is-unreachable .orb :global(.session-row-orb) {
    opacity: 0.5;
  }
  /* An ended session found again under "Recently ended". */
  .is-ended .session-row-title {
    color: var(--muted);
  }

  /* A resting session's coloured border: green finished, amber waiting on
     you, red errored. The 1px border stays lit as long as the state holds.
     An inset glow, drawn once, fades in and out three times as the state
     arrives (and again when the list comes back on screen), then rests:
     the border keeps the meaning, nothing moves for ever. */
  .session[data-pulse] {
    z-index: 1;
    --pulse: var(--accent);
  }
  .session[data-pulse="done"] {
    --pulse: var(--ok);
  }
  .session:is([data-pulse="question"], [data-pulse="desk"]) {
    --pulse: var(--warn);
  }
  .session[data-pulse="error"] {
    --pulse: var(--danger);
  }
  .session[data-pulse]::before,
  .session[data-pulse]::after {
    content: "";
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .session[data-pulse]::before {
    box-shadow: inset 0 0 9px 1px color-mix(in srgb, var(--pulse) 60%, transparent);
    opacity: 0;
    animation: session-pulse 1.9s var(--settle) 3;
  }
  .session[data-pulse]::after {
    border: 1px solid var(--pulse);
  }
  @keyframes session-pulse {
    50% {
      opacity: 1;
    }
  }

  @media (min-width: 900px) {
    .session {
      padding-right: var(--space-2);
    }
    .session-row-title {
      font-size: var(--type-dense);
      line-height: 20px;
    }
    .chevron {
      width: 12px;
      height: 12px;
    }
  }
  @media (hover: hover) and (pointer: fine) {
    .session:not(.is-selected):hover {
      background: var(--surface-hover);
    }
  }
  @media (forced-colors: active) {
    .session.is-selected {
      outline: 1px solid Highlight;
      outline-offset: -2px;
    }
    .session.is-selected:focus-visible {
      outline-width: 2px;
    }
    .session[data-pulse]::after {
      forced-color-adjust: none;
      border-color: Highlight;
    }
  }
</style>
