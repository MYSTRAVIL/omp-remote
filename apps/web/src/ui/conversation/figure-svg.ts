/**
 * An svg a model wrote, as a self-contained image (`Figure.svelte` draws it).
 * It goes into an `<img>` as a `data:` URL, where a browser runs no script
 * and loads nothing from outside, so the source needs no sanitizing. An
 * image cannot read the page's styles: omp's figure colours (`var(--fg)`,
 * `var(--c1)`, `currentColor` …) are filled in from the palette first. The
 * rules follow omp 19.8.6's own (`ui/transcript/figures/svg.ts`).
 */
import { toBase64 } from "../../core/base64";

/** A picture held in its own URL, as `Figure.svelte` shows it. */
export interface Picture {
  /** A `data:` URL. */
  readonly src: string;
  /** Its natural size in CSS px, where it is known before it loads. */
  readonly width?: number;
  readonly height?: number;
  /** What names it: its button, its viewer and its download. */
  readonly label: string;
}

/** An svg ready for an `<img>`; its label is its own name (`aria-label`, else
 *  `<title>`), else "Diagram". */
export interface FigureSvg extends Picture {
  readonly width: number;
  readonly height: number;
}

/** The colours omp's figure tokens stand for, by token name without `--`. */
export type FigurePalette = Readonly<Record<string, string>>;

/** Markup that holds `>` and `<` freely: its opener and its end. */
const OPAQUE = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<?", "?>"],
] as const;

/** Where the markup opening at `lt` ends (past its `>`); -1 while incomplete. */
function markupEnd(source: string, lt: number): number {
  for (const [open, close] of OPAQUE) {
    if (!source.startsWith(open, lt)) continue;
    const at = source.indexOf(close, lt + open.length);
    return at < 0 ? -1 : at + close.length;
  }
  let quote = "";
  for (let at = lt + 1; at < source.length; at++) {
    const char = source.charAt(at);
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return at + 1;
  }
  return -1;
}

/**
 * What of a (maybe still streaming) svg source can be drawn: all of it
 * through its last complete tag, with the elements still open closed.
 * Undefined until the `<svg …>` tag is whole.
 */
export function closePartialSvg(source: string): string | undefined {
  const start = source.search(/<svg[\s>/]/i);
  if (start < 0) return undefined;
  const open: string[] = [];
  let rooted = false;
  let end = start;
  while (end < source.length) {
    const lt = source.indexOf("<", end);
    const close = lt < 0 ? -1 : markupEnd(source, lt);
    if (close < 0) {
      // Text after the last tag may stop inside an entity: leave it out.
      if (lt >= 0) end = lt;
      break;
    }
    const tag = /^<(\/)?([A-Za-z][\w:.-]*)/.exec(source.slice(lt, close));
    const name = tag?.[2];
    if (name !== undefined) {
      if (tag?.[1]) {
        const at = open.lastIndexOf(name);
        if (at >= 0) open.length = at;
      } else if (!/\/\s*>$/.test(source.slice(lt, close))) open.push(name);
      rooted = true;
    }
    end = close;
    // What follows the closed root is not part of the drawing.
    if (rooted && open.length === 0) break;
  }
  if (!rooted) return undefined;
  const closers = open.reverse().map((name) => `</${name}>`);
  return source.slice(start, end) + closers.join("");
}

const ROOT_TAG = /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
/** `var(--name)` or `var(--name, fallback)`; a fallback may be `rgb(…)`. */
const VARIABLE = /var\(\s*--([\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;

/** Attribute `name` of an opening tag. */
function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const found = match.exec(tag);
  return found?.[1] ?? found?.[2];
}

/** A length in px; undefined for none, a percentage or another unit. */
function pixels(value: string | undefined): number | undefined {
  const match = /^\s*(\d*\.?\d+)(?:px)?\s*$/.exec(value ?? "");
  const length = Number(match?.[1]);
  return length > 0 ? length : undefined;
}

/** The root's size: its own px size, else its `viewBox`; undefined for neither. */
function naturalSize(
  root: string,
): { width: number; height: number } | undefined {
  const box = attribute(root, "viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const boxWidth = box?.[2] ?? 0;
  const boxHeight = box?.[3] ?? 0;
  const ratio =
    boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : undefined;
  const width = pixels(attribute(root, "width"));
  const height = pixels(attribute(root, "height"));
  if (width && height) return { width, height };
  if (ratio === undefined) return undefined;
  if (width) return { width, height: width / ratio };
  if (height) return { width: height * ratio, height };
  return { width: boxWidth, height: boxHeight };
}

/** The svg's own name, as omp reads one. */
function ownLabel(root: string, svg: string): string {
  const title = /<title\b[^>]*>([^<]*)<\/title>/i.exec(svg)?.[1];
  const label = attribute(root, "aria-label") || title || "";
  return label.replace(/\s+/g, " ").trim() || "Diagram";
}

/**
 * `source` as an image in the palette's colours; undefined while it has no
 * whole `<svg …>` tag, and for one that states no size. A custom property the
 * svg declares itself is left to it.
 */
export function drawSvg(
  source: string,
  palette: FigurePalette,
): FigureSvg | undefined {
  const closed = closePartialSvg(source);
  const root = closed === undefined ? undefined : ROOT_TAG.exec(closed)?.[0];
  if (closed === undefined || root === undefined) return undefined;
  const size = naturalSize(root);
  if (size === undefined) return undefined;
  const { width, height } = size;

  // The root states its size in px, so an <img> never falls back to 300×150,
  // and a viewBox, so it scales instead of being cut.
  const ink = palette.fg ?? "currentColor";
  let tag = root.replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
  let added = ` width="${width}" height="${height}"`;
  if (attribute(tag, "viewBox") === undefined)
    added += ` viewBox="0 0 ${width} ${height}"`;
  if (attribute(tag, "color") === undefined) added += ` color="${ink}"`;
  if (attribute(tag, "font-family") === undefined)
    added += ' font-family="sans-serif"';
  if (attribute(tag, "xmlns") === undefined)
    added += ' xmlns="http://www.w3.org/2000/svg"';
  if (closed.includes("xlink:") && attribute(tag, "xmlns:xlink") === undefined)
    added += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
  tag = tag.replace(/^<svg/i, (name) => name + added);

  const declared = new Set(
    [...closed.matchAll(/--([\w-]+)\s*:/g)].map((match) => match[1]),
  );
  const svg = closed
    .replace(root, () => tag)
    .replace(VARIABLE, (match, name: string, fallback: string | undefined) =>
      declared.has(name) ? match : (palette[name] ?? (fallback?.trim() || ink)),
    );
  return {
    src: `data:image/svg+xml;base64,${toBase64(new TextEncoder().encode(svg))}`,
    width,
    height,
    label: ownLabel(root, closed),
  };
}
