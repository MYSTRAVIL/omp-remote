/**
 * A clock a test moves by hand, handed to the app as `ControlHandlers`'
 * `schedule` and `now` (and so to Hardpoint `delayed()`): nothing waits on
 * real time, and a test asserts an indicator just before and at its delay or
 * hold.
 */
export class ManualClock {
  #now = 0;
  readonly #timers = new Set<{ at: number; run: () => void }>();

  /** The time now, in milliseconds since the clock was made. */
  readonly now = (): number => this.#now;

  /** Run `run` once `ms` have passed on this clock; the result cancels it. */
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.#now + ms, run };
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  };

  /** Move the clock on by `ms`, running each timer that falls due, in order
   *  (a timer set by one that runs is run too when it falls due in time). */
  advance(ms: number): void {
    const until = this.#now + ms;
    for (;;) {
      let next: { at: number; run: () => void } | undefined;
      for (const timer of this.#timers)
        if (timer.at <= until && (next === undefined || timer.at < next.at))
          next = timer;
      if (next === undefined) break;
      this.#timers.delete(next);
      this.#now = next.at;
      next.run();
    }
    this.#now = until;
  }
}
