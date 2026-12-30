import { expect, test } from "bun:test";
import {
  EMBED_WINDOW_CHUNKS,
  type EmbedDataFrame,
  type EmbedFetchFrame,
  MAX_RESOURCE_CHUNK_BYTES,
} from "@omp-remote/protocol";
import { toBase64 } from "../src/core/base64";
import { EmbedLoads, type EmbedRef } from "../src/core/embed-loads";

const REF: EmbedRef = {
  sessionId: "s1",
  msgId: "m1",
  src: "clip.mp4",
  part: 0,
};
const WINDOW = EMBED_WINDOW_CHUNKS * MAX_RESOURCE_CHUNK_BYTES;

/** A host with `file`, answering as the agent does, and the phone's side. */
function linked(file: Uint8Array) {
  const asked: number[] = [];
  const state = { file, online: true };
  const loads = new EmbedLoads();
  const answer = ({ t: _t, offset, ...ref }: EmbedFetchFrame): void => {
    const end = Math.min(offset + WINDOW, state.file.length);
    for (let at = offset; at < end; at += MAX_RESOURCE_CHUNK_BYTES)
      loads.take({
        t: "embedData",
        ...ref,
        mimeType: "video/mp4",
        size: state.file.length,
        offset: at,
        data: toBase64(
          state.file.subarray(at, Math.min(at + MAX_RESOURCE_CHUNK_BYTES, end)),
        ),
      });
  };
  const queue: EmbedFetchFrame[] = [];
  loads.connect((frame) => {
    asked.push(frame.offset);
    if (state.online) queue.push(frame);
    return state.online;
  });
  /** Answers the next `n` fetches. */
  const serve = (n = Number.POSITIVE_INFINITY): void => {
    for (let i = 0; i < n; i++) {
      const frame = queue.shift();
      if (!frame) return;
      answer(frame);
    }
  };
  return { loads, asked, serve, state, queue };
}

const bytes = (length: number, seed = 0): Uint8Array =>
  new Uint8Array(length).map((_, n) => (n + seed) % 251);

test("a file is asked for window by window and joins whole", async () => {
  const file = bytes(2 * WINDOW + 7);
  const { loads, asked, serve } = linked(file);
  let changes = 0;
  loads.subscribe(() => changes++);
  loads.open(REF);
  loads.open(REF);
  expect(loads.get(REF)).toEqual({ status: "loading", received: 0, size: 0 });
  serve(1);
  expect(loads.get(REF)).toEqual({
    status: "loading",
    received: WINDOW,
    size: file.length,
  });
  serve();
  expect(asked).toEqual([0, WINDOW, 2 * WINDOW]);
  const load = loads.get(REF);
  if (load?.status !== "ready") throw new Error("not ready");
  expect(Bun.hash(await load.blob.arrayBuffer())).toBe(Bun.hash(file));
  expect(load.blob.type).toBe("video/mp4");
  expect(changes).toBeGreaterThan(2);
});

test("a new link goes on where the file stopped, and a window that comes twice counts once", async () => {
  const file = bytes(WINDOW + 5);
  const { loads, asked, serve, state, queue } = linked(file);
  state.online = false;
  loads.open(REF);
  state.online = true;
  loads.resume(new Set(["other"]));
  expect(asked).toEqual([0]);
  loads.resume(new Set(["s1"]));
  loads.resume(new Set(["s1"]));
  expect(queue).toHaveLength(2);
  serve();
  const load = loads.get(REF);
  if (load?.status !== "ready") throw new Error("not ready");
  expect(Bun.hash(await load.blob.arrayBuffer())).toBe(Bun.hash(file));
});

test("a file that changes on the host starts over", async () => {
  const { loads, serve, state } = linked(bytes(WINDOW + 5));
  loads.open(REF);
  serve(1);
  state.file = bytes(WINDOW + 9, 3);
  serve();
  const load = loads.get(REF);
  if (load?.status !== "ready") throw new Error("not ready");
  expect(Bun.hash(await load.blob.arrayBuffer())).toBe(Bun.hash(state.file));
});

test("a failure can be tried again, and an answer nobody waits for is ignored", () => {
  const { loads, asked } = linked(bytes(1));
  const stray: EmbedDataFrame = {
    t: "embedData",
    ...REF,
    mimeType: "video/mp4",
    size: 1,
    offset: 0,
    data: "AA==",
  };
  loads.take(stray);
  expect(loads.get(REF)).toBeUndefined();
  loads.open(REF);
  loads.take({ t: "embedError", ...REF, code: "noFfmpeg" });
  expect(loads.get(REF)).toEqual({ status: "failed", code: "noFfmpeg" });
  loads.open(REF);
  expect(asked).toEqual([0, 0]);
});

test("files no card shows are let go over the budget, the one asked for first", () => {
  const { loads, serve } = linked(bytes(30 * 1024 * 1024));
  const refs = ["a.mp4", "b.mp4", "c.mp4"].map((src) => ({ ...REF, src }));
  const [a, b, c] = refs;
  if (!a || !b || !c) throw new Error("refs");
  const release = loads.hold(a);
  for (const ref of refs) {
    loads.open(ref);
    serve();
  }
  // `a` is on screen.
  expect(refs.map((ref) => loads.get(ref)?.status)).toEqual([
    "ready",
    "ready",
    "ready",
  ]);
  release();
  expect(refs.map((ref) => loads.get(ref)?.status)).toEqual([
    undefined,
    "ready",
    "ready",
  ]);
});
