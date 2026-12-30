/**
 * The local files a reply embeds with `<iframe>`, made ready for a phone: a
 * video as a small H.264 copy, sound as it is or as AAC, a picture as it is,
 * and an HTML file with its own scripts, styles and pictures inside it. ffmpeg
 * makes the copies; they stay in the temp folder for a day.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
  EMBED_WINDOW_CHUNKS,
  type EmbedErrorFrame,
  type LocalEmbed,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_CHUNK_BYTES,
  localEmbedKind,
  parseLocalEmbed,
} from "@omp-remote/protocol";
import { localPath, readLocalImage } from "@omp-remote/protocol/local-image";

/** The largest copy sent: it crosses a phone's connection, and the phone keeps it in memory. */
const MAX_EMBED_BYTES = 24 * 1024 * 1024;
/** How much of a video opened at a moment is sent, without an end. */
const MOMENT_SECONDS = 90;
const AUDIO_KBPS = 64;
const VIDEO_KBPS = { most: 1500, least: 200 };
/** An HTML file with everything in it. */
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

/** Sound every phone plays as it is. */
const PLAIN_AUDIO: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
};

export type EmbedErrorCode = EmbedErrorFrame["code"];

class EmbedError extends Error {
  constructor(readonly code: EmbedErrorCode) {
    super(code);
  }
}

/** A file ready to send. */
interface ReadyEmbed {
  mimeType: string;
  size: number;
  note?: string;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** What one `embedFetch` is answered with. */
export type EmbedAnswer =
  | {
      ok: true;
      mimeType: string;
      size: number;
      note?: string;
      chunks: { offset: number; data: string }[];
    }
  | { ok: false; code: EmbedErrorCode };

export interface EmbedRequest {
  cwd: string;
  src: string;
  part: 0 | 1;
  offset: number;
}

/** What ffprobe says of a file. */
export interface MediaProbe {
  seconds: number;
  video?: string;
  audio?: string;
}

/** A cut of a file and how small it gets. */
export interface CopyPlan {
  from: number;
  seconds: number;
  /** Kilobits per second of the picture, and its height at most. */
  kbps: number;
  height: number;
  /** The end is missing: the file is too long to send whole. */
  cut: boolean;
}

/**
 * How a file of `seconds` becomes a copy a phone gets quickly: the part asked
 * for, or {@link MOMENT_SECONDS} from the moment asked for, or all of it, at
 * the bitrate that fits. A file too long even at the least bitrate is cut.
 */
export function planCopy(
  seconds: number,
  { from = 0, to }: Pick<LocalEmbed, "from" | "to">,
  budget = MAX_EMBED_BYTES,
): CopyPlan {
  const start = from < seconds ? from : 0;
  const end = to ?? (start > 0 ? start + MOMENT_SECONDS : seconds);
  const wanted = Math.max(1, Math.min(end, seconds) - start);
  const kilobits = (budget * 8) / 1000;
  const longest = Math.floor(kilobits / (VIDEO_KBPS.least + AUDIO_KBPS));
  const length = Math.min(wanted, longest);
  const kbps = Math.min(
    VIDEO_KBPS.most,
    Math.floor(kilobits / length) - AUDIO_KBPS,
  );
  return {
    from: start,
    seconds: length,
    kbps,
    height: kbps >= 1000 ? 720 : kbps >= 450 ? 480 : 360,
    cut: length < wanted,
  };
}

function clock(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function planNote({ from, seconds, cut }: CopyPlan): string | undefined {
  if (from > 0) return `${clock(from)} to ${clock(from + seconds)}`;
  return cut ? `The first ${clock(seconds)}` : undefined;
}

/** Runs a program at low priority with a hidden console; its output. */
async function run(command: string[]): Promise<string> {
  const program = Bun.which(command[0] ?? "");
  if (!program) throw new EmbedError("noFfmpeg");
  const proc = Bun.spawn([program, ...command.slice(1)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
    timeout: RUN_TIMEOUT_MS,
  });
  try {
    setPriority(proc.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It ended already.
  }
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new EmbedError("failed");
  return out;
}

async function probe(path: string): Promise<MediaProbe> {
  const out = await run([
    "ffprobe",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-show_entries",
    "format=duration:stream=codec_type,codec_name",
    "-of",
    "default=noprint_wrappers=1",
    path,
  ]);
  const seconds = Number(/^duration=([\d.]+)/m.exec(out)?.[1]);
  const codec = (type: string) =>
    new RegExp(`codec_name=(\\S+)\\r?\\ncodec_type=${type}`).exec(out)?.[1];
  const video = codec("video");
  const audio = codec("audio");
  if (!Number.isFinite(seconds)) throw new EmbedError("failed");
  return {
    seconds,
    ...(video ? { video } : {}),
    ...(audio ? { audio } : {}),
  };
}

/** The text of a file beside a page; undefined for a web address, a file
 *  elsewhere on the network, or none. */
function besidePage(page: string, src: string): string | undefined {
  const path = localPath(dirname(page), src.replace(/[?#].*$/s, ""));
  try {
    return path && statSync(path).size <= MAX_PAGE_BYTES
      ? readFileSync(path, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `html` with the local scripts, stylesheets and pictures it names inside it:
 * the phone can reach no file. Whatever else it names stays as it is.
 */
export function inlinePage(page: string, html: string): string {
  const quoted = `\\s*=\\s*(?:"([^"]*)"|'([^']*)')`;
  return html
    .replace(
      new RegExp(
        `<script\\b([^>]*?)\\ssrc${quoted}([^>]*)>\\s*</script>`,
        "gi",
      ),
      (tag, before: string, a?: string, b?: string, after = "") => {
        const code = besidePage(page, a ?? b ?? "");
        return code === undefined
          ? tag
          : `<script${before}${after}>${code.replace(/<\/(script)/gi, "<\\/$1")}</script>`;
      },
    )
    .replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/\brel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
      const [, a, b] = new RegExp(`\\shref${quoted}`, "i").exec(tag) ?? [];
      const css = besidePage(page, a ?? b ?? "");
      return css === undefined
        ? tag
        : `<style>${css.replace(/<\/(style)/gi, "<\\/$1")}</style>`;
    })
    .replace(
      new RegExp(`(<img\\b[^>]*?\\ssrc)${quoted}`, "gi"),
      (tag, before: string, a?: string, b?: string) => {
        const image = readLocalImage(dirname(page), a ?? b ?? "");
        return image
          ? `${before}="data:${image.mimeType};base64,${image.data}"`
          : tag;
      },
    );
}

export class EmbedFiles {
  readonly #cache: string;
  /** What was made ready, by file version and part. */
  readonly #ready = new Map<string, Promise<ReadyEmbed>>();
  /** One ffmpeg at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(cache: string = join(tmpdir(), "omp-remote-embeds")) {
    this.#cache = cache;
  }

  /** Up to {@link EMBED_WINDOW_CHUNKS} chunks of what `src` shows. */
  async answer({ cwd, src, part, offset }: EmbedRequest): Promise<EmbedAnswer> {
    try {
      const embed = parseLocalEmbed(src);
      const name = embed?.files[part];
      if (!embed || name === undefined) throw new EmbedError("missing");
      const path = this.#find(cwd, name, embed.files[0]);
      const ready = await this.#prepare(path, embed);
      if (offset >= ready.size) throw new EmbedError("failed");
      const bytes = await ready.read(
        offset,
        EMBED_WINDOW_CHUNKS * MAX_RESOURCE_CHUNK_BYTES,
      );
      const chunks: { offset: number; data: string }[] = [];
      for (let at = 0; at < bytes.length; at += MAX_RESOURCE_CHUNK_BYTES)
        chunks.push({
          offset: offset + at,
          data: Buffer.from(
            bytes.subarray(at, at + MAX_RESOURCE_CHUNK_BYTES),
          ).toString("base64"),
        });
      return {
        ok: true,
        mimeType: ready.mimeType,
        size: ready.size,
        ...(ready.note ? { note: ready.note } : {}),
        chunks,
      };
    } catch (err) {
      return {
        ok: false,
        code: err instanceof EmbedError ? err.code : "failed",
      };
    }
  }

  /** The file `name` stands for, as written or with its `%20` a space, from the
   *  session's folder or, for the second of a comparison, beside the first. */
  #find(cwd: string, name: string, first: string): string {
    const names = [name];
    try {
      names.push(decodeURIComponent(name));
    } catch {
      // A name with a percent sign.
    }
    const beside = localPath(cwd, first);
    for (const base of beside ? [cwd, dirname(beside)] : [cwd])
      for (const candidate of names) {
        const path = localPath(base, candidate);
        if (path && existsSync(path) && statSync(path).isFile())
          return resolve(path);
      }
    throw new EmbedError("missing");
  }

  #prepare(path: string, embed: LocalEmbed): Promise<ReadyEmbed> {
    const { mtimeMs, size } = statSync(path);
    const key = createHash("sha256")
      .update(JSON.stringify([path, mtimeMs, size, embed.from, embed.to]))
      .digest("hex")
      .slice(0, 32);
    const known = this.#ready.get(key);
    if (known) return known;
    const ready = this.#make(path, embed, key);
    this.#ready.set(key, ready);
    // A failure is tried again, and a copy the cache lost is made again.
    ready.catch(() => this.#ready.delete(key));
    return ready;
  }

  async #make(
    path: string,
    embed: LocalEmbed,
    key: string,
  ): Promise<ReadyEmbed> {
    switch (localEmbedKind(path)) {
      case "image": {
        const image = readLocalImage(dirname(path), path);
        if (!image) throw new EmbedError("tooLarge");
        return inMemory(Buffer.from(image.data, "base64"), image.mimeType);
      }
      case "page": {
        if (statSync(path).size > MAX_PAGE_BYTES)
          throw new EmbedError("tooLarge");
        const page = Buffer.from(inlinePage(path, readFileSync(path, "utf8")));
        if (page.length > MAX_PAGE_BYTES) throw new EmbedError("tooLarge");
        return inMemory(page, "text/html");
      }
      case "audio":
        return this.#sound(path, embed, key);
      default:
        return this.#video(path, embed, key);
    }
  }

  async #sound(
    path: string,
    embed: LocalEmbed,
    key: string,
  ): Promise<ReadyEmbed> {
    const mimeType = PLAIN_AUDIO[extname(path).toLowerCase()];
    const whole = embed.from === undefined && embed.to === undefined;
    if (mimeType && whole && statSync(path).size <= MAX_RESOURCE_BYTES)
      return onDisk(path, mimeType);
    const { seconds } = await probe(path);
    const plan = planCopy(seconds, embed);
    return this.#copy(key, "m4a", "audio/mp4", planNote(plan), [
      "-ss",
      String(plan.from),
      "-i",
      path,
      "-t",
      String(plan.seconds),
      "-map",
      "0:a:0",
      "-c:a",
      "aac",
      "-b:a",
      `${AUDIO_KBPS * 2}k`,
    ]);
  }

  async #video(
    path: string,
    embed: LocalEmbed,
    key: string,
  ): Promise<ReadyEmbed> {
    const { seconds } = await probe(path);
    const plan = planCopy(
      seconds,
      embed,
      // Both videos of a comparison go to the phone.
      MAX_EMBED_BYTES / embed.files.length,
    );
    return this.#copy(key, "mp4", "video/mp4", planNote(plan), [
      "-ss",
      String(plan.from),
      "-i",
      path,
      "-t",
      String(plan.seconds),
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      `scale=-2:'min(${plan.height},trunc(ih/2)*2)'`,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "24",
      "-maxrate",
      `${plan.kbps}k`,
      "-bufsize",
      `${plan.kbps * 2}k`,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      `${AUDIO_KBPS}k`,
      "-ac",
      "2",
    ]);
  }

  /** The copy ffmpeg makes with `args`, once per `key`. */
  async #copy(
    key: string,
    extension: string,
    mimeType: string,
    note: string | undefined,
    args: string[],
  ): Promise<ReadyEmbed> {
    const out = join(this.#cache, `${key}.${extension}`);
    const job = this.#queue.then(async () => {
      if (existsSync(out)) return;
      mkdirSync(this.#cache, { recursive: true });
      this.#trim();
      const part = join(this.#cache, `${key}.part.${extension}`);
      try {
        await run([
          "ffmpeg",
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-protocol_whitelist",
          "file",
          ...args,
          "-movflags",
          "+faststart",
          part,
        ]);
        renameSync(part, out);
      } finally {
        rmSync(part, { force: true });
      }
    });
    this.#queue = job.catch(() => undefined);
    await job;
    return { ...onDisk(out, mimeType), ...(note ? { note } : {}) };
  }

  /** Deletes the copies of earlier days. */
  #trim(): void {
    for (const name of readdirSync(this.#cache)) {
      const path = join(this.#cache, name);
      const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (at !== undefined && Date.now() - at > CACHE_AGE_MS)
        rmSync(path, { force: true });
    }
  }
}

function inMemory(bytes: Uint8Array, mimeType: string): ReadyEmbed {
  return {
    mimeType,
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

function onDisk(path: string, mimeType: string): ReadyEmbed {
  return {
    mimeType,
    size: statSync(path).size,
    read: async (offset, length) =>
      new Uint8Array(
        await Bun.file(path)
          .slice(offset, offset + length)
          .arrayBuffer(),
      ),
  };
}
