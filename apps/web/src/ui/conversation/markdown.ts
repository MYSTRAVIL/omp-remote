/**
 * `Markdown.svelte`: markdown source as real DOM, through marked's GFM
 * tokens. No HTML string is ever parsed: raw HTML renders as text, an image
 * as its alt text (it never loads), and a link keeps its `href` only for
 * http(s), mailto, a path or a fragment, never a `#pair=` link. It renders
 * the blocks alone, with no element of its own around them: put it inside an
 * `.hp-prose` container, which styles them. A code block sits in
 * `div.hp-prose-code` with a Copy button (`.hp-prose-copy`, only where the
 * Clipboard API exists), a table in `div.hp-prose-scroll`; both scrolling
 * boxes take focus, so a keyboard can scroll them.
 */
export interface MarkdownProps {
  /**
   * The markdown source. A new text (a streamed reply) updates the nodes in
   * place, block by block: what did not change keeps its nodes.
   */
  text: string;
}
