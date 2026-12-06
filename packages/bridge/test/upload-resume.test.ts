import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DownlinkFrame,
  MAX_RESOURCE_CHUNK_BYTES,
  type Scheduler,
  type UplinkFrame,
} from "@omp-remote/protocol";
import {
  AttachmentUploader,
  UPLOAD_WINDOW_CHUNKS,
} from "../../../apps/web/src/core/resource-upload";
import { ResourceAssembler } from "../src/resource-assembler";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** Timers that never fire: here the phone sends again on a reconnect only. */
const noTimers: Scheduler = {
  setTimer: () => () => {},
  setInterval: () => () => {},
};

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from }, (_, i) => from + i);

/** A video of `chunks` upload chunks, the last one short. */
function video(chunks: number): { file: File; bytes: Uint8Array } {
  const size = (chunks - 1) * MAX_RESOURCE_CHUNK_BYTES + 1234;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 13) % 251;
  return { file: new File([bytes], "clip.mp4", { type: "video/mp4" }), bytes };
}

/**
 * The phone's uploader and the host's assembler, joined by a link the test
 * carries frame by frame. A drop loses what is on the wire and what either
 * side sends until the link is back, as a dead socket does.
 */
function link() {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-resume-"));
  roots.push(root);
  let up = true;
  const toHost: DownlinkFrame[] = [];
  const toPhone: UplinkFrame[] = [];
  /** Every frame the phone sent, delivered or lost. */
  const phoneSent: DownlinkFrame[] = [];
  /** Every chunk index the phone sent, delivered or lost. */
  const chunksSent: number[] = [];
  let waiter: { count: number; resolve: () => void } | undefined;
  const answer = (frame: UplinkFrame): void => {
    if (up) toPhone.push(frame);
  };
  const newHost = () =>
    new ResourceAssembler(
      {
        onProgress: (transferId, received) =>
          answer({
            t: "resourceProgress",
            sessionId: "s1",
            transferId,
            received,
          }),
        onReady: (transferId, resourceId) =>
          answer({
            t: "resourceReady",
            sessionId: "s1",
            transferId,
            resourceId,
          }),
        onError: (transferId, code) =>
          answer({ t: "resourceError", sessionId: "s1", transferId, code }),
      },
      { uploadRoot: root },
    );
  let host = newHost();
  const uploader = new AttachmentUploader(
    (_machineId, frame) => {
      phoneSent.push(frame);
      if (up) toHost.push(frame);
      if (frame.t === "resourceChunk") {
        chunksSent.push(frame.index);
        if (waiter && chunksSent.length >= waiter.count) waiter.resolve();
      }
      return true;
    },
    { scheduler: noTimers },
  );
  return {
    uploader,
    phoneSent,
    chunksSent,
    get host() {
      return host;
    },
    /** omp restarted: its new assembler never saw the transfer. */
    restartHost(): void {
      host = newHost();
    },
    drop(): void {
      up = false;
      toHost.length = 0;
      toPhone.length = 0;
    },
    restore(): void {
      up = true;
    },
    /** Resolves once the phone has sent `count` chunks in all. */
    async chunksSentReach(count: number): Promise<void> {
      if (chunksSent.length >= count) return;
      const reached = Promise.withResolvers<void>();
      waiter = { count, resolve: reached.resolve };
      await reached.promise;
      waiter = undefined;
    },
    /** Carry what the phone sent to the host, and let its file work finish. */
    async carryToHost(): Promise<void> {
      for (const frame of toHost.splice(0)) {
        if (frame.t === "resourceInit") host.init(frame);
        else if (frame.t === "resourceChunk") host.chunk(frame);
        else if (frame.t === "resourceAbort") host.abort(frame.transferId);
      }
      await host.idle();
    },
    /** Carry the host's first `count` answers to the phone. */
    carryToPhone(count = toPhone.length): void {
      for (const frame of toPhone.splice(0, count)) uploader.handleFrame(frame);
    },
  };
}

test("an upload cut by a dropped socket finishes after the reconnect, sending again only the chunks the host never counted", async () => {
  const total = UPLOAD_WINDOW_CHUNKS + 36;
  const { file, bytes } = video(total);
  const wire = link();
  const pending = wire.uploader.upload("m1", "s1", file, () => {});

  // The first window reaches the host, and its count reaches the phone.
  await wire.chunksSentReach(UPLOAD_WINDOW_CHUNKS);
  await wire.carryToHost();
  wire.carryToPhone();
  // The phone sends the rest into a socket that has just died.
  wire.drop();
  await wire.chunksSentReach(total);

  // A new socket, and the machine's channel is ready on it.
  wire.restore();
  wire.uploader.resume("m1");
  await wire.chunksSentReach(total + 36);
  await wire.carryToHost();
  wire.carryToPhone();

  const resourceId = await pending;
  expect(wire.chunksSent.slice(total)).toEqual(
    range(UPLOAD_WINDOW_CHUNKS, total),
  );
  expect(wire.phoneSent.filter((f) => f.t === "resourceInit")).toHaveLength(1);
  const resolved = wire.host.resolve([resourceId]);
  if (!resolved.ok) throw new Error("expected the video to resolve");
  const saved = resolved.resources[0];
  if (saved?.kind !== "video") throw new Error("expected a video");
  expect((await readFile(saved.path)).equals(Buffer.from(bytes))).toBe(true);
});

test("when the host's counts were lost, its answers to the repeated chunks move the phone on and nothing counts twice", async () => {
  const total = UPLOAD_WINDOW_CHUNKS + 36;
  const { file, bytes } = video(total);
  const wire = link();
  const pending = wire.uploader.upload("m1", "s1", file, () => {});

  await wire.chunksSentReach(UPLOAD_WINDOW_CHUNKS);
  await wire.carryToHost(); // the host holds chunks 0 to 63
  wire.carryToPhone(10); // only its first ten counts reach the phone
  wire.drop(); // the other counts and the chunks sent next are lost
  await wire.chunksSentReach(UPLOAD_WINDOW_CHUNKS + 10);

  wire.restore();
  wire.uploader.resume("m1");
  // From the count it heard, a window's worth: 10 to 73.
  await wire.chunksSentReach(2 * UPLOAD_WINDOW_CHUNKS + 10);
  expect(wire.chunksSent.slice(UPLOAD_WINDOW_CHUNKS + 10)).toEqual(
    range(10, UPLOAD_WINDOW_CHUNKS + 10),
  );
  // The host answers its repeats with what it holds, so the phone goes on
  // past them to the chunks it never had.
  await wire.carryToHost();
  wire.carryToPhone();
  await wire.chunksSentReach(2 * UPLOAD_WINDOW_CHUNKS + 36);
  expect(wire.chunksSent.slice(2 * UPLOAD_WINDOW_CHUNKS + 10)).toEqual(
    range(UPLOAD_WINDOW_CHUNKS + 10, total),
  );
  await wire.carryToHost();
  wire.carryToPhone();

  const resourceId = await pending;
  const resolved = wire.host.resolve([resourceId]);
  if (!resolved.ok) throw new Error("expected the video to resolve");
  const saved = resolved.resources[0];
  if (saved?.kind !== "video") throw new Error("expected a video");
  expect((await readFile(saved.path)).equals(Buffer.from(bytes))).toBe(true);
});

test("a host that lost the transfer answers the resent chunks with expired, and the upload fails at once", async () => {
  const total = UPLOAD_WINDOW_CHUNKS + 36;
  const { file } = video(total);
  const wire = link();
  const pending = wire.uploader.upload("m1", "s1", file, () => {});

  await wire.chunksSentReach(UPLOAD_WINDOW_CHUNKS);
  await wire.carryToHost();
  wire.carryToPhone(1);
  wire.drop();
  await wire.chunksSentReach(UPLOAD_WINDOW_CHUNKS + 1);

  // omp restarted while the link was down.
  wire.restartHost();
  wire.restore();
  wire.uploader.resume("m1");
  await wire.chunksSentReach(2 * UPLOAD_WINDOW_CHUNKS + 1);
  await wire.carryToHost();
  wire.carryToPhone();

  await expect(pending).rejects.toThrow("expired");
  // It stopped sending: no chunk went after the window it resent.
  expect(wire.chunksSent).toHaveLength(2 * UPLOAD_WINDOW_CHUNKS + 1);
});
