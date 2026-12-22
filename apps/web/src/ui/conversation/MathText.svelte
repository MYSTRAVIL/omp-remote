<script lang="ts">
  // One formula of a reply, typeset by KaTeX; named by its TeX for a screen
  // reader. Its source shows while KaTeX loads and for TeX it does not know.
  import { type MathToken, typeset } from "./math";

  let { token }: { token: MathToken } = $props();

  // A streamed reply hands over new tokens with the same TeX: set once.
  const tex = $derived(token.text);
  const display = $derived(token.display);
  const drawn = $derived(typeset(tex, display));
</script>

{#if drawn}
  <!-- A formula wider than the column scrolls sideways in its box, which takes focus. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <span
    class={display ? "math-display" : "math-inline"}
    role="math"
    aria-label={tex}
    tabindex={display ? 0 : undefined}
    {@attach (host) => host.replaceChildren(drawn)}
  ></span>
{:else}<span class={display ? "math-source" : undefined}>{token.raw.trim()}</span>{/if}

<style>
  .math-display,
  .math-source {
    display: block;
  }
  .math-display:not(:first-child),
  .math-source:not(:first-child) {
    margin-block-start: 1em;
  }
  .math-source {
    white-space: pre-wrap;
  }
  .math-display {
    overflow: auto hidden;
    overscroll-behavior-x: contain;
  }
  /* The box above has the block's gap; the padding keeps tall signs inside it. */
  .math-display :global(.katex-display) {
    margin: 0;
    padding-block: 0.25em;
  }
  /* The prose box breaks long words; a formula never breaks inside a number. */
  .math-inline,
  .math-display {
    overflow-wrap: normal;
  }
</style>
