import { expect, test } from "bun:test";
import {
  type DownlinkFrame,
  MAX_FILE_BYTES,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_CHUNK_BYTES,
  MAX_VIDEO_BYTES,
  type Scheduler,
} from "@omp-remote/protocol";
import {
  AttachmentUploader,
  UPLOAD_WINDOW_CHUNKS,
  sha256File,
} from "../src/core/resource-upload";

function imageFile(size: number): File {
  return new File([new Uint8Array(size).fill(7)], "photo.png", {
    type: "image/png",
  });
}

type ChunkFrame = Extract<DownlinkFrame, { t: "resourceChunk" }>;

/** Timers driven by hand: `advance` runs each one that falls due, in order. */
class ManualClock implements Scheduler {
  now = 0;
  readonly #timers = new Set<{ at: number; run: () => void }>();

  setTimer(run: () => void, ms: number): () => void {
    const timer = { at: this.now + ms, run };
    this.#timers.add(timer);
    return () => this.#timers.delete(timer);
  }

  setInterval(): () => void {
    throw new Error("the uploader sets no interval");
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let due: { at: number; run: () => void } | undefined;
      for (const timer of this.#timers)
        if (timer.at <= end && (due === undefined || timer.at < due.at))
          due = timer;
      if (due === undefined) break;
      this.#timers.delete(due);
      this.now = due.at;
      due.run();
    }
    this.now = end;
  }
}

/** Records what an uploader sends; `chunksReach(n)` resolves once `n`
 *  chunks have gone in all. */
function recorder() {
  const sent: DownlinkFrame[] = [];
  let chunks = 0;
  let waiter: { count: number; resolve: () => void } | undefined;
  return {
    sent,
    send: (_machineId: string, frame: DownlinkFrame): boolean => {
      sent.push(frame);
      if (frame.t === "resourceChunk") chunks += 1;
      if (waiter && chunks >= waiter.count) waiter.resolve();
      return true;
    },
    async chunksReach(count: number): Promise<void> {
      if (chunks >= count) return;
      const reached = Promise.withResolvers<void>();
      waiter = { count, resolve: reached.resolve };
      await reached.promise;
    },
  };
}

const labels = (frames: DownlinkFrame[]): (string | number)[] =>
  frames.map((f) => (f.t === "resourceChunk" ? f.index : f.t));

test("upload announces the resource, streams chunks, and resolves on ready", async () => {
  const sent: DownlinkFrame[] = [];
  const initSeen = Promise.withResolvers<string>();
  const allChunks = Promise.withResolvers<void>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    sent.push(frame);
    if (frame.t === "resourceInit") initSeen.resolve(frame.transferId);
    if (frame.t === "resourceChunk" && frame.index === 1) allChunks.resolve();
    return true;
  });

  // One full chunk plus a remainder → exactly two chunks.
  const file = imageFile(MAX_RESOURCE_CHUNK_BYTES + 10);
  const progress: number[] = [];
  const pending = uploader.upload("m1", "s1", file, (f) => progress.push(f));

  // Awaiting the init frame is the real "hashing + announce done" signal.
  const transferId = await initSeen.promise;
  await allChunks.promise;
  const init = sent.find((f) => f.t === "resourceInit");
  const chunks = sent.filter((f) => f.t === "resourceChunk");
  expect(init).toMatchObject({
    t: "resourceInit",
    sessionId: "s1",
    mimeType: "image/png",
    size: MAX_RESOURCE_CHUNK_BYTES + 10,
    totalChunks: 2,
    sha256: await sha256File(file),
  });
  expect(chunks.map((c) => c.index)).toEqual([0, 1]);

  uploader.handleFrame({
    t: "resourceProgress",
    sessionId: "s1",
    transferId,
    received: 1,
  });
  uploader.handleFrame({
    t: "resourceReady",
    sessionId: "s1",
    transferId,
    resourceId: "res-42",
  });

  expect(await pending).toBe("res-42");
  expect(progress).toContain(0.5);
});

test("a large video never has more than the window of chunks unacknowledged", async () => {
  const total = UPLOAD_WINDOW_CHUNKS * 2 + 5;
  const size = (total - 1) * MAX_RESOURCE_CHUNK_BYTES + 100;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 13) % 251;
  const file = new File([bytes], "clip.mp4", { type: "video/mp4" });

  const chunks: ChunkFrame[] = [];
  let transferId = "";
  let acked = 0;
  let widest = 0;
  let stalled = Promise.withResolvers<void>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    if (frame.t === "resourceInit") transferId = frame.transferId;
    if (frame.t !== "resourceChunk") return true;
    chunks.push(frame);
    widest = Math.max(widest, chunks.length - acked);
    // The window is full, or everything went: the uploader waits on the host.
    if (
      chunks.length - acked === UPLOAD_WINDOW_CHUNKS ||
      chunks.length === total
    )
      stalled.resolve();
    return true;
  });
  const pending = uploader.upload("m1", "s1", file, () => {});

  while (chunks.length < total) {
    await stalled.promise;
    stalled = Promise.withResolvers<void>();
    // The host counts what it has; the next chunks go out only then.
    acked = chunks.length;
    uploader.handleFrame({
      t: "resourceProgress",
      sessionId: "s1",
      transferId,
      received: acked,
    });
  }
  uploader.handleFrame({
    t: "resourceReady",
    sessionId: "s1",
    transferId,
    resourceId: "video-1",
  });

  expect(await pending).toBe("video-1");
  expect(widest).toBe(UPLOAD_WINDOW_CHUNKS);
  expect(chunks.map((c) => c.index)).toEqual([...Array(total).keys()]);
  const joined = Buffer.concat(
    chunks.map((c) => Buffer.from(c.data, "base64")),
  );
  expect(joined.equals(Buffer.from(bytes))).toBe(true);
});

test("a resource error rejects the upload", async () => {
  const initSeen = Promise.withResolvers<string>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    if (frame.t === "resourceInit") initSeen.resolve(frame.transferId);
    return true;
  });
  const pending = uploader.upload("m1", "s1", imageFile(16), () => {});
  const transferId = await initSeen.promise;
  uploader.handleFrame({
    t: "resourceError",
    sessionId: "s1",
    transferId,
    code: "integrity",
  });
  await expect(pending).rejects.toThrow("integrity");
});

test("aborting an upload tells the host to drop it and rejects", async () => {
  const sent: DownlinkFrame[] = [];
  const initSeen = Promise.withResolvers<void>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    sent.push(frame);
    if (frame.t === "resourceInit") initSeen.resolve();
    return true;
  });
  const controller = new AbortController();
  const pending = uploader.upload(
    "m1",
    "s1",
    imageFile(16),
    () => {},
    controller.signal,
  );
  await initSeen.promise;
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
  expect(sent.at(-1)).toMatchObject({ t: "resourceAbort", sessionId: "s1" });
});

test("a file that is neither image nor video goes up as its own type, or as bytes when it has none", async () => {
  const sent: DownlinkFrame[] = [];
  const inits = Promise.withResolvers<void>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    sent.push(frame);
    if (sent.filter((f) => f.t === "resourceInit").length === 2)
      inits.resolve();
    return true;
  });
  const notes = new File([new Uint8Array(8)], "spec.pdf", {
    type: "application/pdf",
  });
  const blob = new File([new Uint8Array(8)], "data.bin");
  const stop = new AbortController();
  const uploads = [
    uploader.upload("m1", "s1", notes, () => {}, stop.signal),
    uploader.upload("m1", "s1", blob, () => {}, stop.signal),
  ];
  await inits.promise;
  expect(
    sent.flatMap((f) => (f.t === "resourceInit" ? [f.mimeType] : [])),
  ).toEqual(["application/pdf", "application/octet-stream"]);
  stop.abort();
  const settled = await Promise.allSettled(uploads);
  expect(settled.map((each) => each.status)).toEqual(["rejected", "rejected"]);
});

test("a file over 32 MiB is refused before any frame is sent", async () => {
  const sent: DownlinkFrame[] = [];
  const uploader = new AttachmentUploader((_machineId, frame) => {
    sent.push(frame);
    return true;
  });
  const file = new File([new Uint8Array(MAX_FILE_BYTES + 1)], "dump.zip", {
    type: "application/zip",
  });
  await expect(uploader.upload("m1", "s1", file, () => {})).rejects.toThrow(
    "too-large",
  );
  expect(sent).toEqual([]);
});

test("the size limit follows the type: a photo over 8 MiB is refused, a video is not", async () => {
  const sent: DownlinkFrame[] = [];
  const initSeen = Promise.withResolvers<void>();
  const uploader = new AttachmentUploader((_machineId, frame) => {
    sent.push(frame);
    if (frame.t === "resourceInit") initSeen.resolve();
    return true;
  });
  const bytes = new Uint8Array(MAX_RESOURCE_BYTES + 1);
  const photo = new File([bytes], "big.png", { type: "image/png" });
  await expect(uploader.upload("m1", "s1", photo, () => {})).rejects.toThrow(
    "too-large",
  );
  expect(sent).toEqual([]);

  expect(MAX_VIDEO_BYTES).toBeGreaterThan(bytes.length);
  const video = new File([bytes], "big.mp4", { type: "video/mp4" });
  const controller = new AbortController();
  const pending = uploader.upload(
    "m1",
    "s1",
    video,
    () => {},
    controller.signal,
  );
  await initSeen.promise;
  expect(sent[0]).toMatchObject({ t: "resourceInit", size: bytes.length });
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
});

test("a quiet upload sends again from the host's count, and fails and tells the host once the whole timeout passes with no answer", async () => {
  const clock = new ManualClock();
  const sink = recorder();
  const uploader = new AttachmentUploader(sink.send, {
    scheduler: clock,
    timeoutMs: 45_000,
  });
  const file = imageFile(MAX_RESOURCE_CHUNK_BYTES + 10);
  const pending = uploader.upload("m1", "s1", file, () => {});
  await sink.chunksReach(2);
  const transferId =
    sink.sent[0]?.t === "resourceInit" ? sink.sent[0].transferId : "";

  // The host counts chunk 0 just before a third of the timeout passes; the
  // wait starts over from its answer.
  clock.advance(14_999);
  uploader.handleFrame({
    t: "resourceProgress",
    sessionId: "s1",
    transferId,
    received: 1,
  });
  // A third of the timeout with no answer: chunk 1 or its count may be lost.
  clock.advance(15_000);
  await sink.chunksReach(3);
  clock.advance(15_000);
  await sink.chunksReach(4);
  expect(labels(sink.sent)).toEqual(["resourceInit", 0, 1, 1, 1]);
  // A deadline the answer had not moved would have ended the upload here.
  clock.advance(1);
  expect(sink.sent.some((f) => f.t === "resourceAbort")).toBe(false);

  clock.advance(14_999);
  expect(sink.sent.at(-1)).toEqual({
    t: "resourceAbort",
    sessionId: "s1",
    transferId,
  });
  await expect(pending).rejects.toThrow("timeout");
});

test("on a new link an upload sends again from the host's count, and the announcement while the host has counted nothing", async () => {
  const sink = recorder();
  const uploader = new AttachmentUploader(sink.send, {
    scheduler: new ManualClock(),
  });
  const file = imageFile(MAX_RESOURCE_CHUNK_BYTES * 2 + 10);
  const pending = uploader.upload("m1", "s1", file, () => {});
  await sink.chunksReach(3);
  const transferId =
    sink.sent[0]?.t === "resourceInit" ? sink.sent[0].transferId : "";

  // Another machine's link: not this upload's.
  uploader.resume("m2");
  expect(sink.sent).toHaveLength(4);
  // No count came before the link went: the announcement may be what was lost.
  uploader.resume("m1");
  await sink.chunksReach(6);
  uploader.handleFrame({
    t: "resourceProgress",
    sessionId: "s1",
    transferId,
    received: 2,
  });
  uploader.resume("m1");
  await sink.chunksReach(7);
  expect(labels(sink.sent)).toEqual([
    "resourceInit",
    0,
    1,
    2,
    "resourceInit",
    0,
    1,
    2,
    2,
  ]);

  uploader.handleFrame({
    t: "resourceReady",
    sessionId: "s1",
    transferId,
    resourceId: "res-7",
  });
  expect(await pending).toBe("res-7");
});
