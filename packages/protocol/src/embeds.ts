/**
 * Pictures and pages a reply embeds. omp has the agent write an `<img>` or an
 * `<iframe>` alone on its line; Markdown's `![alt](src)` counts as well. The
 * host sends the image files a reply names (`local-image.ts`), and the phone
 * draws each where its tag stands, so both read the tags the same way.
 */

export interface Embed {
  tag: "img" | "iframe";
  /** As written: a URL or a path on the host. */
  src: string;
  /** Its `alt` or `title`; "" for none. */
  label: string;
}

const TAG =
  /^<(img|iframe)\b((?:[^>"']|"[^"]*"|'[^']*')*)>(?:\s*<\/iframe>)?$/i;
const ATTRIBUTE = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** An attribute's value as written, its entities decoded. */
export function unescapeAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

/** The embed `html` is, when it is one whole `<img>` or `<iframe>` with a source. */
export function parseEmbed(html: string): Embed | undefined {
  const match = TAG.exec(html.trim());
  if (!match) return undefined;
  const attributes = new Map<string, string>();
  for (const [, name = "", double, single, bare] of (match[2] ?? "").matchAll(
    ATTRIBUTE,
  ))
    attributes.set(
      name.toLowerCase(),
      unescapeAttribute(double ?? single ?? bare ?? ""),
    );
  const src = attributes.get("src")?.trim();
  if (!src) return undefined;
  return {
    tag: match[1]?.toLowerCase() === "iframe" ? "iframe" : "img",
    src,
    label: (attributes.get("alt") || attributes.get("title") || "").trim(),
  };
}

/** A line that opens a fence: a run of backticks with another on its line is inline code. */
const FENCE = /^ {0,3}(`{3,}(?![^\n]*`)|~{3,})/;
/** `![alt](src)`, `![alt](<src with spaces>)`, with or without a title. Every
 *  part ends at a delimiter of its own: a loose title would backtrack for
 *  seconds on a crafted line, on the host's only thread. */
const MARKDOWN_IMAGE =
  /!\[[^\]\n]*\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()<>]|\([^\s()<>]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;
const IMG_TAG = /<img\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

/** The sources of the images `text` embeds outside code, each once. */
export function imageSources(text: string): string[] {
  const found = new Set<string>();
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marks = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (marks?.startsWith(fence) && line.trim() === marks) fence = undefined;
      continue;
    }
    if (marks !== undefined) {
      fence = marks;
      continue;
    }
    const prose = line.replace(/`[^`]*`/g, "");
    for (const [tag] of prose.matchAll(IMG_TAG)) {
      const embed = parseEmbed(tag);
      if (embed) found.add(embed.src);
    }
    for (const [, spaced, plain] of prose.matchAll(MARKDOWN_IMAGE))
      found.add(spaced ?? plain ?? "");
  }
  return [...found];
}

/** Whether `src`, as {@link imageSources} read it from the text, is the image a
 *  Markdown parser gives as `href`: a parser drops the backslash before
 *  punctuation, so `C:\me\.omp\a.png` comes out as `C:\me.omp\a.png`. */
export function sameSource(src: string, href: string): boolean {
  return src === href || src.replace(/\\([!-/:-@[-`{-~])/g, "$1") === href;
}
