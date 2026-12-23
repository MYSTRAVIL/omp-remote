<script lang="ts">
  // One limit in full: its name, what the pace leads to and the percent, the
  // bar with the pace mark, and when it resets or its accounts' rows. With
  // `onfold` the name line is a button that folds the rest away. Hardpoint's
  // Disclosure takes a plain text title, so only its chevron is used here. The name line is drawn here,
  // not by Meter's `label`: it holds the account's name in small type, and
  // only the verdict takes the tone's colour. A screen reader gets that line
  // as the meter's name and value.
  import { Meter } from "@mystravil/hardpoint";
  import { enter } from "@mystravil/hardpoint/motion";
  import type { Meter as Figures } from "@mystravil/omp-usage";
  import { type Snippet, tick } from "svelte";
  import { RESET_MARK, percentOf, resetTimes, showsReset, spokenValue, toneOf } from "./usage-words";

  interface Props {
    label: string;
    /** The one account that has this limit, where the provider has several. */
    account?: string;
    meter: Figures;
    /** The verdict, or the exact pace. */
    words: string | undefined;
    /** Writes a clock time. */
    clock: (at: number) => string;
    /** The age of an old reading. */
    age?: string;
    /** What comes before the countdown. */
    resets?: string;
    /** Only the name line shows. */
    folded?: boolean;
    /** Folds the limit or opens it again. Without it the limit stays open. */
    onfold?: (folded: boolean) => void;
    /** The accounts' rows, in place of the reset line: each says when it resets. */
    children?: Snippet;
  }

  let { label, account, meter, words, clock, age, resets = "Resets in", folded = false, onfold, children }: Props = $props();
  const uid = $props.id();
  const times = $derived(resetTimes(meter, clock, age));
  /** Folded, what stands in for a missing verdict: "40m old" or "reset due". */
  const standIn = $derived(folded && words === undefined && times && !times.counts ? times.in : undefined);
  let body = $state<HTMLElement>();

  async function toggle(): Promise<void> {
    onfold?.(!folded);
    await tick();
    if (body) enter(body, "expand");
  }
</script>

{#snippet name()}
  <span id={uid} class="name"
    >{label}{#if account}{" "}<span class="note">{account}</span>{/if}</span
  >
{/snippet}

{#snippet value()}
  <span class="value" aria-hidden="true">
    {#if words}<span class="words">{words}{showsReset(meter) ? ` ${RESET_MARK}` : ""}</span>{:else if standIn}<span class="note">{standIn}</span>{/if}
    <span class="percent">{percentOf(meter)}</span>
  </span>
{/snippet}

<div class={["usage-meter", meter.stale && "stale", folded && "folded"]} data-tone={toneOf(meter)}>
  {#if onfold}
    <button type="button" class="head" aria-expanded={!folded} aria-controls={folded ? undefined : `${uid}-body`} onclick={toggle}>
      {@render name()}
      <span class="chevron"></span>
      <span class="hp-visually-hidden">, {spokenValue(meter, words ?? standIn)}</span>
      {@render value()}
    </button>
  {:else}
    <div class="head" aria-hidden="true">
      {@render name()}
      {@render value()}
    </div>
  {/if}
  {#if !folded}
    <div class="body" id="{uid}-body" bind:this={body}>
      <Meter
        aria-labelledby={uid}
        value={meter.used * 100}
        marker={meter.elapsed === undefined ? undefined : meter.elapsed * 100}
        valueText={spokenValue(meter, words)}
        tone={toneOf(meter)}
        warnAt={null}
        dangerAt={null}
      />
      {#if children}
        {@render children()}
      {:else if times}
        <p class="times">
          <span>{times.counts ? `${resets} ${times.in}` : times.in}</span>
          {#if times.at}<span>{times.at}</span>{/if}
        </p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .usage-meter {
    --line: 24px;
    display: grid;
    gap: var(--space-2);
    min-width: 0;
  }
  .body {
    display: grid;
    gap: var(--space-2);
    min-width: 0;
  }
  /* Folded limits follow each other as list lines, each a full touch target
     high. The list around them has a gap of --space-5. */
  .folded + :global(.folded) {
    margin-block-start: calc(max(28px, var(--hit-target)) - var(--line) - var(--space-5));
  }
  /* An old reading: the text and the lit segments take the muted ink, which
     stays readable where a lower opacity would not. */
  .stale {
    --text: var(--muted);
    --accent: var(--muted);
  }
  .times {
    display: flex;
    justify-content: space-between;
    gap: var(--space-4);
  }
  .head {
    display: flex;
    align-items: baseline;
    color: var(--text);
    font-size: var(--type-body);
    line-height: var(--line);
  }
  /* Above the bar, which the touch target reaches into. */
  button.head {
    position: relative;
    z-index: 1;
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    text-align: start;
  }
  /* The touch target reaches past the line, so the line keeps its height. */
  button.head::before {
    position: absolute;
    inset: calc((var(--line) - max(var(--line), var(--hit-target))) / 2) 0;
    content: "";
  }
  /* Hardpoint's Disclosure chevron: down while closed, up while open. */
  .chevron {
    flex: none;
    align-self: start;
    width: 16px;
    height: var(--line);
    margin-inline-start: var(--space-1);
    background-color: var(--muted);
    mask: var(--select-chevron) center / 16px 16px no-repeat;
    transition: transform var(--dur-pop-exit) var(--settle);
  }
  [aria-expanded="true"] .chevron {
    transform: rotate(180deg);
    transition-duration: var(--dur-pop);
  }
  @media (prefers-reduced-motion: reduce) {
    .chevron {
      transition: none;
    }
  }
  @media (hover: hover) and (pointer: fine) {
    button.head:hover .name {
      text-decoration: underline;
      text-decoration-thickness: 1px;
      text-underline-offset: 0.3em;
    }
  }
  button.head:active .chevron {
    background-color: var(--text);
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .note {
    color: var(--muted);
    font-size: var(--type-caption);
  }
  .name > .note {
    margin-inline-start: var(--space-1);
  }
  .value {
    display: flex;
    flex: none;
    align-items: baseline;
    gap: var(--space-3);
    margin-inline-start: auto;
    padding-inline-start: var(--space-4);
    font-variant-numeric: tabular-nums;
  }
  .words {
    color: var(--muted);
    font-size: var(--type-caption);
  }
  [data-tone="warn"] .words {
    color: var(--warn);
  }
  [data-tone="danger"] .words {
    color: var(--danger);
  }
  .times {
    max-width: none;
    margin: 0;
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
  }
  .times > :first-child::first-letter {
    text-transform: uppercase;
  }
  @media (pointer: fine) {
    .usage-meter {
      --line: 20px;
    }
    .head {
      font-size: var(--type-dense);
    }
  }
</style>
