<script lang="ts">
  // A local file a reply embeds with `<iframe>`: a video, sound, a picture, an
  // HTML page, or two pictures or videos to compare. A row says what it is; a
  // tap fetches it from the host (`embed-loads.ts`), which can take a while for
  // a video, and the file then stands in its place. Nothing loads by itself: it
  // would cost mobile data.
  import { Button, Progress, Spinner } from "@mystravil/hardpoint";
  import type { EmbedErrorFrame, LocalEmbed } from "@omp-remote/protocol";
  import type { EmbedLoad, EmbedRef } from "../../core/embed-loads";
  import Glyph from "../shell/Glyph.svelte";
  import { tracker } from "../tracker.svelte";
  import Compare from "./Compare.svelte";
  import EmbedPage from "./EmbedPage.svelte";
  import type { EmbedSource } from "./markdown";

  interface Props {
    /** The tag's `src`, as written. */
    src: string;
    /** Its title; "" for none. */
    label: string;
    local: LocalEmbed;
    files: EmbedSource;
  }

  let { src, label, local, files }: Props = $props();

  const KIND = {
    video: { name: "Video", glyph: "M8 5.5v13l10.5-6.5z" },
    audio: { name: "Sound", glyph: "M4 10v4h4l5 4V6L8 10zM16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11" },
    image: { name: "Picture", glyph: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4" },
    page: { name: "Page", glyph: "M4 5h16v14H4zM4 9h16" },
  } as const;
  const PROBLEM: Record<EmbedErrorFrame["code"], string> = {
    missing: "The file is not on the host any more.",
    tooLarge: "The file is too large to send.",
    failed: "The host could not prepare the file.",
    noFfmpeg: "The host needs ffmpeg for this file.",
  };

  const compares = $derived(local.files.length === 2);
  const names = $derived(local.files.map((file) => file.split(/[\\/]/).at(-1) ?? file));
  const title = $derived(label || names.join(" and "));
  /** The kind, the moment it opens at, and the file when the title is not it. */
  const detail = $derived(
    [
      compares ? "Compare" : KIND[local.kind].name,
      ...(local.from === undefined ? [] : [clock(local.from)]),
      ...(label ? [names.join(" and ")] : []),
    ].join(" · "),
  );

  function clock(seconds: number): string {
    return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  }

  const refs = $derived<EmbedRef[]>(
    (compares ? ([0, 1] as const) : ([0] as const)).map((part) => ({
      sessionId: files.sessionId,
      msgId: files.msgId,
      src,
      part,
    })),
  );
  const track = $derived(tracker(files.loads));
  const loads = $derived.by(() => {
    track();
    return refs.map((ref) => files.loads.get(ref));
  });
  const ready = $derived(
    loads.filter((load): load is Extract<EmbedLoad, { status: "ready" }> => load?.status === "ready"),
  );
  const failed = $derived(loads.find((load) => load?.status === "failed"));
  /** The share of a file on its way; 0 of 0 while the host prepares it. */
  const progress = $derived.by(() => {
    let received = 0;
    let size = 0;
    for (const load of loads) {
      if (load?.status === "ready") {
        received += load.blob.size;
        size += load.blob.size;
      } else if (load?.status === "loading") {
        if (load.size === 0) return { received: 0, size: 0 };
        received += load.received;
        size += load.size;
      }
    }
    return { received, size };
  });

  $effect(() => {
    const release = refs.map((ref) => files.loads.hold(ref));
    return () => {
      for (const let_go of release) let_go();
    };
  });

  function open(): void {
    for (const ref of refs) files.loads.open(ref);
  }

  const megabytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);
</script>

<div class="embed-card">
  {#if ready.length === refs.length && ready[0]}
    {@const [first, second] = ready}
    {#if second}
      <Compare kind={local.kind === "video" ? "video" : "image"} left={first.url} right={second.url} {names} />
    {:else if local.kind === "video"}
      <!-- svelte-ignore a11y_media_has_caption (host files carry no caption track) -->
      <video class="embed-media" src={first.url} controls playsinline preload="metadata" aria-label={title}></video>
    {:else if local.kind === "audio"}
      <audio class="embed-sound" src={first.url} controls preload="metadata" aria-label={title}></audio>
    {:else if local.kind === "image"}
      <img class="embed-media" src={first.url} alt={title} />
    {:else}
      <EmbedPage page={first.blob} {title} />
    {/if}
    <p class="embed-caption hp-caption">{[title, first.note].filter(Boolean).join(" · ")}</p>
  {:else if failed?.status === "failed"}
    <div class="embed-row">
      <Glyph d={KIND[local.kind].glyph} />
      <span class="embed-words">
        <span class="embed-title">{title}</span>
        <span class="embed-detail" role="status">{PROBLEM[failed.code]}</span>
      </span>
      <Button variant="secondary" type="button" onclick={open}>Try again</Button>
    </div>
  {:else if loads.some(Boolean)}
    <div class="embed-row embed-loading">
      {#if progress.size === 0}
        <Spinner label="Preparing {title}" />
      {:else}
        <Progress
          label={title}
          value={progress.received}
          max={progress.size}
          valueText="{megabytes(progress.received)} of {megabytes(progress.size)} MB"
        />
      {/if}
    </div>
  {:else}
    <button type="button" class="embed-row embed-open" onclick={open}>
      <Glyph d={KIND[local.kind].glyph} />
      <span class="embed-words">
        <span class="embed-title">{title}</span>
        <span class="embed-detail">{detail}</span>
      </span>
    </button>
  {/if}
</div>

<style>
  .embed-card {
    border: 1px solid var(--border);
    background: var(--canvas);
  }
  .embed-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-height: 56px;
    padding: var(--space-2) var(--space-3);
    color: var(--text);
    text-align: start;
  }
  .embed-open {
    border: 0;
    background: none;
    font: inherit;
    cursor: pointer;
  }
  .embed-open:hover {
    background: var(--surface-hover);
  }
  .embed-open:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .embed-loading > :global(*) {
    flex: 1;
  }
  .embed-words {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .embed-title {
    overflow-wrap: anywhere;
  }
  .embed-detail {
    color: var(--muted);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
  }
  .embed-media {
    display: block;
    width: 100%;
    max-height: 70dvh;
    background: var(--canvas);
    object-fit: contain;
  }
  .embed-sound {
    display: block;
    width: 100%;
  }
  .embed-caption {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    color: var(--muted);
  }
</style>
