<script lang="ts" module>
  import type { MarkedToken, Token } from "marked";
  import { type OmpBlockName, isOmpBlock } from "./omp-blocks";

  /** A callout's tone: Hardpoint's Notice has ok, warn and danger; the rest read as information. */
  const CALLOUT_TONE: Partial<Record<OmpBlockName, "ok" | "warn" | "danger">> = {
    tip: "ok",
    warning: "warn",
    caution: "danger",
  };

  const SAFE_SCHEME = /^(?:https?:|mailto:)/i;
  /**
   * A `#pair=<code>` fragment opens this app's pairing prompt (see
   * `core/pair.ts`). Transcript text can quote anything, so such a link never
   * becomes one tap away from enrolling a stranger's machine.
   */
  const PAIR_FRAGMENT = /#pair=/i;

  /**
   * A vetted href (safe scheme or same-document path, never a pairing link), or
   * undefined to drop the link.
   */
  function safeHref(href: string): string | undefined {
    const target = href.trim();
    if (PAIR_FRAGMENT.test(target)) return undefined;
    if (SAFE_SCHEME.test(target) || target.startsWith("/") || target.startsWith("#")) return target;
    return undefined;
  }

  /** Every token type marked's own lexer emits; `Tokens.Generic` is only for extensions (omp's blocks). */
  const MARKED_TYPES: ReadonlySet<string> = new Set<MarkedToken["type"]>([
    "blockquote",
    "br",
    "checkbox",
    "code",
    "codespan",
    "def",
    "del",
    "em",
    "escape",
    "heading",
    "hr",
    "html",
    "image",
    "link",
    "list",
    "list_item",
    "paragraph",
    "space",
    "strong",
    "table",
    "text",
  ]);

  /** A token of marked's own, so the template sees each type's real fields. */
  function isMarked(token: Token): token is MarkedToken {
    return MARKED_TYPES.has(token.type);
  }
</script>

<script lang="ts">
  // Markdown as DOM; the contract is in markdown.ts. Every token
  // becomes nodes here: no HTML string, no {@html}.
  import { Button, Disclosure, Notice } from "@mystravil/hardpoint";
  import { canCopy, copyText } from "../copy";
  import { type MarkdownProps, markdown } from "./markdown";

  let { text }: MarkdownProps = $props();

  const tokens = $derived(markdown.lexer(text));
  /** Without the Clipboard API (plain HTTP) a code block is a bare `pre`. */
  const copyable = canCopy();
</script>

{#snippet tokenList(list: readonly Token[])}
  {#each list as token}{@render one(token)}{/each}
{/snippet}

{#snippet one(token: Token)}
  {#if isOmpBlock(token)}
    <!-- omp's reply blocks: a callout is a Notice, a fold a Disclosure; a tab,
         column or card is a titled section, so a group stacks on a phone. -->
    <div class="omp-block">
      {#if token.kind === "callout"}
        <Notice role="note" tone={CALLOUT_TONE[token.name]} title={token.heading}>{@render tokenList(token.tokens)}</Notice>
      {:else if token.kind === "fold"}
        <Disclosure title={token.heading}>{@render tokenList(token.tokens)}</Disclosure>
      {:else}
        {#if token.kind === "member" && token.heading}<h4>{token.heading}</h4>{/if}
        {@render tokenList(token.tokens)}
      {/if}
    </div>
  {:else if !isMarked(token)}
    {#if token.tokens}{@render tokenList(token.tokens)}{:else}{token.raw}{/if}
  {:else if token.type === "text"}
    {#if token.tokens && token.tokens.length > 0}{@render tokenList(token.tokens)}{:else}{token.text}{/if}
  {:else if token.type === "escape"}
    {token.text}
  {:else if token.type === "paragraph"}
    <p>{@render tokenList(token.tokens)}</p>
  {:else if token.type === "heading"}
    <svelte:element this={`h${Math.min(Math.max(token.depth, 1), 6)}`}>{@render tokenList(token.tokens)}</svelte:element>
  {:else if token.type === "strong"}
    <strong>{@render tokenList(token.tokens)}</strong>
  {:else if token.type === "em"}
    <em>{@render tokenList(token.tokens)}</em>
  {:else if token.type === "del"}
    <del>{@render tokenList(token.tokens)}</del>
  {:else if token.type === "codespan"}
    <code>{token.text}</code>
  {:else if token.type === "code"}
    <!-- A code block scrolls sideways, so it takes focus: a keyboard can scroll it. -->
    {#if copyable}
      {@const source = token.text}
      <div class="hp-prose-code">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <pre tabindex="0"><code>{source}</code></pre>
        <Button icon variant="tertiary" class="hp-prose-copy" aria-label="Copy code" onclick={() => void copyText(source)}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"><path d="M9 9h11v11H9zM5 15H4V4h11v1" /></svg
          >
        </Button>
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0"><code>{token.text}</code></pre>
    {/if}
  {:else if token.type === "br"}
    <br />
  {:else if token.type === "hr"}
    <hr />
  {:else if token.type === "link"}
    {@const href = safeHref(token.href)}
    {#if href}
      <a {href} target="_blank" rel="noopener noreferrer">{@render tokenList(token.tokens)}</a>
    {:else}
      <span>{@render tokenList(token.tokens)}</span>
    {/if}
  {:else if token.type === "image"}
    <!-- Never load a remote resource (privacy): the alt text only. -->
    {token.text || token.title || ""}
  {:else if token.type === "blockquote"}
    <blockquote>{@render tokenList(token.tokens)}</blockquote>
  {:else if token.type === "list"}
    {#if token.ordered}
      <ol start={typeof token.start === "number" && token.start !== 1 ? token.start : undefined}>
        {#each token.items as item}<li>{@render tokenList(item.tokens)}</li>{/each}
      </ol>
    {:else}
      <ul>
        {#each token.items as item}<li>{@render tokenList(item.tokens)}</li>{/each}
      </ul>
    {/if}
  {:else if token.type === "checkbox"}
    <input type="checkbox" checked={token.checked} disabled />
  {:else if token.type === "table"}
    <!-- A table wider than the column scrolls sideways in its box, which takes focus. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="hp-prose-scroll" tabindex="0">
      <table>
        <thead>
          <tr>
            {#each token.header as cell}<th style:text-align={cell.align}>{@render tokenList(cell.tokens)}</th>{/each}
          </tr>
        </thead>
        <tbody>
          {#each token.rows as row}
            <tr>
              {#each row as cell}<td style:text-align={cell.align}>{@render tokenList(cell.tokens)}</td>{/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if token.type === "html"}
    <!-- No raw HTML passthrough: the source as text. -->
    {token.text}
  {:else if token.type === "list_item"}
    {@render tokenList(token.tokens)}
  {/if}
{/snippet}

{@render tokenList(tokens)}

<style>
  /* A block's gap in Hardpoint's prose box, which spaces only its own block elements. */
  .omp-block:not(:first-child) {
    margin-block-start: 1em;
  }
</style>
