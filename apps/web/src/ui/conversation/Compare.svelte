<script lang="ts">
  // Two pictures or two videos over each other with a line between them that a
  // finger moves. The line is a range input over the picture, so it takes keys
  // and a screen reader too. Videos play together; the second follows the
  // first. A note names the side that was marked, or both.
  import { Button } from "@mystravil/hardpoint";
  import type { EmbedOriginal } from "@omp-remote/protocol";
  import { type NoteTaker, moment, quoted } from "../../core/embed-notes";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import EmbedStage from "./EmbedStage.svelte";
  import { type Picture, ShownFrame, holdMedia } from "./embed-stage";

  interface Props {
    kind: "image" | "video";
    title: string;
    caption: string;
    left: string;
    right: string;
    names: readonly string[];
    /** What both were made from; absent from a host too old for notes. */
    originals: readonly (EmbedOriginal | undefined)[];
    notes?: NoteTaker | undefined;
    onOverlay: OverlayOpener;
  }

  let { kind, title, caption, left, right, names, originals, notes, onOverlay }: Props = $props();

  let at = $state(50);
  let box = $state<HTMLDivElement>();
  let images = $state<HTMLImageElement[]>([]);
  let first = $state<HTMLVideoElement>();
  let second = $state<HTMLVideoElement>();
  const frames = [new ShownFrame(), new ShownFrame()] as const;
  let playing = $state(false);
  let time = $state(0);
  let duration = $state(0);
  let soundOf = $state<"left" | "right">("left");

  function toggle(): void {
    if (!first) return;
    if (first.paused) void first.play().catch(() => undefined);
    else first.pause();
  }

  /** Keeps the second video on the first: by its speed for a few frames, by a
   *  jump for more. */
  function follow(): void {
    if (!first || !second) return;
    time = first.currentTime;
    const drift = second.currentTime - first.currentTime;
    if (first.paused || second.ended) return;
    if (Math.abs(drift) > 0.3) second.currentTime = first.currentTime;
    second.playbackRate = Math.abs(drift) < 0.02 ? 1 : 1 - Math.min(0.1, Math.max(-0.1, drift));
  }

  /** However the first one started, the second goes along. */
  function started(): void {
    playing = true;
    if (second && !second.ended) void second.play().catch(() => undefined);
  }

  function paused(): void {
    playing = false;
    second?.pause();
    // The same moment in both, to compare the stopped picture.
    if (first && second) second.currentTime = first.currentTime;
  }

  function seek(to: number): void {
    if (first) first.currentTime = to;
    if (second) second.currentTime = to;
    time = to;
  }

  const sides = $derived<readonly (Picture | undefined)[]>(kind === "video" ? [first, second] : images);

  /** The side of the line a point of the page is on. */
  function sideAt(x: number): Picture | undefined {
    const { left: start, width } = box?.getBoundingClientRect() ?? { left: 0, width: 0 };
    return sides[x - start < (width * at) / 100 ? 0 : 1];
  }

  function where(marked?: Picture): string {
    const side = marked === undefined ? -1 : sides.indexOf(marked);
    const named = originals.map((original, n) => quoted(original?.name ?? names[n] ?? ""));
    const files = side < 0 ? named.join(" and ") : (named[side] ?? "");
    const shown = Math.max(0, side);
    const original = originals[shown];
    return kind === "video" && original ? `${files} ${moment(frames[shown]?.time(original.fps) ?? 0, original)}` : files;
  }
</script>

<EmbedStage
  {title}
  {caption}
  {where}
  at={sideAt}
  original={(picture) => originals[sides.indexOf(picture)]}
  hold={() => holdMedia(first)}
  {notes}
  {onOverlay}
>
  {#snippet children()}
    <div class="compare" style:--at="{at}%" bind:this={box}>
      {#if kind === "image"}
        <img bind:this={images[0]} class="compare-first" src={left} alt={names[0]} />
        <img bind:this={images[1]} class="compare-second" src={right} alt={names[1]} />
      {:else}
        <!-- svelte-ignore a11y_media_has_caption (host files carry no caption track) -->
        <video
          bind:this={first}
          class="compare-first"
          src={left}
          playsinline
          preload="auto"
          muted={soundOf === "right"}
          onloadedmetadata={() => (duration = first?.duration ?? 0)}
          ontimeupdate={follow}
          onplaying={started}
          onpause={paused}
          {@attach frames[0].watch}
        ></video>
        <video
          bind:this={second}
          class="compare-second"
          src={right}
          playsinline
          preload="auto"
          muted={soundOf === "left"}
          {@attach frames[1].watch}
        ></video>
      {/if}
      <span class="compare-line"></span>
      <span class="compare-name">{names[0]}</span>
      <span class="compare-name compare-name-second">{names[1]}</span>
      <input
        class="compare-range"
        type="range"
        min="0"
        max="100"
        step="0.5"
        bind:value={at}
        aria-label="How much of {names[0]} shows"
      />
    </div>
  {/snippet}
  {#snippet row()}
    {#if kind === "video"}
      <div class="compare-bar">
        <Button variant="secondary" type="button" onclick={toggle}>{playing ? "Pause" : "Play"}</Button>
        <input
          class="compare-seek"
          type="range"
          min="0"
          max={duration}
          step="0.05"
          value={time}
          oninput={(event) => seek(event.currentTarget.valueAsNumber)}
          aria-label="Position"
        />
        <Button variant="tertiary" type="button" onclick={() => (soundOf = soundOf === "left" ? "right" : "left")}
          >Sound: {soundOf}</Button
        >
      </div>
    {/if}
  {/snippet}
</EmbedStage>

<style>
  .compare {
    position: relative;
    overflow: hidden;
    background: black;
  }
  .compare-first,
  .compare-second {
    display: block;
    width: 100%;
    max-height: 70dvh;
    object-fit: contain;
  }
  :global(.is-full) .compare-first {
    height: 100%;
    max-height: none;
  }
  .compare-second {
    position: absolute;
    inset: 0;
    height: 100%;
    max-height: none;
    clip-path: inset(0 0 0 var(--at));
  }
  .compare-line {
    position: absolute;
    inset-block: 0;
    left: var(--at);
    width: 2px;
    margin-left: -1px;
    background: white;
    box-shadow: 0 0 4px rgb(0 0 0 / 80%);
  }
  .compare-line::after {
    content: "";
    position: absolute;
    top: 50%;
    left: 50%;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: white;
    box-shadow: 0 0 4px rgb(0 0 0 / 80%);
    translate: -50% -50%;
  }
  .compare-name {
    position: absolute;
    bottom: var(--space-2);
    left: var(--space-2);
    max-width: calc(50% - 2 * var(--space-2));
    overflow: hidden;
    padding: 2px 8px;
    background: rgb(0 0 0 / 70%);
    color: white;
    font-size: var(--type-caption);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .compare-name-second {
    right: var(--space-2);
    left: auto;
  }
  /* Over the whole picture and unseen: the line shows where it is. A swipe up
     or down still scrolls the chat. */
  .compare-range {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: ew-resize;
    touch-action: pan-y;
  }
  .compare:has(.compare-range:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .compare-bar {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3) 0;
  }
  .compare-seek {
    flex: 1;
    min-width: 0;
    height: 44px;
    accent-color: var(--accent);
  }
</style>
