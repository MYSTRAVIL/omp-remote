import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RESOURCE_CHUNK_BYTES } from "@omp-remote/protocol";
import { EmbedFiles, inlinePage, planCopy } from "../src/embeds";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const HAS_FFMPEG =
  Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;

/** A session folder with `files`, and the embeds of it. */
function folder(files: Record<string, string | Uint8Array> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-embeds-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "work");
  mkdirSync(join(cwd, "shots"), { recursive: true });
  for (const [name, data] of Object.entries(files))
    writeFileSync(join(dir, name), data);
  const embeds = new EmbedFiles(join(dir, "cache"));
  const get = (src: string, part: 0 | 1 = 0, offset = 0) =>
    embeds.answer({ cwd, src, part, offset });
  const text = async (src: string, part: 0 | 1 = 0) => {
    const answer = await get(src, part);
    return answer.ok
      ? Buffer.concat(
          answer.chunks.map((c) => Buffer.from(c.data, "base64")),
        ).toString("latin1")
      : answer.code;
  };
  return { dir, cwd, get, text };
}

test("a file is sent in windows that join to the whole file", async () => {
  const sound = new Uint8Array(20 * MAX_RESOURCE_CHUNK_BYTES + 5).map(
    (_, n) => n % 251,
  );
  const { get } = folder({ "work/voice.mp3": sound });
  const got = new Uint8Array(sound.length);
  let offset = 0;
  let windows = 0;
  while (offset < sound.length) {
    const answer = await get("voice.mp3", 0, offset);
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.size).toBe(sound.length);
    expect(answer.mimeType).toBe("audio/mpeg");
    for (const chunk of answer.chunks) {
      expect(chunk.offset).toBe(offset);
      const bytes = Buffer.from(chunk.data, "base64");
      got.set(bytes, offset);
      offset += bytes.length;
    }
    windows++;
  }
  expect(windows).toBe(2);
  expect(Bun.hash(got)).toBe(Bun.hash(sound));
  expect(await get("voice.mp3", 0, sound.length)).toEqual({
    ok: false,
    code: "failed",
  });
});

test("a comparison finds its second file in the session's folder or beside the first", async () => {
  const at = (n: number) => Buffer.concat([PNG, Buffer.from([n])]);
  const { get } = folder({
    "work/shots/a b.png": at(1),
    "work/shots/b.png": at(2),
    "work/top.png": at(3),
  });
  const last = async (src: string, part: 0 | 1) => {
    const answer = await get(src, part);
    return answer.ok
      ? Buffer.from(answer.chunks[0]?.data ?? "", "base64").at(-1)
      : answer.code;
  };
  expect(await last("shots/a%20b.png?vs=b.png", 0)).toBe(1);
  expect(await last("shots/a%20b.png?vs=b.png", 1)).toBe(2);
  expect(await last("shots/a b.png?vs=top.png", 1)).toBe(3);
  expect(await last("shots/a b.png?vs=gone.png", 1)).toBe("missing");
  expect(await last("shots/a b.png", 1)).toBe("missing");
});

test("a file on another machine is never opened, whatever the spelling", async () => {
  const { text } = folder();
  for (const src of [
    "\\\\server\\share\\a.mp3",
    "//server/share/a.mp3",
    "file://server/share/a.mp3",
    "\\\\.\\pipe\\a.mp3",
  ])
    expect(await text(src)).toBe("missing");
});

test("an HTML file arrives with its own scripts, styles and pictures inside it", () => {
  const { cwd } = folder({
    "work/app.js": 'document.title = "</script>";',
    "work/style.css": "h1 { color: red }",
    "work/shots/a.png": PNG,
  });
  const page = inlinePage(
    join(cwd, "page.html"),
    `<link rel="stylesheet" href="style.css"><link rel="icon" href="x.ico"><img alt="A" src="shots/a.png"><script type="module" src="app.js?v=2"></script><script src="https://cdn.example/x.js"></script><script src="gone.js"></script>`,
  );
  expect(page).toBe(
    `<style>h1 { color: red }</style><link rel="icon" href="x.ico"><img alt="A" src="data:image/png;base64,${PNG.toString("base64")}"><script type="module">document.title = "<\\/script>";</script><script src="https://cdn.example/x.js"></script><script src="gone.js"></script>`,
  );
});

test("a copy fits its budget: long videos get smaller, then shorter, and a moment gets its part", () => {
  const MIB = 1024 * 1024;
  const bytes = (p: { seconds: number; kbps: number }) =>
    ((p.kbps + 64) * 1000 * p.seconds) / 8;
  expect(planCopy(60, {}, 24 * MIB)).toEqual({
    from: 0,
    seconds: 60,
    kbps: 1500,
    height: 720,
    cut: false,
  });
  const long = planCopy(600, {}, 24 * MIB);
  expect(long).toMatchObject({ seconds: 600, height: 360, cut: false });
  expect(bytes(long)).toBeLessThanOrEqual(24 * MIB);
  const film = planCopy(7200, {}, 24 * MIB);
  expect(film.cut).toBe(true);
  expect(bytes(film)).toBeLessThanOrEqual(24 * MIB);
  expect(planCopy(7200, { from: 5000 })).toMatchObject({
    from: 5000,
    seconds: 90,
    height: 720,
    cut: false,
  });
  expect(planCopy(100, { from: 83, to: 95 })).toMatchObject({
    from: 83,
    seconds: 12,
  });
  // Past the end: from the start.
  expect(planCopy(10, { from: 83 })).toMatchObject({ from: 0, seconds: 10 });
});

test.skipIf(!HAS_FFMPEG)(
  "a video becomes a small H.264 copy of the part asked for",
  async () => {
    const { dir, cwd, get } = folder();
    const make = Bun.spawnSync(
      "ffmpeg -v error -f lavfi -i testsrc=d=8:s=1920x1080:r=10 -f lavfi -i sine=d=8 -c:v libx264 -preset ultrafast -c:a pcm_s16le clip.mov".split(
        " ",
      ),
      { cwd },
    );
    expect(make.exitCode).toBe(0);
    const answer = await get("clip.mov#t=2,5");
    if (!answer.ok) throw new Error(answer.code);
    expect(answer).toMatchObject({
      mimeType: "video/mp4",
      note: "0:02 to 0:05",
    });
    const got = join(dir, "got.mp4");
    await Bun.write(
      got,
      Buffer.concat(answer.chunks.map((c) => Buffer.from(c.data, "base64"))),
    );
    const said = Bun.spawnSync([
      "ffprobe",
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_name,height",
      "-of",
      "csv=p=0",
      got,
    ]).stdout.toString();
    expect(said.replace(/\r/g, "")).toMatch(/^h264,720\naac\n(2\.9|3\.0)/);
  },
  60_000,
);

test.skipIf(!HAS_FFMPEG)("a broken video says that it failed", async () => {
  const { text } = folder({ "work/broken.mp4": "not a video" });
  expect(await text("broken.mp4")).toBe("failed");
});
