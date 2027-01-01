<script lang="ts">
  // The pictures of a set a reply embeds, one at a time, with a row of small
  // ones: buttons, a swipe, the arrow keys or the row go through them. A large
  // one is fetched when it shows; its small copy stands in its place until
  // then. Pick keeps its name for the next message (`EmbedNotes`).
  import { Button, Progress, Spinner, toast } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import type { EmbedRef } from "../../core/embed-loads";
  import { type EmbedNotes, NOTES_FULL, quoted } from "../../core/embed-notes";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import { tracker } from "../tracker.svelte";
  import EmbedStage from "./EmbedStage.svelte";
  import EmbedThumb from "./EmbedThumb.svelte";
  import { EMBED_PROBLEM } from "./embed-card";
  import type { EmbedSource } from "./markdown";

  interface Props {
    src: string;
    title: string;
    names: readonly string[];
    files: EmbedSource;
    notes: EmbedNotes;
    onOverlay: OverlayOpener;
  }

  let { src, title, names, files, notes, onOverlay }: Props = $props();

  let index = $state(0);
  const name = $derived(names[index] ?? "");
  const several = $derived(names.length > 1);

  const refOf = (file: string): EmbedRef => ({
    sessionId: files.sessionId,
    msgId: files.msgId,
    src,
    part: 0,
    file,
  });
  const smallOf = (file: string): EmbedRef => ({ ...refOf(file), small: true });
  const large = $derived(refOf(name));
  $effect(() => {
    const ref = large;
    return untrack(() => {
      const release = files.loads.hold(ref);
      files.loads.open(ref);
      return release;
    });
  });
  const track = $derived(tracker(files.loads));
  const load = $derived.by(() => {
    track();
    return files.loads.get(large);
  });
  const small = $derived.by(() => {
    track();
    const copy = files.loads.get(smallOf(name));
    return copy?.status === "ready" ? copy.url : undefined;
  });

  const trackNotes = $derived(tracker(notes));
  const picks = $derived.by(() => {
    trackNotes();
    return new Set(names.filter((each) => notes.picked(files.sessionId, each)));
  });
  const picked = $derived(picks.has(name));
  const taker = $derived(notes.taker(files.sessionId));

  let picture = $state<HTMLImageElement>();

  function show(next: number): void {
    index = (next + names.length) % names.length;
  }

  function keydown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey || event.target instanceof HTMLInputElement) return;
    if (!several || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    show(index + (event.key === "ArrowLeft" ? -1 : 1));
  }

  /** Where a finger came down; a second finger is a pinch. */
  let start: Touch | undefined;
  function touchStart(event: TouchEvent): void {
    start = event.touches.length === 1 ? event.touches[0] : undefined;
  }
  function touchEnd(event: TouchEvent): void {
    const end = event.changedTouches[0];
    if (!start || !end || !several) return;
    const x = end.clientX - start.clientX;
    const y = end.clientY - start.clientY;
    start = undefined;
    if (Math.abs(x) < 50 || Math.abs(x) < 1.5 * Math.abs(y)) return;
    event.preventDefault();
    show(index + (x < 0 ? 1 : -1));
  }
</script>

<EmbedStage
  {title}
  caption="{several ? `${index + 1} / ${names.length}  ` : ''}{name.split('/').at(-1)}"
  where={() => quoted(name)}
  at={() => (load?.status === "ready" ? picture : undefined)}
  notes={load?.status === "ready" ? taker : undefined}
  onkeydown={keydown}
  {onOverlay}
>
  {#snippet children({ fill })}
    <!-- The button under it fills the screen for a keyboard; a swipe has the buttons beside it. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="view" onclick={fill} ontouchstart={touchStart} ontouchend={touchEnd}>
      {#if load?.status === "ready"}
        <img bind:this={picture} class="picture" src={load.url} alt={name} draggable="false" />
      {:else}
        {#if small}<img class="picture is-small" src={small} alt="" draggable="false" />{/if}
        <div class="wait">
          {#if load?.status === "failed"}
            <p class="problem" role="status">{EMBED_PROBLEM[load.code]}</p>
            <Button
              type="button"
              variant="secondary"
              onclick={(event: MouseEvent) => {
                event.stopPropagation();
                files.loads.open(large);
              }}>Try again</Button
            >
          {:else if load?.status === "loading" && load.size > 0}
            <Progress label={name} value={load.received} max={load.size} />
          {:else}
            <Spinner label="Loading {name}" />
          {/if}
        </div>
      {/if}
    </div>
  {/snippet}
  {#snippet row()}
    {#if several}
      <div class="strip" role="group" aria-label="Pictures of {title}">
        {#each names as each, n (each)}
          <EmbedThumb
            loads={files.loads}
            of={smallOf(each)}
            name={each}
            number={n + 1}
            current={n === index}
            picked={picks.has(each)}
            onclick={() => show(n)}
          />
        {/each}
      </div>
    {/if}
  {/snippet}
  {#snippet buttons()}
    {#if several}
      <Button icon type="button" variant="secondary" aria-label="Previous picture" onclick={() => show(index - 1)}
        ><Glyph d="M15 5l-7 7 7 7" /></Button
      >
      <Button icon type="button" variant="secondary" aria-label="Next picture" onclick={() => show(index + 1)}
        ><Glyph d="M9 5l7 7-7 7" /></Button
      >
      <Button
        type="button"
        variant={picked ? "primary" : "secondary"}
        onclick={() => {
          if (!notes.pick(files.sessionId, name, !picked)) toast(NOTES_FULL);
        }}>{picked ? "Unpick" : "Pick"}</Button
      >
    {/if}
  {/snippet}
</EmbedStage>

<style>
  .view {
    position: relative;
    display: grid;
    min-height: 180px;
    align-items: center;
    cursor: zoom-in;
    touch-action: pan-y pinch-zoom;
  }
  :global(.is-full) .view {
    cursor: default;
  }
  .picture {
    display: block;
    width: 100%;
    max-height: 70dvh;
    object-fit: contain;
  }
  :global(.is-full) .picture {
    position: absolute;
    inset: 0;
    height: 100%;
    max-height: none;
  }
  .picture.is-small {
    opacity: 0.5;
  }
  .wait {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: var(--space-3);
  }
  .problem {
    margin: 0;
    color: var(--text);
  }
  .strip {
    display: flex;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3) 0;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--canvas);
  }
</style>
