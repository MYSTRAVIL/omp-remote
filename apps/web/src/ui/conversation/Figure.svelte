<script lang="ts">
  // A picture in a reply or an ask form that its text holds whole: a drawing
  // (`figure-svg.ts` made it an image), or an image in a `data:` URL. It is as
  // wide as its column at most, and a button that opens it in Hardpoint's
  // ImageViewer (zoom, pan, Download), whose history entry lets back close
  // it. A magnifier under its corner says so, since a phone has no zoom
  // cursor. A source the browser cannot draw shows the fallback instead, until
  // the source changes.
  import { ImageViewer, toast } from "@mystravil/hardpoint";
  import { type Snippet, onDestroy } from "svelte";
  import { DialogState, type OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import type { Picture } from "./figure-svg";
  import { downloadFileName, saveImage } from "./image-save";

  interface Props {
    picture: Picture;
    /** Gives the open viewer its history entry (`ControlHandlers.onOverlay`). */
    onOverlay: OverlayOpener;
    /** Shown for a source the browser cannot draw. */
    fallback: Snippet;
  }

  let { picture, onOverlay, fallback }: Props = $props();
  const mimeType = $derived(/^data:([^;,]+)/.exec(picture.src)?.[1] ?? "");

  /** The image that failed to draw. */
  let failed = $state<string | undefined>();
  const viewer = new DialogState((close) => onOverlay(close));
  // Gone with its message: an open viewer closes and pops its history entry.
  onDestroy(() => viewer.close());

  function fail(): void {
    failed = picture.src;
    viewer.close();
  }
</script>

{#if failed === picture.src}
  {@render fallback()}
{:else}
  <div class="figure">
    <ImageViewer
      bind:open={() => viewer.open, (open) => (viewer.open = open)}
      src={picture.src}
      alt={picture.label}
      title={picture.label}
      ondownload={() => saveImage(picture.src, downloadFileName(mimeType, picture.label), () => toast("Saved"))}
    >
      {#snippet trigger({ props })}
        <button {...props} type="button" class="figure-open" aria-label="Open {picture.label}"
          ><img
            class="figure-image"
            src={picture.src}
            alt=""
            width={picture.width}
            height={picture.height}
            onerror={fail}
          /><span class="figure-hint"><Glyph d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16 16l4.5 4.5M11 8v6M8 11h6" /></span></button
        >
      {/snippet}
    </ImageViewer>
  </div>
{/if}

<style>
  /* A block's gap in Hardpoint's prose box, which spaces only its own block elements. */
  .figure:not(:first-child) {
    margin-block-start: 1em;
  }
  .figure-open {
    display: block;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: none;
    cursor: zoom-in;
  }
  .figure-image {
    display: block;
    max-width: 100%;
    height: auto;
  }
  /* In a row of its own: a drawing often reaches its edges, so an icon over it
     would hide a part. */
  .figure-hint {
    display: flex;
    justify-content: flex-end;
    padding-top: var(--space-1);
    color: var(--muted);
  }
  .figure-hint :global(.icon) {
    width: 16px;
    height: 16px;
  }
</style>
