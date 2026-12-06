import type { Scheduler } from "@omp-remote/protocol";

/** Timers that run only when the test fires them. */
export function fakeTimers() {
  const pending = new Set<{ fn: () => void; ms: number }>();
  const scheduler: Scheduler = {
    setTimer(fn, ms) {
      const timer = { fn, ms };
      pending.add(timer);
      return () => void pending.delete(timer);
    },
    setInterval() {
      throw new Error("the relay sets no intervals");
    },
  };
  return {
    scheduler,
    /** The delays of the timers still due. */
    get pending() {
      return [...pending].map((timer) => timer.ms);
    },
    /** Run every timer still due. */
    fire() {
      const due = [...pending];
      pending.clear();
      for (const timer of due) timer.fn();
    },
  };
}
