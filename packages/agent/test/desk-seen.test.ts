import { expect, test } from "bun:test";
import type { Scheduler } from "@omp-remote/protocol";
import { DeskSeen, type DeskWait } from "../src/desk-seen";

/** The re-check runs only when the test says so. */
class ManualScheduler implements Scheduler {
  readonly #ticks = new Set<() => void>();
  setTimer(): () => void {
    throw new Error("the desk rule sets no one-shot timer");
  }
  setInterval(fn: () => void): () => void {
    this.#ticks.add(fn);
    return () => {
      this.#ticks.delete(fn);
    };
  }
  get running(): number {
    return this.#ticks.size;
  }
  tick(): void {
    for (const fn of [...this.#ticks]) fn();
  }
}

/** A desk whose clock and last input are the test's. `inputAt: null` is a
 *  machine that cannot tell its idle time. */
function harness(inputAt: number | null = 0) {
  const waits = new Map<string, DeskWait>();
  const seen: [string, DeskWait][] = [];
  const scheduler = new ManualScheduler();
  let now = 1_000;
  let lastInput = inputAt;
  const desk = new DeskSeen({
    wait: (sessionId) => waits.get(sessionId),
    seen: (sessionId, wait) => seen.push([sessionId, wait]),
    idleMs: () => (lastInput === null ? null : now - lastInput),
    now: () => now,
    scheduler,
  });
  return {
    desk,
    scheduler,
    seen,
    /** The session begins to wait (or stops, without a wait). */
    wait(sessionId: string, wait?: DeskWait): void {
      if (wait) waits.set(sessionId, wait);
      else waits.delete(sessionId);
      desk.changed(sessionId);
    },
    /** The user touches the keyboard or mouse at `at`. */
    input(at: number): void {
      now = at;
      lastInput = at;
    },
  };
}

const first: DeskWait = { key: "1", at: 1_000, since: 1_000 };
const second: DeskWait = { key: "2", at: 3_000, since: 3_000 };

test("a wait that begins in the focused terminal is seen at the user's next input, once", () => {
  const h = harness(900);
  h.desk.focus("s1", true);
  h.wait("s1", first);
  // Their last input came before it: they may have just left.
  h.scheduler.tick();
  expect(h.seen).toEqual([]);
  h.input(1_500);
  h.scheduler.tick();
  h.scheduler.tick();
  expect(h.seen).toEqual([["s1", first]]);
  expect(h.scheduler.running).toBe(0);
});

test("a user who leaves just before the session settles never sees its wait, however long its terminal stays in front", () => {
  const h = harness(999);
  h.desk.focus("s1", true);
  h.wait("s1", first);
  for (let tick = 0; tick < 3; tick++) h.scheduler.tick();
  expect(h.seen).toEqual([]);
  expect(h.scheduler.running).toBe(1);
});

test("a wait in an unfocused terminal is seen when the user switches to it, and the next wait is seen anew", () => {
  const h = harness(900);
  h.desk.focus("s1", false);
  h.wait("s1", first);
  // Input elsewhere on the machine shows it to nobody.
  h.input(1_500);
  h.scheduler.tick();
  expect(h.seen).toEqual([]);
  h.input(2_000);
  h.desk.focus("s1", true);
  expect(h.seen).toEqual([["s1", first]]);
  h.wait("s1", second);
  expect(h.seen).toEqual([["s1", first]]);
  h.input(3_500);
  h.scheduler.tick();
  expect(h.seen).toEqual([
    ["s1", first],
    ["s1", second],
  ]);
});

test("a session whose terminal never reported its focus is never seen at the desk, but one seen in the app is", () => {
  const h = harness(900);
  h.wait("s1", first);
  h.input(2_000);
  expect(h.seen).toEqual([]);
  expect(h.scheduler.running).toBe(0);
  h.desk.seenElsewhere("s1");
  h.desk.seenElsewhere("s1");
  expect(h.seen).toEqual([["s1", first]]);
});

test("the re-check stops once the wait ends or the terminal loses the focus", () => {
  for (const end of ["answered", "blurred", "closed"] as const) {
    const h = harness(900);
    h.desk.focus("s1", true);
    h.wait("s1", first);
    expect(h.scheduler.running).toBe(1);
    if (end === "answered") h.wait("s1");
    else if (end === "blurred") h.desk.focus("s1", false);
    else h.desk.forget("s1");
    expect(h.scheduler.running).toBe(0);
  }
});

test("with the idle time unknown, only a switch to the terminal counts, not a focus stated again", () => {
  const h = harness(null);
  // A bridge reconnecting states the focus it has.
  h.desk.focus("s1", true);
  h.wait("s1", first);
  h.desk.focus("s1", true);
  expect(h.seen).toEqual([]);
  h.desk.focus("s1", false);
  h.desk.focus("s1", true);
  expect(h.seen).toEqual([["s1", first]]);
});
