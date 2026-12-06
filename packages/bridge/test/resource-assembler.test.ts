import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MAX_FILE_BYTES,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_CHUNK_BYTES,
  MAX_VIDEO_BYTES,
} from "@omp-remote/protocol";
import {
  type AssembledResource,
  ResourceAssembler,
  sanitizeUploadName,
} from "../src/resource-assembler";

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true })),
  );
});

function uploadRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-assembler-"));
  roots.push(root);
  return root;
}

function harness(now?: () => number, root = uploadRoot()) {
  const progress: Array<[string, number]> = [];
  const ready: Array<[string, string]> = [];
  const errors: Array<[string, string]> = [];
  const asm = new ResourceAssembler(
    {
      onProgress: (id, n) => progress.push([id, n]),
      onReady: (id, rid) => ready.push([id, rid]),
      onError: (id, code) => errors.push([id, code]),
    },
    { ...(now ? { now } : {}), uploadRoot: root },
  );
  return { asm, progress, ready, errors, root };
}

function imageData(resource: AssembledResource | undefined): string {
  if (resource?.kind !== "image") throw new Error("expected an image");
  return resource.data;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

const IMG = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const SHA = createHash("sha256").update(IMG).digest("hex");

function init(transferId: string, over: Record<string, unknown> = {}) {
  return {
    t: "resourceInit" as const,
    sessionId: "s",
    transferId,
    name: "photo.png",
    mimeType: "image/png",
    size: 8,
    totalChunks: 2,
    sha256: SHA,
    ...over,
  };
}
function chunk(transferId: string, index: number, data: string) {
  return {
    t: "resourceChunk" as const,
    sessionId: "s",
    transferId,
    index,
    data,
  };
}

test("assembles ordered chunks into a resolvable image resource", () => {
  const { asm, progress, ready, errors } = harness();
  asm.init(init("x"));
  asm.chunk(chunk("x", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("x", 1, b64(IMG.subarray(4, 8))));

  expect(errors).toEqual([]);
  expect(progress).toEqual([
    ["x", 1],
    ["x", 2],
  ]);
  expect(ready.length).toBe(1);
  const resourceId = ready[0]?.[1] ?? "";
  const resolved = asm.resolve([resourceId]);
  expect(resolved.ok).toBe(true);
  if (resolved.ok) {
    expect(resolved.resources[0]?.mimeType).toBe("image/png");
    expect(Buffer.from(imageData(resolved.resources[0]), "base64")).toEqual(
      Buffer.from(IMG),
    );
  }
});

test("assembles chunks that arrive out of order", () => {
  const { asm, progress, ready, errors } = harness();
  asm.init(init("y"));
  asm.chunk(chunk("y", 1, b64(IMG.subarray(4, 8))));
  asm.chunk(chunk("y", 0, b64(IMG.subarray(0, 4))));
  expect(errors).toEqual([]);
  // Progress counts the leading chunks held: none until chunk 0 is in.
  expect(progress).toEqual([
    ["y", 0],
    ["y", 2],
  ]);
  const resolved = asm.resolve([ready[0]?.[1] ?? ""]);
  expect(resolved.ok).toBe(true);
  if (resolved.ok)
    expect(Buffer.from(imageData(resolved.resources[0]), "base64")).toEqual(
      Buffer.from(IMG),
    );
});

test("rejects a sha-256 mismatch as an integrity error", () => {
  const { asm, ready, errors } = harness();
  asm.init(init("z", { sha256: "00".repeat(32) }));
  asm.chunk(chunk("z", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("z", 1, b64(IMG.subarray(4, 8))));
  expect(ready).toEqual([]);
  expect(errors).toEqual([["z", "integrity"]]);
});

test("rejects a byte-count mismatch as an integrity error", () => {
  const { asm, ready, errors } = harness();
  // Announce 8 bytes but deliver 6 across the two chunks.
  asm.init(init("w"));
  asm.chunk(chunk("w", 0, b64(IMG.subarray(0, 3))));
  asm.chunk(chunk("w", 1, b64(IMG.subarray(3, 6))));
  expect(ready).toEqual([]);
  expect(errors).toEqual([["w", "integrity"]]);
});

test("rejects an over-budget resource at init", () => {
  const { asm, errors } = harness();
  asm.init(init("big", { size: MAX_RESOURCE_BYTES + 1 }));
  expect(errors).toEqual([["big", "too-large"]]);
});

test("resolve reports missing ids instead of dropping them", () => {
  const { asm } = harness();
  const resolved = asm.resolve(["never-uploaded"]);
  expect(resolved.ok).toBe(false);
  if (!resolved.ok) expect(resolved.missing).toEqual(["never-uploaded"]);
});

test("abort drops an in-flight transfer so later chunks are ignored", () => {
  const { asm, ready, errors } = harness();
  asm.init(init("a"));
  asm.chunk(chunk("a", 0, b64(IMG.subarray(0, 4))));
  asm.abort("a");
  asm.chunk(chunk("a", 1, b64(IMG.subarray(4, 8))));
  expect(ready).toEqual([]);
  expect(errors).toEqual([]);
});

test("prunes a stale transfer on the next init", () => {
  let now = 0;
  const { asm, errors } = harness(() => now);
  asm.init(init("stale"));
  now = 6 * 60_000;
  asm.init(init("fresh"));
  expect(errors).toContainEqual(["stale", "expired"]);
});

test("a resolved resource can be released", () => {
  const { asm, ready } = harness();
  asm.init(init("r"));
  asm.chunk(chunk("r", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("r", 1, b64(IMG.subarray(4, 8))));
  const resourceId = ready[0]?.[1] ?? "";
  expect(asm.resolve([resourceId]).ok).toBe(true);
  asm.release(resourceId);
  expect(asm.resolve([resourceId]).ok).toBe(false);
});

test("a repeated chunk counts once and is answered with where the transfer stands", () => {
  const { asm, progress, ready, errors } = harness();
  asm.init(init("rep"));
  asm.chunk(chunk("rep", 0, b64(IMG.subarray(0, 4))));
  // Sent again after a reconnect, as it was and garbled: the first copy stands.
  asm.chunk(chunk("rep", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("rep", 0, b64(new Uint8Array(4))));
  // So does the announcement, sent again while the phone heard no count.
  asm.init(init("rep"));
  asm.chunk(chunk("rep", 1, b64(IMG.subarray(4, 8))));

  expect(errors).toEqual([]);
  expect(progress.map(([, n]) => n)).toEqual([1, 1, 1, 1, 2]);
  const resolved = asm.resolve([ready[0]?.[1] ?? ""]);
  if (!resolved.ok) throw new Error("expected the image to resolve");
  expect(Buffer.from(imageData(resolved.resources[0]), "base64")).toEqual(
    Buffer.from(IMG),
  );
});

test("a frame of a transfer that ended gets the answer it ended with", () => {
  const { asm, ready, errors } = harness();
  asm.init(init("done"));
  asm.chunk(chunk("done", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("done", 1, b64(IMG.subarray(4, 8))));
  const resourceId = ready[0]?.[1] ?? "";
  // The ready answer was lost: the phone sends the last chunk again.
  asm.chunk(chunk("done", 1, b64(IMG.subarray(4, 8))));
  expect(ready).toEqual([
    ["done", resourceId],
    ["done", resourceId],
  ]);
  // Once a prompt took the resource, nothing is left to name.
  asm.release(resourceId);
  asm.chunk(chunk("done", 1, b64(IMG.subarray(4, 8))));

  asm.init(init("bad", { sha256: "00".repeat(32) }));
  asm.chunk(chunk("bad", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("bad", 1, b64(IMG.subarray(4, 8))));
  asm.init(init("bad", { sha256: "00".repeat(32) }));
  expect(errors).toEqual([
    ["done", "expired"],
    ["bad", "integrity"],
    ["bad", "integrity"],
  ]);
});

test("a chunk of a transfer this host never knew answers expired", () => {
  // omp restarted mid-upload: its new assembler never saw the init.
  const { asm, progress, ready, errors } = harness();
  asm.chunk(chunk("lost", 7, b64(IMG.subarray(0, 4))));
  expect(errors).toEqual([["lost", "expired"]]);
  expect(progress).toEqual([]);
  expect(ready).toEqual([]);
});

test("aborting a transfer that finished frees its resource", () => {
  const { asm, ready, errors } = harness();
  asm.init(init("late"));
  asm.chunk(chunk("late", 0, b64(IMG.subarray(0, 4))));
  asm.chunk(chunk("late", 1, b64(IMG.subarray(4, 8))));
  const resourceId = ready[0]?.[1] ?? "";
  // The phone gave up before the ready answer reached it.
  asm.abort("late");
  expect(asm.resolve([resourceId]).ok).toBe(false);
  asm.chunk(chunk("late", 1, b64(IMG.subarray(4, 8))));
  expect(ready).toHaveLength(1);
  expect(errors).toEqual([]);
});

// --- Videos: streamed to a file on the host, never into memory or model content.

const VIDEO = new Uint8Array(MAX_RESOURCE_CHUNK_BYTES * 2 + 100);
for (let i = 0; i < VIDEO.length; i++) VIDEO[i] = (i * 7) % 253;
const VIDEO_SHA = createHash("sha256").update(VIDEO).digest("hex");

function videoInit(transferId: string, over: Record<string, unknown> = {}) {
  return init(transferId, {
    name: "clip.mp4",
    mimeType: "video/mp4",
    size: VIDEO.length,
    totalChunks: 3,
    sha256: VIDEO_SHA,
    ...over,
  });
}

function videoChunk(transferId: string, index: number, bytes = VIDEO) {
  const start = index * MAX_RESOURCE_CHUNK_BYTES;
  return chunk(
    transferId,
    index,
    b64(bytes.subarray(start, start + MAX_RESOURCE_CHUNK_BYTES)),
  );
}

/** A saved upload and its session directory are the user's alone (Unix;
 *  Windows has no such modes). */
async function expectOwnerOnly(path: string): Promise<void> {
  if (process.platform === "win32") return;
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
}

async function filesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

test("a video is written to a file, verified, and resolved by its path", async () => {
  const { asm, progress, ready, errors, root } = harness();
  asm.init(videoInit("v"));
  // Out of order: each chunk lands at its own offset.
  asm.chunk(videoChunk("v", 2));
  asm.chunk(videoChunk("v", 0));
  asm.chunk(videoChunk("v", 1));
  await asm.idle();

  expect(errors).toEqual([]);
  // Progress counts the leading chunks on disk: none until chunk 0 lands.
  expect(progress.map(([, n]) => n)).toEqual([0, 1, 3]);
  const resourceId = ready[0]?.[1] ?? "";
  const resolved = asm.resolve([resourceId]);
  if (!resolved.ok) throw new Error("expected the video to resolve");
  const video = resolved.resources[0];
  if (video?.kind !== "video") throw new Error("expected a video");
  expect(video).toMatchObject({
    mimeType: "video/mp4",
    size: VIDEO.length,
    name: "clip.mp4",
  });
  expect(video.path.startsWith(join(root, "s"))).toBe(true);
  expect(video.path.endsWith("-clip.mp4")).toBe(true);
  expect((await readFile(video.path)).equals(Buffer.from(VIDEO))).toBe(true);

  // The agent opens the file after the prompt: a release keeps it.
  asm.release(resourceId);
  await asm.idle();
  expect((await readFile(video.path)).length).toBe(VIDEO.length);
  await expectOwnerOnly(video.path);
});

test("a corrupt video fails integrity and its partial file is deleted", async () => {
  const { asm, ready, errors, root } = harness();
  asm.init(videoInit("bad", { sha256: "00".repeat(32) }));
  for (const index of [0, 1, 2]) asm.chunk(videoChunk("bad", index));
  await asm.idle();
  expect(ready).toEqual([]);
  expect(errors).toEqual([["bad", "integrity"]]);
  expect(await filesIn(join(root, "s"))).toEqual([]);
});

test("an oversize video is refused at init, and a chunk past its size fails it", async () => {
  const { asm, errors, root } = harness();
  asm.init(videoInit("huge", { size: MAX_VIDEO_BYTES + 1 }));
  expect(errors).toEqual([["huge", "too-large"]]);

  // Announced as two chunks' worth, but a third full chunk would outgrow it.
  asm.init(videoInit("over", { size: MAX_RESOURCE_CHUNK_BYTES * 2 }));
  asm.chunk(videoChunk("over", 0));
  asm.chunk(
    videoChunk("over", 2, new Uint8Array(MAX_RESOURCE_CHUNK_BYTES * 3)),
  );
  await asm.idle();
  expect(errors).toContainEqual(["over", "integrity"]);
  expect(await filesIn(join(root, "s"))).toEqual([]);
});

test("a repeated video chunk is written once and answered with the chunks on disk", async () => {
  const { asm, progress, ready, errors } = harness();
  asm.init(videoInit("again"));
  asm.chunk(videoChunk("again", 0));
  asm.chunk(videoChunk("again", 0));
  asm.init(videoInit("again"));
  asm.chunk(videoChunk("again", 1));
  asm.chunk(videoChunk("again", 1, new Uint8Array(VIDEO.length)));
  asm.chunk(videoChunk("again", 2));
  await asm.idle();

  expect(errors).toEqual([]);
  expect(progress.map(([, n]) => n)).toEqual([1, 1, 1, 2, 2, 3]);
  const resourceId = ready[0]?.[1] ?? "";
  const resolved = asm.resolve([resourceId]);
  if (!resolved.ok) throw new Error("expected the video to resolve");
  const video = resolved.resources[0];
  if (video?.kind !== "video") throw new Error("expected a video");
  expect((await readFile(video.path)).equals(Buffer.from(VIDEO))).toBe(true);

  // The ready answer was lost: a chunk sent again gets it again.
  asm.chunk(videoChunk("again", 2));
  await asm.idle();
  expect(ready).toEqual([
    ["again", resourceId],
    ["again", resourceId],
  ]);
});

test("an aborted video's partial file is deleted without an error", async () => {
  const { asm, ready, errors, root } = harness();
  asm.init(videoInit("gone"));
  asm.chunk(videoChunk("gone", 0));
  asm.abort("gone");
  asm.chunk(videoChunk("gone", 1));
  await asm.idle();
  expect(ready).toEqual([]);
  expect(errors).toEqual([]);
  expect(await filesIn(join(root, "s"))).toEqual([]);
});

test("a silent video transfer expires on the next init and its file is deleted", async () => {
  let now = 1_000_000;
  const { asm, errors, root } = harness(() => now);
  asm.init(videoInit("stale"));
  asm.chunk(videoChunk("stale", 0));
  await asm.idle();
  expect(await filesIn(join(root, "s"))).toHaveLength(1);
  now += 6 * 60_000;
  asm.init(init("next"));
  await asm.idle();
  expect(errors).toContainEqual(["stale", "expired"]);
  expect(await filesIn(join(root, "s"))).toEqual([]);
});

test("a video init deletes saved videos older than a day, by mtime", async () => {
  const day = 24 * 60 * 60_000;
  const now = 1_800_000_000_000;
  const root = uploadRoot();
  const earlier = join(root, "earlier-session");
  await mkdir(earlier, { recursive: true });
  const old = join(earlier, "old.mp4");
  const recent = join(earlier, "recent.mp4");
  await writeFile(old, "old");
  await writeFile(recent, "recent");
  await utimes(old, (now - day - 60_000) / 1000, (now - day - 60_000) / 1000);
  await utimes(
    recent,
    (now - day + 60_000) / 1000,
    (now - day + 60_000) / 1000,
  );

  const { asm } = harness(() => now, root);
  asm.init(videoInit("v"));
  await asm.idle();
  expect(await filesIn(earlier)).toEqual(["recent.mp4"]);
});

test("a file that is neither image nor video is saved like a video and resolved as a file", async () => {
  const { asm, ready, errors, root } = harness();
  const pdf = new Uint8Array(MAX_RESOURCE_CHUNK_BYTES + 10).fill(37);
  asm.init(
    init("doc", {
      name: "Q3 report.pdf",
      mimeType: "application/pdf",
      size: pdf.length,
      totalChunks: 2,
      sha256: createHash("sha256").update(pdf).digest("hex"),
    }),
  );
  asm.chunk(videoChunk("doc", 1, pdf));
  asm.chunk(videoChunk("doc", 0, pdf));
  await asm.idle();

  expect(errors).toEqual([]);
  const resolved = asm.resolve([ready[0]?.[1] ?? ""]);
  if (!resolved.ok) throw new Error("expected the file to resolve");
  const file = resolved.resources[0];
  if (file?.kind !== "file") throw new Error("expected a saved file");
  expect(file).toMatchObject({
    mimeType: "application/pdf",
    size: pdf.length,
    name: "Q3 report.pdf",
  });
  expect(file.path.startsWith(join(root, "s"))).toBe(true);
  expect(file.path.endsWith("-Q3_report.pdf")).toBe(true);
  await expectOwnerOnly(file.path);
  expect((await readFile(file.path)).equals(Buffer.from(pdf))).toBe(true);
});

test("a file over its type's limit is refused at init; an unnamed one gets a placeholder name", async () => {
  const { asm, ready, errors } = harness();
  asm.init(
    init("huge", { mimeType: "application/zip", size: MAX_FILE_BYTES + 1 }),
  );
  expect(errors).toEqual([["huge", "too-large"]]);

  const bytes = new Uint8Array([1, 2, 3]);
  asm.init(
    init("blank", {
      name: "",
      mimeType: "",
      size: bytes.length,
      totalChunks: 1,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }),
  );
  asm.chunk(chunk("blank", 0, b64(bytes)));
  await asm.idle();
  const resolved = asm.resolve([ready[0]?.[1] ?? ""]);
  if (!resolved.ok) throw new Error("expected the file to resolve");
  const file = resolved.resources[0];
  if (file?.kind !== "file") throw new Error("expected a saved file");
  expect(file.path.endsWith("-file")).toBe(true);
});

test("an upload name is one safe path segment that keeps its extension", () => {
  expect(sanitizeUploadName("../../etc/passwd")).toBe("passwd");
  expect(sanitizeUploadName("C:\\Users\\me\\My Clip [1].mp4")).toBe(
    "My_Clip_1.mp4",
  );
  expect(sanitizeUploadName("a\u0000b\u001fc.mov")).toBe("abc.mov");
  expect(sanitizeUploadName(".hidden.mp4")).toBe("hidden.mp4");
  expect(sanitizeUploadName("")).toBe("file");
  expect(sanitizeUploadName("", "video")).toBe("video");
  expect(sanitizeUploadName(".mp4")).toBe("mp4");
  const long = sanitizeUploadName(`${"x".repeat(300)}.webm`);
  expect(long.length).toBe(80);
  expect(long.endsWith(".webm")).toBe(true);
});
