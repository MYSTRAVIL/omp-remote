<script lang="ts">
  // A local file a reply embeds with `<iframe>`: a video, sound, a picture, an
  // HTML page, two pictures or videos to compare, or a set of pictures. A row
  // says what it is; a tap fetches it from the host (`embed-loads.ts`), which
  // can take a while for a video, and the file then stands in its place, where
  // the reader can write notes on it (`EmbedStage.svelte`). Nothing loads by
  // itself: it would cost mobile data.
  import { Button, Progress, Spinner } from "@mystravil/hardpoint";
  import type { LocalEmbed } from "@omp-remote/protocol";
  import type { EmbedLoad, EmbedRef } from "../../core/embed-loads";
  import { moment, quoted } from "../../core/embed-notes";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import { tracker } from "../tracker.svelte";
  import Compare from "./Compare.svelte";
  import EmbedPage from "./EmbedPage.svelte";
  import EmbedSet from "./EmbedSet.svelte";
  import EmbedStage from "./EmbedStage.svelte";
  import { EMBED_PROBLEM } from "./embed-card";
  import { ShownFrame, holdMedia } from "./embed-stage";
  import type { EmbedSource } from "./markdown";

  interface Props {
    /** The tag's `src`, as written. */
    src: string;
    /** Its title; "" for none. */
    label: string;
    local: LocalEmbed;
    files: EmbedSource;
    onOverlay: OverlayOpener;
  }

  let { src, label, local, files, onOverlay }: Props = $props();

  const KIND = {
    video: { name: "Video", glyph: "M8 5.5v13l10.5-6.5z" },
    audio: { name: "Sound", glyph: "M4 10v4h4l5 4V6L8 10zM16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11" },
    image: { name: "Picture", glyph: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4" },
    page: { name: "Page", glyph: "M4 5h16v14H4zM4 9h16" },
  } as const;

  const compares = $derived(!local.set && local.files.length === 2);
  const names = $derived(local.files.map((file) => file.split(/[\\/]/).at(-1) ?? file));
  const title = $derived(label || names.join(local.set ? ", " : " and "));
  /** The kind, the moment it opens at, and the file when the title is not it. */
  const detail = $derived(
    [
      local.set ? "Pictures" : compares ? "Compare" : KIND[local.kind].name,
      ...(local.from === undefined ? [] : [clock(local.from)]),
      ...(label ? [names.join(local.set ? ", " : " and ")] : []),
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
  const listed = $derived.by(() => {
    track();
    return local.set ? files.loads.getSet({ sessionId: files.sessionId, msgId: files.msgId, src }) : undefined;
  });
  const failed = $derived([listed, ...loads].find((load) => load?.status === "failed"));
  /** Asked for, and not here yet. */
  const loading = $derived(
    failed === undefined &&
      (local.set ? listed?.status === "loading" : loads.some(Boolean) && ready.length < refs.length),
  );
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

  let card: HTMLDivElement;
  /** The row's height, which the card keeps while it loads: a feed that got
   *  shorter for a moment would count as scrolled to its end. */
  let held = $state(0);

  function open(): void {
    held = card.getBoundingClientRect().height;
    if (local.set) {
      files.loads.openSet({ sessionId: files.sessionId, msgId: files.msgId, src });
      return;
    }
    for (const ref of refs) files.loads.open(ref);
  }

  // ---- Notes -----------------------------------------------------------------

  let picture = $state<HTMLImageElement>();
  let player = $state<HTMLMediaElement>();
  const frame = new ShownFrame();
  const original = $derived(ready[0]?.original);

  /** A note names what the host says of the original; an older host says nothing. */
  const notes = $derived(ready.every((load) => load.original) ? files.notes?.taker(files.sessionId) : undefined);

  function where(): string {
    if (!original) return "";
    const name = quoted(original.name);
    return local.kind === "image" ? name : `${name} ${moment(frame.time(original.fps), original)}`;
  }

  const megabytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);
</script>

<div class="embed-card" bind:this={card} style:min-height={loading ? `${held}px` : undefined}>
  {#if listed?.status === "ready" && files.notes}
    <EmbedSet {src} {title} names={listed.files} {files} notes={files.notes} {onOverlay} />
  {:else if ready.length === refs.length && ready[0]}
    {@const [first, second] = ready}
    {@const caption = [title, first.note].filter(Boolean).join(" · ")}
    {#if second}
      <Compare
        kind={local.kind === "video" ? "video" : "image"}
        {title}
        {caption}
        left={first.url}
        right={second.url}
        {names}
        originals={ready.map((load) => load.original)}
        {notes}
        {onOverlay}
      />
    {:else if local.kind === "video"}
      <EmbedStage
        {title}
        {caption}
        {where}
        at={() => (player instanceof HTMLVideoElement ? player : undefined)}
        original={() => original}
        hold={() => holdMedia(player)}
        {notes}
        {onOverlay}
      >
        {#snippet children({ noting })}
          <!-- Its controls would cover what is at the bottom of the picture. -->
          <!-- svelte-ignore a11y_media_has_caption (host files carry no caption track) -->
          <video
            bind:this={player}
            class="embed-media"
            src={first.url}
            controls={!noting}
            playsinline
            preload="metadata"
            aria-label={title}
            {@attach frame.watch}
          ></video>
        {/snippet}
      </EmbedStage>
    {:else if local.kind === "audio"}
      <EmbedStage {title} {caption} {where} hold={() => holdMedia(player)} {notes} {onOverlay}>
        {#snippet children()}
          <audio
            bind:this={player}
            class="embed-sound"
            src={first.url}
            controls
            preload="metadata"
            aria-label={title}
            {@attach frame.watch}
          ></audio>
        {/snippet}
      </EmbedStage>
    {:else if local.kind === "image"}
      <EmbedStage {title} {caption} {where} at={() => picture} {notes} {onOverlay}>
        {#snippet children()}
          <img bind:this={picture} class="embed-media" src={first.url} alt={title} draggable="false" />
        {/snippet}
      </EmbedStage>
    {:else}
      <EmbedPage page={first.blob} {title} />
      <p class="embed-caption hp-caption">{caption}</p>
    {/if}
  {:else if failed?.status === "failed"}
    <div class="embed-row">
      <Glyph d={KIND[local.kind].glyph} />
      <span class="embed-words">
        <span class="embed-title">{title}</span>
        <span class="embed-detail" role="status">{EMBED_PROBLEM[failed.code]}</span>
      </span>
      <Button variant="secondary" type="button" onclick={open}>Try again</Button>
    </div>
  {:else if loading}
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
