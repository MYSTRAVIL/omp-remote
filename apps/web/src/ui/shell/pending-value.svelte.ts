import {
  type PendingClock,
  type PendingSchedule,
  delayed,
} from "@mystravil/hardpoint";

/** The clock a pending indicator runs on (`ControlHandlers.schedule` and `now`). */
export interface PendingTiming {
  readonly schedule: PendingSchedule | undefined;
  readonly now: PendingClock | undefined;
}

/**
 * What to say while something loads, shown by the rule "pending is not
 * empty": `wait` returns the pending line while the source has not answered
 * and undefined once it has. `current` is that line only after the wait has
 * lasted Hardpoint's skeleton delay, so an answer that lands sooner never
 * flashes it, and it keeps the last line for the skeleton hold after the
 * answer, so a line that did show never flickers away. Undefined meanwhile:
 * the caller draws nothing, never an empty or "none" state. Call it while a
 * component initialises, as `delayed` does.
 */
export function pendingValue<T>(
  wait: () => T | undefined,
  { schedule, now }: PendingTiming,
): { readonly current: T | undefined } {
  const shown = delayed(() => wait() !== undefined, { schedule, now });
  /** The line the wait last had, which the hold keeps on screen. */
  let last = $state.raw<T | undefined>(undefined);
  $effect.pre(() => {
    const line = wait();
    if (line !== undefined) last = line;
  });
  return {
    get current() {
      return shown.current ? (wait() ?? last) : undefined;
    },
  };
}
