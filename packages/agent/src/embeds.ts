/**
 * The local files a reply embeds with `<iframe>`, made ready for a phone: a
 * video as a small H.264 copy, sound as it is or as AAC, a picture as it is
 * (and small, for the row of a set), and an HTML file with its own scripts,
 * styles and pictures inside it. ffmpeg makes the copies; they stay in the
 * temp folder for a day. Each file goes with what its original is
 * (`EmbedOriginal`), because the reader's notes name that one.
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
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  EMBED_SET_MAX,
  EMBED_WINDOW_CHUNKS,
  type EmbedErrorFrame,
  type EmbedOriginal,
  type LocalEmbed,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_CHUNK_BYTES,
  isPattern,
  localEmbedKind,
  parseLocalEmbed,
} from "@omp-remote/protocol";
import {
  localImageType,
  localPath,
  readLocalImage,
} from "@omp-remote/protocol/local-image";
import { z } from "zod";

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
/** A picture in the row of a set: its longer side, for a screen of triple density. */
const SMALL_PIXELS = 168;
/** A picture no small copy can be made of (an SVG) goes as it is up to this size. */
const SMALL_AS_IS_BYTES = 256 * 1024;
/** How many small copies are made at once: each holds its whole picture. */
const SMALL_AT_ONCE = 4;
/** How many files stay ready, the last made ones. */
const KEEP_READY = 1000;
/** A cut starts this much before its first frame, so no rounding skips it. */
const CUT_LEAD_SECONDS = 0.002;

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
  /** What the copy is of, without the name. */
  original?: Omit<EmbedOriginal, "name">;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** What one `embedFetch` is answered with. */
export type EmbedAnswer =
  | {
      ok: true;
      mimeType: string;
      size: number;
      note?: string;
      original?: EmbedOriginal;
      chunks: { offset: number; data: string }[];
    }
  | { ok: false; code: EmbedErrorCode };

export interface EmbedRequest {
  cwd: string;
  src: string;
  part: 0 | 1;
  offset: number;
  /** A picture of a set, by its name there. */
  file?: string | undefined;
  small?: true | undefined;
}

/** A picture of a set. */
export interface SetPicture {
  /** As a note names it. */
  name: string;
  /** Undefined for one the reply names that is not there. */
  path?: string;
}

/** What ffprobe says of a file. */
export interface MediaProbe {
  seconds: number;
  /** The picture as it shows: turned, and with square pixels. */
  width?: number;
  height?: number;
  /** Frames per second, when they all last equally long. */
  fps?: number;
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

const ProbeOutput = z.object({
  format: z.object({ duration: z.coerce.number() }),
  streams: z.array(
    z.object({
      codec_type: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      sample_aspect_ratio: z.string().optional(),
      r_frame_rate: z.string().optional(),
      avg_frame_rate: z.string().optional(),
      side_data_list: z
        .array(z.object({ rotation: z.number().optional() }))
        .optional(),
    }),
  ),
});
type VideoStream = z.infer<typeof ProbeOutput>["streams"][number];

/** `30000/1001` or `4:3` as a number; NaN for none. */
function ratio(text: string | undefined): number {
  const [above, below] = (text ?? "").split(/[/:]/).map(Number);
  return (above ?? Number.NaN) / (below ?? Number.NaN);
}

/** A video's size on screen. */
function shownSize(stream: VideoStream): Pick<MediaProbe, "width" | "height"> {
  const { width, height } = stream;
  if (!width || !height) return {};
  const pixel = ratio(stream.sample_aspect_ratio);
  const wide = Math.round(
    pixel > 0 && Number.isFinite(pixel) ? width * pixel : width,
  );
  const turned = stream.side_data_list?.some(
    ({ rotation = 0 }) => Math.abs(rotation) % 180 === 90,
  );
  return turned
    ? { width: height, height: wide }
    : { width: wide, height: height };
}

/** The frame rate of a video whose frames all last equally long. */
function evenRate(stream: VideoStream, seconds: number): number | undefined {
  const rate = ratio(stream.r_frame_rate);
  const average = ratio(stream.avg_frame_rate);
  // The average can be off by a part of a frame. A few frames that are missing
  // would move the numbers of all after them.
  return rate > 0 &&
    Number.isFinite(rate) &&
    Math.abs(rate - average) * seconds < 1.5
    ? rate
    : undefined;
}

async function probe(path: string): Promise<MediaProbe> {
  const out = await run([
    "ffprobe",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-show_entries",
    "format=duration:stream=codec_type,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate:stream_side_data=rotation",
    "-of",
    "json",
    path,
  ]);
  const parsed = ProbeOutput.safeParse(JSON.parse(out));
  if (!parsed.success || !Number.isFinite(parsed.data.format.duration))
    throw new EmbedError("failed");
  const { format, streams } = parsed.data;
  const video = streams.find((stream) => stream.codec_type === "video");
  const fps = video && evenRate(video, format.duration);
  return {
    seconds: format.duration,
    ...(video ? shownSize(video) : {}),
    ...(fps ? { fps } : {}),
  };
}

/** The pictures `path` stands for when its last part has a `*`, by name with
 *  the numbers in order. */
function matching(path: string): string[] {
  const like = new RegExp(
    `^${basename(path)
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "i",
  );
  const folder = dirname(path);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .filter((name) => like.test(name) && localEmbedKind(name) === "image")
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => join(folder, name));
}

/** `name` as written, and with its `%20` a space. */
function spellings(name: string): string[] {
  try {
    const decoded = decodeURIComponent(name);
    return decoded === name ? [name] : [name, decoded];
  } catch {
    // A name with a percent sign.
    return [name];
  }
}

/** How a note names the file at `path`: as a reply would. */
function noteName(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  const own = inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
  return (own ? inside : path).replaceAll("\\", "/");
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
  /** {@link SMALL_AT_ONCE} small copies at a time. */
  readonly #lanes = Array.from({ length: SMALL_AT_ONCE }, () =>
    Promise.resolve<unknown>(undefined),
  );
  #lane = 0;

  constructor(cache: string = join(tmpdir(), "omp-remote-embeds")) {
    this.#cache = cache;
  }

  /** The pictures of the set `src` stands for, in order: each pattern's by
   *  name. One the reply names that is not there stays listed. */
  set(cwd: string, src: string): SetPicture[] {
    const embed = parseLocalEmbed(src);
    if (!embed?.set) return [];
    const [first] = embed.files;
    const found = new Map<string, SetPicture>();
    for (const name of embed.files) {
      const paths = isPattern(name)
        ? this.#paths(cwd, name, first)
            .map(matching)
            .find((some) => some.length > 0)
        : [this.#file(cwd, name, first)];
      for (const path of paths ?? []) {
        const shown = path === undefined ? name : noteName(cwd, path);
        if (!found.has(shown))
          found.set(shown, { name: shown, ...(path ? { path } : {}) });
      }
    }
    return [...found.values()].slice(0, EMBED_SET_MAX);
  }

  /** Up to {@link EMBED_WINDOW_CHUNKS} chunks of what `src` shows. */
  async answer(request: EmbedRequest): Promise<EmbedAnswer> {
    const { cwd, src, part, offset, file, small } = request;
    try {
      const embed = parseLocalEmbed(src);
      const name = embed?.files[part];
      const path = embed?.set
        ? this.set(cwd, src).find((picture) => picture.name === file)?.path
        : name === undefined
          ? undefined
          : this.#file(cwd, name, embed?.files[0] ?? name);
      if (!embed || path === undefined) throw new EmbedError("missing");
      const ready = await this.#prepare(path, embed, small === true);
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
        ...(ready.original && !small
          ? { original: { name: noteName(cwd, path), ...ready.original } }
          : {}),
        chunks,
      };
    } catch (err) {
      return {
        ok: false,
        code: err instanceof EmbedError ? err.code : "failed",
      };
    }
  }

  /** Where `name` may be: from the session's folder or, for a later file of a
   *  comparison or a set, beside the first. */
  #paths(cwd: string, name: string, first: string): string[] {
    const beside = name === first ? undefined : localPath(cwd, first);
    return (beside ? [cwd, dirname(beside)] : [cwd]).flatMap((base) =>
      spellings(name).flatMap((spelling) => localPath(base, spelling) ?? []),
    );
  }

  #file(cwd: string, name: string, first: string): string | undefined {
    const path = this.#paths(cwd, name, first).find((candidate) =>
      statSync(candidate, { throwIfNoEntry: false })?.isFile(),
    );
    return path && resolve(path);
  }

  #prepare(
    path: string,
    embed: LocalEmbed,
    small: boolean,
  ): Promise<ReadyEmbed> {
    const { mtimeMs, size } = statSync(path);
    const key = createHash("sha256")
      .update(
        // The number changes with how copies are made: old ones stay a day.
        JSON.stringify([2, path, mtimeMs, size, embed.from, embed.to, small]),
      )
      .digest("hex")
      .slice(0, 32);
    const known = this.#ready.get(key);
    if (known) return known;
    const ready = small ? this.#small(path) : this.#make(path, embed, key);
    this.#ready.set(key, ready);
    for (const old of this.#ready.keys()) {
      if (this.#ready.size <= KEEP_READY) break;
      this.#ready.delete(old);
    }
    // A failure is tried again, and a copy the cache lost is made again.
    ready.catch(() => this.#ready.delete(key));
    return ready;
  }

  /** A small copy of a picture, or the picture when none can be made of it. */
  #small(path: string): Promise<ReadyEmbed> {
    const lane = this.#lane++ % SMALL_AT_ONCE;
    const job = (this.#lanes[lane] ?? Promise.resolve()).then(async () => {
      const mimeType = localImageType(path);
      if (!mimeType) throw new EmbedError("failed");
      try {
        const copy = new Bun.Image(await Bun.file(path).arrayBuffer())
          .resize(SMALL_PIXELS, SMALL_PIXELS, {
            fit: "inside",
            withoutEnlargement: true,
          })
          .webp({ quality: 70 });
        return inMemory(await copy.bytes(), "image/webp");
      } catch {
        if (statSync(path).size > SMALL_AS_IS_BYTES)
          throw new EmbedError("tooLarge");
        return onDisk(path, mimeType);
      }
    });
    this.#lanes[lane] = job.catch(() => undefined);
    return job;
  }

  async #make(
    path: string,
    embed: LocalEmbed,
    key: string,
  ): Promise<ReadyEmbed> {
    switch (localEmbedKind(path)) {
      case "image": {
        if (statSync(path).size > MAX_RESOURCE_BYTES)
          throw new EmbedError("tooLarge");
        const mimeType = localImageType(path);
        if (!mimeType) throw new EmbedError("failed");
        // It goes at its own size, so its pixels are the file's.
        return { ...onDisk(path, mimeType), original: {} };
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
      return { ...onDisk(path, mimeType), original: {} };
    const { seconds } = await probe(path);
    const plan = planCopy(seconds, embed);
    const copy = await this.#copy(key, "m4a", "audio/mp4", planNote(plan), [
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
    return { ...copy, original: startsAt(plan.from) };
  }

  async #video(
    path: string,
    embed: LocalEmbed,
    key: string,
  ): Promise<ReadyEmbed> {
    const { seconds, width, height, fps } = await probe(path);
    const plan = planCopy(
      seconds,
      embed,
      // Both videos of a comparison go to the phone.
      MAX_EMBED_BYTES / embed.files.length,
    );
    // From the start of the frame that shows then: ffmpeg rounds the times of a
    // copy to whole frames, so a cut inside one would move all of them.
    const from = fps ? Math.floor(plan.from * fps + 1e-6) / fps : plan.from;
    const copy = await this.#copy(key, "mp4", "video/mp4", planNote(plan), [
      "-ss",
      String(Math.max(0, from - (fps ? CUT_LEAD_SECONDS : 0))),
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
    return {
      ...copy,
      original: {
        ...(width && height ? { width, height } : {}),
        ...(fps ? { fps } : {}),
        ...startsAt(from),
      },
    };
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

/** Where a copy starts, when not at the file's start. */
function startsAt(from: number): Pick<EmbedOriginal, "from"> {
  return from > 0 ? { from } : {};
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
