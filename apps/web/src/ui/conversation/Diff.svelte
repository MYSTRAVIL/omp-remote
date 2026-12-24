<script lang="ts">
  // An edit's diff; the contract is in tool-card.ts.
  import type { ToolDiffFile } from "@omp-remote/protocol";
  import type { DiffProps } from "./tool-card";

  let { files }: DiffProps = $props();

  const SIGN: Record<ToolDiffFile["lines"][number]["kind"], string> = {
    add: "+",
    del: "-",
    ctx: "",
    gap: "",
  };
</script>

<!-- Rows hold no whitespace between their parts: a file's text is its
     path, then its lines, as the reader sees them. -->
{#snippet row(kind: string, line: string, sign: string, text: string)}
  <div class="tool-diff-line {kind}"
    ><span class="tool-diff-num">{line}</span><span class="tool-diff-sign">{sign}</span><span
      class="tool-diff-text">{text}</span
    ></div
  >
{/snippet}

<div class="tool-diff">
  {#each files as file, index (index)}
    <div class="tool-diff-file"
      >{#if file.path}<div class="tool-diff-path" title={file.path}>{file.path}</div>{/if}{#if file.failed !== undefined}<div
          class="tool-diff-failed">Not applied{file.failed === "" ? "" : `: ${file.failed}`}</div
        >{/if}{#each file.lines as line, at (at)}{#if line.kind === "gap"}{@render row(
            "gap",
            "",
            "",
            "⋯",
          )}{:else}{@render row(
            line.kind,
            line.line === undefined ? "" : String(line.line),
            SIGN[line.kind],
            line.text,
          )}{/if}{/each}{#if file.clipped}{@render row("more", "", "", "…")}{/if}</div
    >
  {/each}
</div>

<style>
  /* Drawn in place of the preview: a row per line with its number and a
     +/- sign; added lines tinted green, removed red. */
  .tool-diff {
    overflow: auto;
    max-height: min(380px, 50dvh);
    margin: 0;
    padding: 8px 0;
    border-top: 1px solid var(--border);
    color: var(--text);
    font-family: var(--mono);
    font-size: calc(var(--chat-text-size, 16px) - 2px);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 2;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--canvas);
  }
  .tool-diff-file + .tool-diff-file {
    margin-top: 8px;
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  .tool-diff-path {
    overflow: hidden;
    padding: 0 14px 6px;
    color: var(--muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool-diff-failed {
    padding: 0 14px;
    color: var(--danger);
  }
  .tool-diff-line {
    display: flex;
    padding: 0 14px 0 0;
  }
  .tool-diff-num {
    flex: 0 0 auto;
    min-width: 4ch;
    padding: 0 1ch 0 14px;
    box-sizing: content-box;
    color: var(--muted);
    text-align: right;
    user-select: none;
  }
  .tool-diff-sign {
    flex: 0 0 2ch;
    color: var(--muted);
    user-select: none;
  }
  .tool-diff-text {
    flex: 1;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .tool-diff-line.add {
    background: color-mix(in srgb, var(--ok) 14%, transparent);
  }
  .tool-diff-line.add .tool-diff-sign {
    color: var(--ok);
  }
  .tool-diff-line.del {
    background: color-mix(in srgb, var(--danger) 14%, transparent);
  }
  .tool-diff-line.del .tool-diff-sign {
    color: var(--danger);
  }
  .tool-diff-line.gap,
  .tool-diff-line.more {
    color: var(--muted);
  }
</style>
