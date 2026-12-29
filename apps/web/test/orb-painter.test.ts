/// <reference lib="dom" />
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Activity } from "../src/core/omp-orbs";
import { HOLD_MS, OrbPainter } from "../src/ui/conversation/orb-painter";
import { unregisterDom } from "./fixtures/dom";
import { ManualClock } from "./fixtures/manual-clock";

beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);

const MORPH_MS = 380;

/** The frames asked for, run by hand. */
let frames: Map<number, () => void>;
let real: Pick<
  typeof globalThis,
  "requestAnimationFrame" | "cancelAnimationFrame"
>;
beforeEach(() => {
  frames = new Map();
  let id = 0;
  real = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.requestAnimationFrame = (run) => {
    id += 1;
    frames.set(id, () => run(0));
    return id;
  };
  globalThis.cancelAnimationFrame = (frame) => void frames.delete(frame);
});
afterEach(() => Object.assign(globalThis, real));

function frame(): void {
  const due = [...frames.values()];
  frames.clear();
  for (const run of due) run();
}

function orb() {
  const clock = new ManualClock();
  const drawn: (Activity | null)[] = [];
  const painter = new OrbPainter(document.createElement("canvas"), {
    size: 20,
    transitionMs: MORPH_MS,
    ondrawn: (state) => drawn.push(state),
    schedule: clock.schedule,
    now: clock.now,
  });
  return { clock, drawn, painter };
}

test("a state shows for the hold at least; of those that come meanwhile only the newest follows", () => {
  const { clock, drawn, painter } = orb();
  painter.setState("thinking");
  clock.advance(100);
  painter.setState("searching");
  clock.advance(100);
  painter.setState("running");
  clock.advance(HOLD_MS - 201);
  expect(drawn).toEqual(["thinking"]);
  clock.advance(1);
  expect(drawn).toEqual(["thinking", "running"]);

  // One that has shown long enough gives way at once.
  clock.advance(HOLD_MS);
  painter.setState("composing");
  expect(drawn).toEqual(["thinking", "running", "composing"]);

  // Back before the hold is over: nothing changed.
  painter.setState("running");
  painter.setState("composing");
  clock.advance(5 * HOLD_MS);
  expect(drawn).toEqual(["thinking", "running", "composing"]);
  painter.dispose();
});

test("what holds the session up shows at once, and drops the state that waited", () => {
  for (const state of ["question", "approval", "paused"] as const) {
    const { clock, drawn, painter } = orb();
    painter.setState("thinking");
    painter.setState("running");
    painter.setState(state);
    expect(drawn).toEqual(["thinking", state]);
    clock.advance(5 * HOLD_MS);
    expect(drawn).toEqual(["thinking", state]);
    painter.dispose();
  }
});

test("an orb fades out at once, and one that comes back does not wait", () => {
  const { clock, drawn, painter } = orb();
  painter.setState("thinking");
  painter.setState("running");
  painter.setState(null);
  clock.advance(MORPH_MS);
  frame();
  expect(drawn).toEqual(["thinking", null]);
  expect(frames.size).toBe(0);
  painter.setState("searching");
  expect(drawn).toEqual(["thinking", null, "searching"]);
  painter.dispose();
});

test("a disposed orb takes the waiting state and its frame along", () => {
  const { clock, drawn, painter } = orb();
  painter.setState("thinking");
  painter.setState("running");
  expect(frames.size).toBe(1);
  painter.dispose();
  expect(frames.size).toBe(0);
  clock.advance(HOLD_MS);
  expect(drawn).toEqual(["thinking"]);
});

test("a state that holds still asks for no frame after its morph; a moving one goes on", () => {
  const { clock, painter } = orb();
  painter.setState("running");
  clock.advance(HOLD_MS);
  frame();
  expect(frames.size).toBe(1);

  painter.setState("paused");
  clock.advance(MORPH_MS - 1);
  frame();
  expect(frames.size).toBe(1);
  clock.advance(1);
  frame();
  expect(frames.size).toBe(0);

  clock.advance(HOLD_MS);
  painter.setState("running");
  expect(frames.size).toBe(1);
  painter.dispose();
});
