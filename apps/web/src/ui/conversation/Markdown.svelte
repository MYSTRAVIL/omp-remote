<script lang="ts" module>
  import type { MarkedToken, Token, Tokens } from "marked";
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
  import { CodeBlock, Disclosure, Notice } from "@mystravil/hardpoint";
  import { type Embed, parseEmbed, parseLocalEmbed, sameSource } from "@omp-remote/protocol";
  import { canCopy, copyText } from "../copy";
  import EmbedCard from "./EmbedCard.svelte";
  import Figure from "./Figure.svelte";
  import { figurePalette } from "./figure-palette";
  import { type FigureSvg, drawSvg } from "./figure-svg";
  import MathText from "./MathText.svelte";
  import Media from "./Media.svelte";
  import { type MarkdownProps, markdown } from "./markdown";
  import { isMath } from "./math";
  import { drawMermaid } from "./mermaid.svelte";

  let { text, media = [], files, onOverlay }: MarkdownProps = $props();

  const tokens = $derived(markdown.lexer(text));
  /** Without the Clipboard API (plain HTTP) a code block has no Copy button. */
  const copyable = canCopy();
  const palette = $derived(figurePalette());
  /** A fence whose closing marks have come: a reply may still be streaming it. */
  const CLOSED_FENCE = /^ {0,3}(`{3,}|~{3,})[^]*\n {0,3}\1[`~]*[ \t]*\n*$/;

  /** A code block as a drawing; undefined for code, and for what cannot be drawn (yet). */
  function drawing({ lang, text: source, raw }: Tokens.Code): FigureSvg | undefined {
    const language = /^\S*/.exec(lang ?? "")?.[0].toLowerCase();
    if (language === "svg") return drawSvg(source, palette);
    // Laying a diagram out takes time, so not on every step of a stream.
    if (language === "mermaid" && CLOSED_FENCE.test(raw)) return drawMermaid(source, palette);
    return undefined;
  }
</script>

{#snippet tokenList(list: readonly Token[])}
  {#each list as token}{@render one(token)}{/each}
{/snippet}

{#snippet code({ lang, text: source }: Tokens.Code)}
  {@const [language = "", ...file] = (lang ?? "").split(/\s+/)}
  <!-- omp names a diff's file after its language. -->
  <CodeBlock
    code={source}
    lang={language}
    title={/^(?:diff|patch)$/i.test(language) ? file.join(" ") : undefined}
    oncopy={copyable ? (text) => void copyText(text) : undefined}
  />
{/snippet}

<!-- Never load a remote resource (privacy): a file the host sent is drawn, one it can send is a card, a web address is a link. -->
{#snippet embedded(embed: Embed)}
  {@const sent = media.find((m) => m.src !== undefined && sameSource(m.src, embed.src))}
  {@const href = /^https?:/i.test(embed.src) ? safeHref(embed.src) : undefined}
  {@const local = files && embed.tag === "iframe" ? parseLocalEmbed(embed.src) : undefined}
  <!-- An older host knows no sets: one shows as its name. -->
  {#if files && local && (!local.set || files.notes)}
    <EmbedCard src={embed.src} label={embed.label} {local} {files} {onOverlay} />
  {:else if sent}
    <Media entries={[sent]} {onOverlay} />
  {:else if /^data:image\//i.test(embed.src)}
    <Figure picture={{ src: embed.src, label: embed.label || "Image" }} {onOverlay}>
      {#snippet fallback()}{embed.label || "Image"}{/snippet}
    </Figure>
  {:else if href}
    <a {href} target="_blank" rel="noopener noreferrer">{embed.label || embed.src}</a>
  {:else if embed.label}
    {embed.label} (<code>{embed.src}</code>)
  {:else}
    <code>{embed.src}</code>
  {/if}
{/snippet}

<!-- A link's own text: a picture in it (a badge) is its name, since a tap follows the link. -->
{#snippet linkText(list: readonly Token[])}
  {#each list as token}
    {#if token.type === "image"}{token.text || token.title || token.href}{:else}{@render one(token)}{/if}
  {/each}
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
  {:else if isMath(token)}
    <MathText {token} />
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
    {@const figure = drawing(token)}
    {#if figure}
      <Figure picture={figure} {onOverlay}>
        {#snippet fallback()}{@render code(token)}{/snippet}
      </Figure>
    {:else}
      {@render code(token)}
    {/if}
  {:else if token.type === "br"}
    <br />
  {:else if token.type === "hr"}
    <hr />
  {:else if token.type === "link"}
    {@const href = safeHref(token.href)}
    {#if href}
      <a {href} target="_blank" rel="noopener noreferrer">{@render linkText(token.tokens)}</a>
    {:else}
      <span>{@render linkText(token.tokens)}</span>
    {/if}
  {:else if token.type === "image"}
    {@render embedded({ tag: "img", src: token.href, label: token.text || token.title || "" })}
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
    <!-- No raw HTML passthrough: a picture or page on its own line, else the
         source as text. A block runs to the next blank line, so read it by line. -->
    {#each token.text.split("\n") as line, at (at)}
      {@const embed = parseEmbed(line)}
      {#if embed && token.block}<div class="embed">{@render embedded(embed)}</div>
      {:else if embed}{@render embedded(embed)}{:else}{at > 0 ? `\n${line}` : line}{/if}
    {/each}
  {:else if token.type === "list_item"}
    {@render tokenList(token.tokens)}
  {/if}
{/snippet}

{@render tokenList(tokens)}

<style>
  /* A block's gap in Hardpoint's prose box, which spaces only its own block elements. */
  .omp-block:not(:first-child),
  .embed:not(:first-child) {
    margin-block-start: 1em;
  }
</style>
