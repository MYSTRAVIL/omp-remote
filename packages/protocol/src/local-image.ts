/**
 * Image files a reply or a question form names, read on the host so the phone
 * can show them. Host only (`node:fs`): not part of the package's index.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageSources, unescapeAttribute } from "./embeds";
import { MAX_RESOURCE_BYTES, base64ByteLength } from "./frames";
import type { ImageBlock } from "./media";

export interface LocalImage extends ImageBlock {
  /** The file's name. */
  name: string;
}

/** How many of one reply's images are sent. */
const REPLY_IMAGES_MAX = 12;
/** All pictures of one form together: the form goes to the phone as one frame. */
const FORM_IMAGES_MAX_BYTES = 1024 * 1024;

/** The image type `bytes` start with; undefined for anything else. */
export function mimeFromBytes(bytes: Buffer): string | undefined {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x89504e47)
    return "image/png";
  if (bytes.length >= 3 && bytes.readUIntBE(0, 3) === 0xffd8ff)
    return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp";
  if (bytes.length >= 6 && bytes.toString("latin1", 0, 3) === "GIF")
    return "image/gif";
  if (
    bytes.length >= 12 &&
    /^ftypavi[fs]/.test(bytes.toString("latin1", 4, 12))
  )
    return "image/avif";
  if (bytes.length >= 2 && bytes.toString("latin1", 0, 2) === "BM")
    return "image/bmp";
  return undefined;
}

/**
 * The file `src` names, from `cwd`; undefined for a URL and for a network
 * path. Opening `\\server\share` makes Windows sign in to that server, so a
 * reply must not be able to name one (nor a `\\.\` device).
 */
export function localPath(cwd: string, src: string): string | undefined {
  let path = src;
  if (/^file:/i.test(src)) {
    try {
      path = fileURLToPath(src);
    } catch {
      return undefined;
    }
  } else if (/^[a-z][a-z\d+.-]+:/i.test(src)) return undefined;
  const full = resolve(cwd || ".", path);
  return /^[\\/]{2}/.test(path) || /^[\\/]{2}/.test(full) ? undefined : full;
}

/** The image type of a whole file, by its content; undefined for no image. */
function imageType(path: string, bytes: Buffer): string | undefined {
  return /\.svg$/i.test(path) && /<svg[\s>]/i.test(bytes.toString())
    ? "image/svg+xml"
    : mimeFromBytes(bytes);
}

/** The image type of the file at `path`, reading no more of it than that takes. */
export function localImageType(path: string): string | undefined {
  if (/\.svg$/i.test(path)) return imageType(path, readFileSync(path));
  const head = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    return mimeFromBytes(head.subarray(0, readSync(fd, head)));
  } finally {
    closeSync(fd);
  }
}

/** The image file `src` names, when it is one of at most `maxBytes`. */
export function readLocalImage(
  cwd: string,
  src: string,
  maxBytes = MAX_RESOURCE_BYTES,
): LocalImage | undefined {
  const path = localPath(cwd, src);
  if (path === undefined) return undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes)
      return undefined;
    const bytes = readFileSync(path);
    const mimeType = imageType(path, bytes);
    if (mimeType === undefined) return undefined;
    return { name: basename(path), mimeType, data: bytes.toString("base64") };
  } catch {
    // No such file, or not ours to read: the phone names it instead.
    return undefined;
  }
}

/**
 * The image files reply `text` embeds, each with its source as written.
 * Together they stay within one image's budget: they go out in one burst, and
 * the relay drops a phone that falls too far behind.
 */
export function replyImages(
  cwd: string,
  text: string,
): { src: string; image: LocalImage }[] {
  const out: { src: string; image: LocalImage }[] = [];
  let left = MAX_RESOURCE_BYTES;
  for (const src of imageSources(text)) {
    if (out.length === REPLY_IMAGES_MAX) break;
    const image = readNamedImage(cwd, src, left);
    if (!image) continue;
    left -= base64ByteLength(image.data);
    out.push({ src, image });
  }
  return out;
}

/** The image file `src` names, as written or with its `%20` a space. */
function readNamedImage(
  cwd: string,
  src: string,
  maxBytes: number,
): LocalImage | undefined {
  const image = readLocalImage(cwd, src, maxBytes);
  if (image || !src.includes("%")) return image;
  try {
    return readLocalImage(cwd, decodeURI(src), maxBytes);
  } catch {
    return undefined;
  }
}

/**
 * A question form's HTML with the image files it names inside it, as `data:`
 * URLs: the phone draws those and can reach no file. Files past the form's
 * budget keep their path, and the phone shows their alt text.
 */
export function withLocalImages(cwd: string, html: string): string {
  let left = FORM_IMAGES_MAX_BYTES;
  return html.replace(
    /(<img\b(?:[^<>"']|"[^"]*"|'[^']*')*?\ssrc\s*=\s*)("[^"]*"|'[^']*')/gi,
    (tag, before: string, quoted: string) => {
      const src = unescapeAttribute(quoted.slice(1, -1));
      const image = readNamedImage(cwd, src, left);
      if (!image) return tag;
      left -= base64ByteLength(image.data);
      return `${before}"data:${image.mimeType};base64,${image.data}"`;
    },
  );
}
