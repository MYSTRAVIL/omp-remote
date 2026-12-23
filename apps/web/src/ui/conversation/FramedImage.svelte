<script lang="ts" module>
  /** Each image's natural size once it loaded, by `mediaId`: drawn again
   *  (a session view mounted afresh, "Show earlier", a run regrouped), an
   *  image takes its box at once instead of growing from nothing. */
  const sizes = new Map<string, { width: number; height: number }>();
</script>

<script lang="ts">
  // One image of a message or tool card (Media.svelte), in a Hardpoint
  // MediaFrame that stays from the moment the image is announced. Hardpoint's
  // MediaImage draws it at its own size and holds its place until then: at
  // the size the image last drew at (`sizes`), or a 4:3 box the first time.
  // The same button and image stand from the start, so an image that lands
  // while the skeleton block shows fades in over it.
  import { ImageViewer, MediaFrame, MediaImage, toast } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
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

  function remember(event: Event): void {
    const img = event.currentTarget;
    if (img instanceof HTMLImageElement && img.naturalWidth > 0)
      sizes.set(id, { width: img.naturalWidth, height: img.naturalHeight });
  }

  function save(): void {
    if (src !== undefined) void saveImage(src, filename, () => toast("Saved"));
  }
</script>

<MediaFrame class="media-frame">
  <ImageViewer
    bind:open={() => open, onopenchange}
    src={src ?? ""}
    alt={label ?? "Image"}
    title={label}
    aria-label={label ? undefined : "Image viewer"}
    ondownload={save}
  >
    {#snippet trigger({ props })}
      <button
        {...props}
        type="button"
        class="media-open"
        disabled={src === undefined}
        aria-label={src === undefined ? "Loading image" : `Open ${label ?? "image"}`}
        ><MediaImage
          fit="natural"
          class="media-image"
          {src}
          alt={label ?? "Image"}
          width={cached?.width}
          height={cached?.height}
          onload={remember}
        /></button
      >
    {/snippet}
  </ImageViewer>
</MediaFrame>

<style>
  /* The frame hugs its image, never wider than the column. MediaFrame's root
     is Hardpoint's element, so it is reached through our class. */
  :global(.hp-media-frame.media-frame) {
    width: fit-content;
    max-width: 100%;
  }
  .media-open {
    display: block;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: none;
    cursor: zoom-in;
  }
  .media-open:disabled {
    cursor: default;
  }
</style>
