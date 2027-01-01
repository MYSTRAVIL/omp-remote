/**
 * Pictures, pages, videos and sound a reply embeds. omp has the agent write an
 * `<img>` or an `<iframe>` alone on its line; Markdown's `![alt](src)` counts as
 * well. The host sends the image files a reply names (`local-image.ts`) and,
 * when the reader taps one, the file an `<iframe>` names (`embedFetch`). The
 * phone draws each where its tag stands, so both read the tags the same way.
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

/** The lines of `text` outside code, inline code left out. */
function* proseLines(text: string): Generator<string> {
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
    yield line.replace(/`[^`]*`/g, "");
  }
}

/** The sources of the images `text` embeds outside code, each once. */
export function imageSources(text: string): string[] {
  const found = new Set<string>();
  for (const prose of proseLines(text)) {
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

/** What an `<iframe>` with a local file shows. */
export type LocalEmbedKind = "video" | "audio" | "image" | "page";

const EMBED_KINDS: Record<LocalEmbedKind, readonly string[]> = {
  video: ["mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv", "m2ts"],
  audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "aiff"],
  image: [
    "png",
    "apng",
    "jpg",
    "jpeg",
    "jfif",
    "gif",
    "webp",
    "avif",
    "bmp",
    "svg",
  ],
  page: ["html", "htm"],
};

/** What the file at `path` is by its name; undefined for what no embed shows. */
export function localEmbedKind(path: string): LocalEmbedKind | undefined {
  const extension = /\.([a-z\d]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  for (const kind of ["video", "audio", "image", "page"] as const)
    if (EMBED_KINDS[kind].includes(extension)) return kind;
  return undefined;
}

/** Whether a path stands for every picture like it, such as `looks/*.webp`. */
export function isPattern(path: string): boolean {
  return /\*[^\\/]*$/.test(path);
}

/** Whether `path` names a picture, or pictures. */
function namesPictures(path: string): boolean {
  const kind = localEmbedKind(path);
  return kind === "image" || (kind === undefined && isPattern(path));
}

/**
 * Local files an `<iframe>` embeds, as omp-manager has the agent write it:
 * `clip.mp4`, `clip.mp4#t=83,95` for a moment or a part of it,
 * `a.png?vs=b.png` for two pictures or two videos to compare, `looks/*.webp`
 * or `a.png?set=b.png|c.png` for a set of pictures, `page.html`.
 */
export interface LocalEmbed {
  kind: LocalEmbedKind;
  /** The file, both of a comparison, or those of a set, as written. */
  files: readonly [string, ...string[]];
  /** A set of pictures: the host says which files it has (`embedSetFetch`). */
  set?: true;
  /** Where it starts and ends, in seconds. */
  from?: number;
  to?: number;
}

/** `83`, `1:23` or `1:02:03` in seconds; undefined for anything else. */
function clockSeconds(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+(?::\d+){0,2}(?:\.\d+)?$/.test(text))
    return undefined;
  return text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** The local file or files `src` names; undefined for an address on the web
 *  and for a file no embed shows. */
export function parseLocalEmbed(src: string): LocalEmbed | undefined {
  // One letter before a colon is a Windows drive.
  if (/^[a-z][a-z\d+.-]+:/i.test(src) && !/^file:/i.test(src)) return undefined;
  const [, path = "", query = "", hash = ""] =
    /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(src) ?? [];
  const others = /^\?set=(.+)$/s
    .exec(query)?.[1]
    ?.split("|")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (others !== undefined || isPattern(path)) {
    const files: [string, ...string[]] = [path, ...(others ?? [])];
    return files.every(namesPictures)
      ? { kind: "image", files, set: true }
      : undefined;
  }
  const kind = localEmbedKind(path);
  if (!kind) return undefined;
  const versus = /^\?vs=(.+)$/s.exec(query)?.[1];
  if (versus !== undefined)
    return kind === localEmbedKind(versus) &&
      (kind === "image" || kind === "video")
      ? { kind, files: [path, versus] }
      : undefined;
  const [start, end] = (/[#&]t=([^&]*)/.exec(hash)?.[1] ?? "").split(",");
  const from = clockSeconds(start);
  const to = clockSeconds(end);
  return {
    kind,
    files: [path],
    ...(from === undefined ? {} : { from }),
    ...(to === undefined || to <= (from ?? 0) ? {} : { to }),
  };
}

/** Whether `text` embeds `src` in an `<iframe>` outside code: the host sends
 *  a file only for a reply that shows it. */
export function embedsFrame(text: string, src: string): boolean {
  for (const prose of proseLines(text)) {
    const embed = parseEmbed(prose);
    if (embed?.tag === "iframe" && embed.src === src) return true;
  }
  return false;
}
