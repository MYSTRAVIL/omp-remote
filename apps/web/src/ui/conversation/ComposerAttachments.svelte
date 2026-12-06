<script lang="ts" module>
  import type { AttachmentKind } from "./composer";

  /** One attachment chip: its file, and how its upload goes. */
  export interface AttachmentView {
    /** Stable for the chip's life: the list is keyed by it. */
    readonly id: string;
    readonly kind: AttachmentKind;
    /** The file uploaded: the prepared copy once preparation finished. */
    readonly file: File;
    /** Its object URL, which the thumbnail shows. */
    readonly url: string;
    readonly status: "uploading" | "ready" | "error";
    /** 0 to 1 while it goes up. */
    readonly progress: number;
    /** Why the upload failed, in words; "" until it does. */
    readonly reason: string;
    /** A failed upload may succeed on Retry; one refused for its size never will. */
    readonly retryable: boolean;
  }
</script>

<script lang="ts">
  // The draft's attachments: a thumbnail each (the photo, or a still of the
  // video), or for another file its name and size; a progress bar while it
  // goes up, why it failed with Retry, and Remove. Hidden while there are none.
  import { Button } from "@mystravil/hardpoint";
  import { formatBytes } from "./composer";

  interface Props {
    attachments: readonly AttachmentView[];
    onretry: (id: string) => void;
    onremove: (id: string) => void;
  }

  let { attachments, onretry, onremove }: Props = $props();
</script>

{#if attachments.length > 0}
  <div class="attachments">
    {#each attachments as attachment (attachment.id)}
      <div
        class={["attachment", attachment.status, attachment.kind === "file" && "is-file"]}
        role="group"
        aria-label={attachment.file.name}
      >
        {#if attachment.kind === "image"}
          <img class="thumb" src={attachment.url} alt={attachment.file.name} />
        {:else if attachment.kind === "video"}
          <video
            class="thumb"
            src={attachment.url}
            muted
            playsinline
            preload="metadata"
            aria-label={attachment.file.name}
          ></video>
        {:else}
          <div class="file">
            <svg class="file-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"
              ><path d="M6 3h8l4 4v14H6zM14 3v4h4" /></svg
            >
            <span class="file-name" title={attachment.file.name}>{attachment.file.name}</span>
            <span class="file-size hp-num">{formatBytes(attachment.file.size)}</span>
          </div>
        {/if}
        {#if attachment.status === "error"}
          <div class="failure">
            <p class="reason">{attachment.reason}</p>
            {#if attachment.retryable}
              <Button variant="secondary" onclick={() => onretry(attachment.id)}>Retry</Button>
            {/if}
          </div>
        {:else}
          <div class="bar">
            <div class="fill" style:width="{Math.round(attachment.progress * 100)}%"></div>
          </div>
        {/if}
        <button
          type="button"
          class="remove"
          aria-label="Remove {attachment.file.name}"
          onclick={() => onremove(attachment.id)}><span class="badge" aria-hidden="true">×</span></button
        >
      </div>
    {/each}
  </div>
{/if}

<style>
  .attachments {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .attachment {
    position: relative;
    width: 64px;
  }
  .thumb {
    display: block;
    width: 64px;
    height: 64px;
    object-fit: cover;
    border: 1px solid var(--border);
  }
  /* Another file: its name and size beside a page glyph, clear of Remove. */
  .attachment.is-file {
    width: min(100%, 240px);
  }
  .file {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr);
    grid-template-rows: auto auto;
    align-items: center;
    column-gap: var(--space-2);
    box-sizing: border-box;
    min-height: 64px;
    padding: var(--space-2) 44px var(--space-2) var(--space-2);
    border: 1px solid var(--border);
  }
  .file-glyph {
    grid-row: 1 / 3;
    width: 24px;
    height: 24px;
    color: var(--muted);
  }
  .file-name {
    overflow: hidden;
    color: var(--text);
    font-size: var(--type-caption);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-size {
    color: var(--muted);
    font-size: var(--type-label);
  }
  /* Failed: the reason and Retry beside the thumbnail, clear of Remove. */
  .attachment.error {
    display: grid;
    grid-template-columns: 64px minmax(0, 1fr);
    gap: var(--space-2);
    width: min(100%, 300px);
  }
  .attachment.error.is-file {
    grid-template-columns: minmax(0, 1fr);
  }
  .attachment.error .thumb,
  .attachment.error .file {
    border-color: var(--danger);
  }
  .attachment.error .thumb {
    opacity: 0.6;
  }
  .failure {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-1);
    min-width: 0;
    padding-right: 44px;
  }
  .attachment.error.is-file .failure {
    padding-right: 0;
  }
  .reason {
    margin: 0;
    color: var(--danger);
    font-size: var(--type-caption);
  }
  .bar {
    height: 3px;
    margin-top: 2px;
    background: var(--border);
    overflow: hidden;
  }
  .fill {
    width: 0;
    height: 100%;
    background: var(--accent);
    transition: width 0.15s linear;
  }
  .attachment.ready .fill {
    background: var(--muted);
  }
  /* A 44px tap target over the thumbnail's corner; only the small badge shows. */
  .remove {
    position: absolute;
    top: 0;
    right: 0;
    display: flex;
    align-items: flex-start;
    justify-content: flex-end;
    width: 44px;
    height: 44px;
    margin: 0;
    padding: var(--space-1);
    border: 0;
    background: transparent;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 1px solid var(--border-control);
    background: var(--surface);
    color: var(--text);
    font-size: 16px;
    line-height: 1;
  }
  @media (hover: hover) and (pointer: fine) {
    .remove:hover .badge {
      background: var(--surface-hover);
    }
  }
</style>
