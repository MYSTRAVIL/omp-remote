<script lang="ts" module>
  /** Each image's natural size once it loaded, by `mediaId`: drawn again
   *  (a session view mounted afresh, "Show earlier", a run regrouped), an
   *  image takes its box at once instead of growing from nothing. */
  const sizes = new Map<string, { width: number; height: number }>();
</script>

<script lang="ts">
  // One image of a message or tool card (Media.svelte), in a Hardpoint
  // MediaFrame that stays from the moment the image is announced. Until the
  // image draws, a Hardpoint Skeleton block fills the frame: at the size the
  // image last drew at (`sizes`), or a 4:3 box up to 360px wide the first
  // time. The block shows only after Hardpoint's --skeleton-delay, so an image
  // drawn again from the cache, or one that arrives quickly, appears at once.
  // One that arrives while the block shows fades in over it for --dur-reveal
  // on --settle, as Hardpoint's LoadRegion does; with reduced motion it cuts
  // in. Hardpoint's MediaImage does the same in a frame of fixed ratio, but
  // these images draw at their own size, and its fade also runs under reduced
  // motion, which the app keeps still.
  import { ImageViewer, MediaFrame, Skeleton, toast } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import type { MediaEntry } from "../../core/transcript";
  import { downloadFileName, saveImage } from "./image-save";

  let {
    entry,
    open,
    onopenchange,
  }: {
    /** An image still on its way (deferred, loading) or ready to draw. */
    entry: MediaEntry;
    /** Whether this image's viewer is the one open. */
    open: boolean;
    onopenchange: (open: boolean) => void;
  } = $props();

  // Each image keeps its frame for its `mediaId` (Media.svelte keys by it).
  const id = untrack(() => entry.mediaId);
  /** The size it drew at before, read once: the box it takes from the start. */
  const cached = sizes.get(id);

  const src = $derived(entry.status === "ready" ? entry.dataUrl : undefined);
  const label = $derived(entry.name?.trim() || undefined);
  const filename = $derived(downloadFileName(entry.mimeType, entry.name));

  const reduceMotion = new MediaQuery("prefers-reduced-motion: reduce");

  // waiting: no image yet, or not decoded; the block holds the frame.
  // fade: the image fades in over the block. shown: the image alone.
  type Phase = "waiting" | "fade" | "shown";
  let phase = $state<Phase>("waiting");
  /** The <img> holds the frame's box: it has a cached size, or it has drawn
   *  (a broken image shows as the browser draws it). */
  let holdsBox = $state(cached !== undefined);

  function watch(img: HTMLImageElement) {
    return untrack(() => {
      let alive = true;
      const blockShown = (): boolean =>
        img.closest(".media-frame")?.querySelector(":scope > .media-skeleton")?.getAttribute("data-state") ===
        "visible";
      const measure = (): void => {
        if (img.naturalWidth > 0) {
          sizes.set(id, { width: img.naturalWidth, height: img.naturalHeight });
          holdsBox = true;
        }
      };
      /** The image draws: over the block with a fade while the block shows,
       *  else at once. */
      const reveal = (fade: boolean): void => {
        if (!alive || phase !== "waiting") return;
        holdsBox = true;
        phase = fade && blockShown() && !reduceMotion.current ? "fade" : "shown";
      };
      const fail = (): void => reveal(false);
      // Decoded first, so the fade's first frame is never blank.
      const arrive = (): void => {
        measure();
        img.decode().then(
          () => reveal(true),
          () => reveal(img.naturalWidth > 0),
        );
      };

      if (img.complete && img.naturalWidth > 0) {
        // Drawn again from the cache before the block showed: at once, with
        // no blank frame first.
        if (!blockShown()) {
          measure();
          phase = "shown";
        } else arrive();
      } else if (img.complete) {
        // Broken before this ran, or an SVG without a size of its own.
        img.decode().then(() => reveal(true), fail);
      }
      // The fade's end, or its cancel: the block goes.
      const settle = (): void => {
        if (alive && phase === "fade") phase = "shown";
      };
      img.addEventListener("load", arrive);
      img.addEventListener("error", fail);
      img.addEventListener("animationend", settle);
      img.addEventListener("animationcancel", settle);
      return () => {
        alive = false;
        img.removeEventListener("load", arrive);
        img.removeEventListener("error", fail);
        img.removeEventListener("animationend", settle);
        img.removeEventListener("animationcancel", settle);
      };
    });
  }
</script>

<MediaFrame class="media-frame">
  {#if phase !== "shown"}
    <Skeleton variant="block" class="media-skeleton" height="100%" />
  {/if}
  {#if !src || !holdsBox}
    <!-- The frame's box until the image holds it. -->
    <span
      class="media-box"
      style:width={cached ? `${cached.width}px` : undefined}
      style:aspect-ratio={cached ? `${cached.width} / ${cached.height}` : undefined}
    ></span>
  {/if}
  {#if src}
    <ImageViewer
      bind:open={() => open, onopenchange}
      {src}
      alt={label ?? "Image"}
      title={label}
      aria-label={label ? undefined : "Image viewer"}
      ondownload={() => saveImage(src, filename, () => toast("Saved"))}
    >
      {#snippet trigger({ props })}
        <button {...props} type="button" class="media-open" aria-label="Open {label ?? 'image'}"
          ><img
            class="media-image"
            class:is-waiting={phase === "waiting"}
            class:is-arriving={phase === "fade"}
            class:is-unsized={!holdsBox}
            {src}
            alt=""
            width={cached?.width}
            height={cached?.height}
            {@attach watch}
          /></button
        >
      {/snippet}
    </ImageViewer>
  {:else}
    <span class="hp-visually-hidden">loading image…</span>
  {/if}
</MediaFrame>

<style>
  /* The frame hugs its image, never wider than the column. MediaFrame's root
     is Hardpoint's element, so it is reached through our class. */
  :global(.hp-media-frame.media-frame) {
    width: fit-content;
    max-width: 100%;
  }
  /* The block lies under the image, over the frame's whole inner box. */
  :global(.hp-skeleton.media-skeleton) {
    position: absolute;
    inset: 0;
  }
  .media-box {
    display: block;
    width: 360px;
    max-width: 100%;
    aspect-ratio: 4 / 3;
  }
  /* Positioned, so it paints over the block. */
  .media-open {
    position: relative;
    display: block;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: none;
    cursor: zoom-in;
  }
  .media-image {
    display: block;
    max-width: 100%;
    height: auto;
  }
  .is-waiting {
    opacity: 0;
  }
  /* Until it holds the box, out of the layout: an image that takes its size
     before its load event never stacks under the 4:3 box. */
  .is-unsized {
    position: absolute;
  }
  /* Opacity only; the app's reduced-motion rule stops it, and reduced
     motion never reaches this phase. */
  .is-arriving {
    animation: media-reveal var(--dur-reveal) var(--settle);
  }
  @keyframes media-reveal {
    from {
      opacity: 0;
    }
  }
</style>
