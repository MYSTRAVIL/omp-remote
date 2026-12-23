import { expect, test } from "bun:test";
import { FrameDecoder, encodeFrame } from "../src/index";
import type { Frame, FrameRejection } from "../src/index";

function decoder() {
  const rejected: FrameRejection[] = [];
  return { dec: new FrameDecoder((r) => rejected.push(r)), rejected };
}

test("round-trips a hello frame", () => {
  const frame: Frame = {
    t: "hello",
    token: "tok",
    session: {
      id: "s1",
      cwd: "/x/proj",
      project: "proj",
      model: "m",
      title: "t",
      pid: 1,
      startedAt: 0,
    },
  };
  const { dec } = decoder();
  expect(dec.push(encodeFrame(frame))).toEqual([frame]);
});

test("reassembles a frame split across chunks", () => {
  const frame: Frame = { t: "interrupt", sessionId: "s1" };
  const wire = encodeFrame(frame);
  const { dec } = decoder();
  expect(dec.push(wire.slice(0, 5))).toEqual([]);
  expect(dec.push(wire.slice(5))).toEqual([frame]);
});

test("emits two frames from one chunk", () => {
  const a: Frame = { t: "interrupt", sessionId: "s1" };
  const b: Frame = { t: "bye", sessionId: "s1" };
  const { dec } = decoder();
  expect(dec.push(encodeFrame(a) + encodeFrame(b))).toEqual([a, b]);
});

test("a line over the limit is reported once and ends the decoding; the frames before it come out, and a line of just the limit is taken", () => {
  const bye: Frame = { t: "bye", sessionId: "s1" };
  const wire = encodeFrame(bye);
  const rejected: FrameRejection[] = [];
  // Without its newline, the frame is exactly as long as the limit.
  const dec = new FrameDecoder((r) => rejected.push(r), wire.length - 1);
  expect(dec.push(wire.slice(0, 5))).toEqual([]);
  expect(dec.push(wire.slice(5) + wire + "x".repeat(10))).toEqual([bye, bye]);
  expect(rejected).toEqual([]);

  // The unended line grows chunk by chunk; its end no longer matters.
  expect(dec.push("x".repeat(wire.length - 11))).toEqual([]);
  expect(rejected).toEqual([]);
  expect(dec.push("x")).toEqual([]);
  expect(rejected).toEqual([{ code: "line-too-long" }]);
  expect(dec.push(`x\n${wire}`)).toEqual([]);
  expect(rejected).toHaveLength(1);
});

test("a line that is no frame is skipped and reported by field, never by value", () => {
  const { dec, rejected } = decoder();
  const bye: Frame = { t: "bye", sessionId: "s1" };
  const long = {
    t: "commands",
    sessionId: "s1",
    commands: [{ name: "x".repeat(300), source: "skill" }],
  };
  const lines = [
    JSON.stringify(long),
    "not json",
    JSON.stringify({ t: "newer" }),
    JSON.stringify(bye),
  ];
  expect(dec.push(`${lines.join("\n")}\n`)).toEqual([bye]);
  expect(rejected).toEqual([
    {
      code: "invalid-frame",
      type: "commands",
      problem: "commands.0.name too_big",
    },
    { code: "invalid-json" },
    { code: "invalid-frame", type: "newer" },
  ]);
});
