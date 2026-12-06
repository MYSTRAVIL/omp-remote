<script lang="ts">
  // A message's or tool card's images and videos; the contract is in
  // media.ts.
  import { onDestroy } from "svelte";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import FramedImage from "./FramedImage.svelte";
  import type { MediaProps } from "./media";

  let { entries, onOverlay }: MediaProps = $props();

  /** The image the viewer shows, by `mediaId`, while it is open. */
  let viewing = $state<string | undefined>();
  // One viewer open at a time, holding its history entry, so back closes it.
  const viewer = new DialogState(
    (close) => onOverlay(close),
    () => {
      viewing = undefined;
    },
  );

  function view(mediaId: string): void {
    viewing = mediaId;
    viewer.show();
  }

  // Gone with its entry or its session: an open viewer closes and pops its
  // history entry.
  onDestroy(() => viewer.close());
</script>

{#each entries as m (m.mediaId)}
  {#if m.status === "ready" && m.dataUrl && m.mimeType.startsWith("video/")}
    <!-- svelte-ignore a11y_media_has_caption (host recordings carry no caption track) -->
    <video class="media-video" src={m.dataUrl} controls playsinline preload="metadata" aria-label={m.name ?? "video"}></video>
  {:else if m.status === "error" || m.status === "expired"}
    <div class="media-error hp-caption">{m.status === "expired" ? "Image no longer available on the host" : "[image unavailable]"}</div>
  {:else}
    <FramedImage
      entry={m}
      open={viewer.open && viewing === m.mediaId}
      onopenchange={(open) => (open ? view(m.mediaId) : viewer.close())}
    />
  {/if}
{/each}

<style>
  /* A video this phone sent: plays in the bubble from its own copy. */
  .media-video {
    display: block;
    max-width: 100%;
    max-height: 60vh;
    border: 1px solid var(--border);
    background: var(--canvas);
  }
  .media-error {
    color: var(--muted);
  }
</style>
