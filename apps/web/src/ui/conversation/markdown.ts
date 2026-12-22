/**
 * `Markdown.svelte`: markdown source as real DOM, through marked's GFM
 * tokens. No HTML string is ever parsed: raw HTML renders as text, and a link
 * keeps its `href` only for http(s), mailto, a path or a fragment, never a
 * `#pair=` link. An `<img>`, an `<iframe>` or a Markdown image never loads
 * anything: an image file the host sent along (`media`) is drawn in its
 * place, a web address becomes a link, and anything else its name. It renders
 * the blocks alone, with no element of its own around them: put it inside an
 * `.hp-prose` container, which styles them. A code block sits in
 * `div.hp-prose-code` with a Copy button (`.hp-prose-copy`, only where the
 * Clipboard API exists), a table in `div.hp-prose-scroll`; both scrolling
 * boxes take focus, so a keyboard can scroll them.
 *
 * omp's reply blocks (`omp-blocks.ts`: `:::note Title` … `:::` and the other
 * names omp 19.6+ has the agent write, and `> [!NOTE]` alerts) render as
 * Hardpoint parts: a callout is a `Notice` (tip ok, warning warn, caution
 * danger), a `details` fold a closed `Disclosure`, and each tab, column or
 * card a section under an `h4` of its title, so a group stacks on a phone.
 * Steps, stats and trees show their lists as written.
 *
 * An `svg` code block is drawn (`Figure.svelte`), a reply still streaming as
 * far as it has come, and a `mermaid` one once it is whole (`mermaid.svelte.ts`);
 * one that cannot be drawn shows its source. LaTeX math is typeset
 * (`math.ts`, `MathText.svelte`).
 */
import { Marked } from "marked";
import type { MediaEntry } from "../../core/transcript";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
import { mathExtensions } from "./math";
import { ompAlertExtension, ompBlockExtension } from "./omp-blocks";

/** The lexer every rendered text goes through: GFM (tables, task lists,
 *  strikethrough, autolinks), omp's reply blocks and LaTeX math. */
export const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [ompBlockExtension, ompAlertExtension, ...mathExtensions],
});

export interface MarkdownProps {
  /**
   * The markdown source. A new text (a streamed reply) updates the nodes in
   * place, block by block: what did not change keeps its nodes.
   */
  text: string;
  /** The message's media; the ones with a `src` are drawn where the text names them. */
  media?: readonly MediaEntry[];
  /** Gives a drawing's open viewer its history entry (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
}
