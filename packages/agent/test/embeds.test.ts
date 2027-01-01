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
  return { dir, cwd, get, text, embeds };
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

test("a set lists its pictures by their numbers, each once, under the names notes give them", async () => {
  const { dir, cwd, embeds } = folder({
    "work/shots/look 10.png": PNG,
    "work/shots/look 2.png": PNG,
    "work/shots/Look 1.PNG": PNG,
    "work/shots/notes.txt": "no picture",
    "work/top.png": PNG,
    "far.png": PNG,
  });
  const names = (src: string) => embeds.set(cwd, src).map((p) => p.name);
  const looks = ["shots/Look 1.PNG", "shots/look 2.png", "shots/look 10.png"];
  expect(names("shots/*")).toEqual(looks);
  expect(names("shots/look%20*.png")).toEqual(looks);
  // From the session's folder, else beside the first; one that is gone stays listed.
  expect(
    names("shots/look 2.png?set=look 10.png|top.png|gone.png|Look*"),
  ).toEqual([
    "shots/look 2.png",
    "shots/look 10.png",
    "top.png",
    "gone.png",
    "shots/Look 1.PNG",
  ]);
  expect(names("../far.png?set=top.png")).toEqual([
    join(dir, "far.png").replaceAll("\\", "/"),
    "top.png",
  ]);
  for (const src of ["none/*", "//server/share/*", "\\\\server\\share\\*.png"])
    expect(names(src)).toEqual([]);

  const ask = (file?: string, small?: true) =>
    embeds.answer({ cwd, src: "shots/*", part: 0, offset: 0, file, small });
  expect(await ask("shots/look 2.png")).toMatchObject({
    ok: true,
    mimeType: "image/png",
    original: { name: "shots/look 2.png" },
  });
  // Only what the set stands for.
  for (const file of ["top.png", "shots/notes.txt", undefined])
    expect(await ask(file)).toEqual({ ok: false, code: "missing" });
});

test("a set's row gets small copies", async () => {
  const { cwd, embeds } = folder();
  // 1200 by 600, as a bitmap: the one format a test writes by hand.
  const [width, height] = [1200, 600];
  const bmp = Buffer.alloc(54 + width * height * 3, 90);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(0, 6);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.fill(0, 30, 54);
  writeFileSync(join(cwd, "shots", "a.bmp"), bmp);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  writeFileSync(join(cwd, "shots", "b.svg"), svg);
  const small = (file: string) =>
    embeds.answer({
      cwd,
      src: "shots/*",
      part: 0,
      offset: 0,
      file,
      small: true,
    });
  const copy = await small("shots/a.bmp");
  if (!copy.ok) throw new Error(copy.code);
  expect(copy.mimeType).toBe("image/webp");
  expect(
    await new Bun.Image(
      Buffer.from(copy.chunks[0]?.data ?? "", "base64"),
    ).metadata(),
  ).toMatchObject({ width: 168, height: 84 });
  // None can be made of an SVG: it goes as it is.
  expect(await small("shots/b.svg")).toMatchObject({
    mimeType: "image/svg+xml",
    size: svg.length,
  });
});

test.skipIf(!HAS_FFMPEG)(
  "a cut copy says which frame of the original it starts with, also when asked for one inside a frame",
  async () => {
    const { dir, cwd, get } = folder();
    // Frame n is as bright as 16 + 2n, and its pixels are twice as wide as high.
    const made = Bun.spawnSync(
      [
        ..."ffmpeg -v error -f lavfi -i".split(" "),
        "nullsrc=s=64x64:r=30000/1001:d=3.4,geq=lum='16+N*2':cb=128:cr=128,setsar=2",
        ..."-c:v libx264 -qp 0 clip.mp4".split(" "),
      ],
      { cwd },
    );
    expect(made.exitCode).toBe(0);
    for (const from of [1, 1.01, 1.03, 2.34]) {
      const answer = await get(`clip.mp4#t=${from}`);
      if (!answer.ok) throw new Error(answer.code);
      const { original } = answer;
      const frame = Math.floor(from * (30000 / 1001));
      expect(original).toMatchObject({
        name: "clip.mp4",
        width: 128,
        height: 64,
      });
      expect((original?.from ?? 0) * (original?.fps ?? 0)).toBeCloseTo(frame);
      const got = join(dir, "got.mp4");
      await Bun.write(
        got,
        Buffer.concat(answer.chunks.map((c) => Buffer.from(c.data, "base64"))),
      );
      const luma = Bun.spawnSync([
        ..."ffmpeg -v error -i".split(" "),
        got,
        ..."-frames:v 3 -f rawvideo -pix_fmt yuv420p -".split(" "),
      ]).stdout;
      expect(Math.round(((luma[0] ?? 0) - 16) / 2)).toBe(frame);
      const times = Bun.spawnSync([
        ..."ffprobe -v error -show_entries frame=pts_time -of csv=p=0".split(
          " ",
        ),
        got,
      ]).stdout.toString();
      expect(Number.parseFloat(times)).toBe(0);
    }
  },
  60_000,
);

test.skipIf(!HAS_FFMPEG)(
  "a video that misses a few frames gets no frame numbers",
  async () => {
    const { cwd, get } = folder();
    const made = Bun.spawnSync(
      [
        ..."ffmpeg -v error -f lavfi -i".split(" "),
        "testsrc=s=64x64:r=30:d=20,select='mod(n+1,150)'",
        ..."-fps_mode vfr -c:v libx264 clip.mp4".split(" "),
      ],
      { cwd },
    );
    expect(made.exitCode).toBe(0);
    const answer = await get("clip.mp4");
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.original).toEqual({
      name: "clip.mp4",
      width: 64,
      height: 64,
    });
  },
  60_000,
);
