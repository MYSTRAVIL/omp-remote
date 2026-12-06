import type { Scheduler } from "@omp-remote/protocol";

/** Intervals run only when the test ticks them; their periods are kept. */
export class ManualScheduler implements Scheduler {
  readonly intervals = new Map<() => void, number>();
  setTimer(): () => void {
    throw new Error("this scheduler runs intervals only");
  }
  setInterval(fn: () => void, ms: number): () => void {
    this.intervals.set(fn, ms);
    return () => {
      this.intervals.delete(fn);
    };
  }
  tick(): void {
    for (const fn of this.intervals.keys()) fn();
  }
}
