/**
 * LaTeX math in a reply: which text is math, as marked extensions, and its
 * typesetting with KaTeX (`MathText.svelte` draws it). The grammar is omp's
 * own (`math-delimiters`, and the bare environments of `pi-tui`'s
 * `text/markdown/lexer.ts`, 19.8.6), so "$5 and $10" stays money. KaTeX and
 * its fonts load with the first formula.
 */
import { mathBlockAt, mathSpanAt } from "@oh-my-pi/pi-utils/math-delimiters";
import type { Token, TokenizerExtension } from "marked";
import { lazy } from "./lazy.svelte";

/** A formula: `text` is its TeX, `raw` its source with the delimiters. */
export interface MathToken {
  type: "math";
  raw: string;
  text: string;
  /** On a line of its own. */
  display: boolean;
}

export function isMath(token: Token): token is Token & MathToken {
  return token.type === "math";
}

/** Environments that are math without `$$` around them. */
const ENVIRONMENTS: Readonly<Record<string, true>> = {
  equation: true,
  align: true,
  aligned: true,
  alignat: true,
  gather: true,
  gathered: true,
  multline: true,
  split: true,
  flalign: true,
  cases: true,
  matrix: true,
  pmatrix: true,
  bmatrix: true,
  Bmatrix: true,
  vmatrix: true,
  Vmatrix: true,
  smallmatrix: true,
  array: true,
  eqnarray: true,
  displaymath: true,
  math: true,
};

/** `\begin{env}` at a block's start, or after one `lhs =` line. */
const ENVIRONMENT =
  /^(?:[^\n]*[=([{][ \t]*\n)?[ \t]{0,3}\\begin\{(([A-Za-z]+)\*?)\}/;

/** `$$` or `\[` … on lines of their own. */
const mathBlock: TokenizerExtension = {
  name: "mathBlock",
  level: "block",
  tokenizer(src): MathToken | undefined {
    const block = mathBlockAt(src);
    return (
      block && { type: "math", raw: block.raw, text: block.body, display: true }
    );
  },
};

/** A bare `\begin{align}` … `\end{align}` with no blank line inside. */
const mathEnvironment: TokenizerExtension = {
  name: "mathEnvironment",
  level: "block",
  tokenizer(src): MathToken | undefined {
    const match = ENVIRONMENT.exec(src);
    if (!match || !ENVIRONMENTS[match[2] ?? ""]) return undefined;
    const close = `\\end{${match[1]}}`;
    const at = src.indexOf(close, match[0].length);
    if (at < 0 || /\n[ \t]*\n/.test(src.slice(0, at))) return undefined;
    const text = src.slice(0, at + close.length);
    const rest = /^[ \t]*\n?/.exec(src.slice(text.length))?.[0] ?? "";
    return { type: "math", raw: text + rest, text, display: true };
  },
};

/** `$…$`, `\(…\)`, and `$$…$$` or `\[…\]` inside a line. */
const mathSpan: TokenizerExtension = {
  name: "mathSpan",
  level: "inline",
  // omp's `mathStartIndex` as a native search: marked asks at every text token.
  start(src) {
    const at = src.search(/\$|\\[([]/);
    return at < 0 ? undefined : at;
  },
  tokenizer(src): MathToken | undefined {
    const span = mathSpanAt(src, 0);
    return (
      span && {
        type: "math",
        raw: src.slice(0, span.end),
        text: span.body,
        display: span.display,
      }
    );
  },
};

export const mathExtensions = [mathBlock, mathEnvironment, mathSpan];

const library = lazy(async () => {
  // The styles come as text: Vite skips a stylesheet that failed once when the
  // import runs again, and formulas would stay unstyled until a reload.
  const [{ default: katex }, { default: styles }] = await Promise.all([
    import("katex"),
    import("katex/dist/katex.min.css?inline"),
  ]);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  return katex;
});

/**
 * `tex` typeset, in an element of its own; undefined while KaTeX loads (the
 * reader runs again once it is here), and for TeX it does not know.
 */
export function typeset(
  tex: string,
  display: boolean,
): HTMLElement | undefined {
  const katex = library();
  if (katex === undefined) return undefined;
  const box = document.createElement("span");
  try {
    // `trust` stays off: no link, no image, no HTML attribute from TeX.
    katex.render(tex, box, {
      displayMode: display,
      output: "html",
      strict: false,
    });
    // KaTeX keeps the page's ink on a `\colorbox`: light on yellow in the dark
    // theme. Black or white instead, whichever the box's lightness needs.
    for (const fill of box.querySelectorAll<HTMLElement>(
      ".colorbox, .fcolorbox",
    )) {
      const color = fill.style.backgroundColor;
      const framed = fill.closest<HTMLElement>(".mord");
      if (color && framed)
        framed.style.color = `oklch(from ${color} clamp(0, (0.65 - l) * 1000, 1) 0 0)`;
    }
    return box;
  } catch {
    return undefined;
  }
}
