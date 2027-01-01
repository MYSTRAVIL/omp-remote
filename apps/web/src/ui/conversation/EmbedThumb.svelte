<script lang="ts">
  // A picture in the row of a set: a small copy, fetched once it scrolls into
  // view, and its number until then.
  import type { EmbedLoads, EmbedRef } from "../../core/embed-loads";
  import { tracker } from "../tracker.svelte";

  interface Props {
    loads: EmbedLoads;
    of: EmbedRef;
    name: string;
    number: number;
    current: boolean;
    picked: boolean;
    onclick: () => void;
  }

  let { loads, of, name, number, current, picked, onclick }: Props = $props();

  const track = $derived(tracker(loads));
  const load = $derived.by(() => {
    track();
    return loads.get(of);
  });

  function fetchInView(node: HTMLElement): () => void {
    const release = loads.hold(of);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        loads.open(of);
      },
      // The next few, so a slow swipe meets them ready.
      { root: node.parentElement, rootMargin: "0px 160px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      release();
    };
  }

  /** The row follows the picture shown. */
  function follow(node: HTMLElement): void {
    const strip = node.parentElement;
    if (!current || !strip) return;
    strip.scrollLeft = node.offsetLeft - strip.offsetLeft - (strip.clientWidth - node.offsetWidth) / 2;
  }
</script>

<button
  type="button"
  class={["thumb", picked && "is-picked"]}
  aria-label="{name}{picked ? ', picked' : ''}"
  aria-current={current ? "true" : undefined}
  title={name}
  {onclick}
  {@attach fetchInView}
  {@attach follow}
>
  {#if load?.status === "ready"}<img class="thumb-image" src={load.url} alt="" draggable="false" />{:else}{number}{/if}
  {#if picked}<span class="thumb-mark" aria-hidden="true">✓</span>{/if}
</button>

<style>
  .thumb {
    position: relative;
    display: grid;
    flex: none;
    place-items: center;
    box-sizing: border-box;
    min-width: 56px;
    height: 56px;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    font: inherit;
    font-size: var(--type-caption);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .thumb-image {
    display: block;
    width: auto;
    max-width: 100px;
    height: 54px;
    object-fit: cover;
    opacity: 0.6;
  }
  .thumb[aria-current] .thumb-image,
  .thumb:hover .thumb-image {
    opacity: 1;
  }
  .thumb[aria-current] {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 2px var(--accent);
    color: var(--text);
  }
  .thumb[aria-current] .thumb-image {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .thumb:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .thumb-mark {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 18px;
    height: 18px;
    background: var(--accent);
    color: var(--canvas);
    font-size: 12px;
    line-height: 18px;
    text-align: center;
  }
</style>
