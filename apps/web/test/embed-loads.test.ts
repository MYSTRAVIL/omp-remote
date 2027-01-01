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
    if (frame.t !== "embedFetch") return false;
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
  loads.hold(REF);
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
  loads.hold(REF);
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
  loads.hold(REF);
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
  loads.hold(REF);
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
    const passed = loads.hold(ref);
    loads.open(ref);
    serve();
    passed();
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

test("only files on screen load, a few windows at a time, and one left half way goes on when it shows again", async () => {
  const file = bytes(2 * WINDOW);
  const { loads, serve, queue } = linked(file);
  const refs = Array.from({ length: 6 }, (_, n) => ({ ...REF, file: `${n}` }));
  const [first, , , , fifth] = refs;
  if (!first || !fifth) throw new Error("refs");
  const names = () => queue.map((frame) => frame.file);
  // The reader goes through a set: each picture shows for a moment.
  const passed = refs.map((ref) => {
    const release = loads.hold(ref);
    loads.open(ref);
    return release;
  });
  expect(names()).toEqual(["0", "1", "2"]);
  passed.forEach((release, n) => n !== 4 && release());
  serve(3);
  // The first window of each came; nothing but the picture shown goes on.
  expect(names()).toEqual(["4"]);
  serve();
  expect(loads.get(fifth)?.status).toBe("ready");
  expect(loads.get(first)).toEqual({
    status: "loading",
    received: WINDOW,
    size: file.length,
  });
  loads.resume(new Set(["s1"]));
  expect(queue).toEqual([]);
  loads.hold(first);
  serve();
  expect(loads.get(first)?.status).toBe("ready");
});

test("a set is failed by its own answer, not by one about a picture another device asked for", () => {
  const { loads } = linked(bytes(1));
  const set = { sessionId: "s1", msgId: "m1", src: "looks/*" };
  loads.openSet(set);
  const error = { t: "embedError", ...set, part: 0, code: "missing" } as const;
  loads.take({ ...error, file: "looks/a.png" });
  expect(loads.getSet(set)).toEqual({ status: "loading" });
  loads.take(error);
  expect(loads.getSet(set)).toEqual({ status: "failed", code: "missing" });
});
