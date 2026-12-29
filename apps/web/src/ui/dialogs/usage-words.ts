import type { MeterTone } from "@mystravil/hardpoint";
import type { Meter } from "@mystravil/omp-usage";

// How Usage writes the figures of `viewUsage`. The figures, names and
// verdicts themselves are the package's.

/** The mark for a saved reset, on its row and on a limit one would empty. */
export const RESET_MARK = "\u21ba";

const TONES: Record<Meter["tone"], MeterTone | undefined> = {
  normal: undefined,
  warn: "warn",
  full: "danger",
};

/** The meter's colour; undefined is Hardpoint's neutral one. */
export const toneOf = (meter: Meter): MeterTone | undefined =>
  TONES[meter.tone];

/** The percent, or a dash once the limit has reset and no new reading came. */
export const percentOf = (meter: Meter): string =>
  meter.resetDue ? "\u2013" : `${meter.percent}%`;

/** An account row's value: the percent and its pace in points, "38% −20".
 *  Meter has one text for both, so figure spaces, as wide as a digit, line
 *  them up over `rows`. */
export function rowValue(meter: Meter, rows: readonly Meter[]): string {
  const width = Math.max(...rows.map((row) => row.pacePoints?.length ?? 0));
  if (width === 0) return percentOf(meter);
  const points = (meter.pacePoints ?? "").padStart(width, "\u2007");
  return `${percentOf(meter)}\u2007${points}`;
}

/** Whether to point at the saved reset: only where the limit gets tight. */
export const showsReset = (meter: Meter): boolean =>
  meter.canReset && meter.tone !== "normal";

/** The value as a screen reader says it: the marks and colours in words. */
export function spokenValue(
  meter: Meter,
  words: string | undefined,
  inUse = false,
): string {
  return [
    meter.resetDue ? "unknown" : `${meter.percent}%`,
    words,
    showsReset(meter) ? "a saved reset can empty it" : undefined,
    inUse ? "in use" : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
}

/** When a limit resets: the countdown and the clock time, or what stands in
 *  for them on an old reading. */
export interface ResetTimes {
  in: string;
  at?: string;
  /** `in` is a countdown, not "40m old" or "reset due". */
  counts: boolean;
}

export function resetTimes(
  meter: Meter,
  clock: (at: number) => string,
  age: string | undefined,
): ResetTimes | undefined {
  if (meter.stale)
    return age === undefined ? undefined : { in: `${age} old`, counts: false };
  if (meter.resetsIn === undefined) return undefined;
  // A total whose accounts have all reset has no reset time of its own.
  if (meter.resetDue || meter.resetsAt === undefined)
    return { in: meter.resetsIn, counts: false };
  return {
    in: meter.resetsIn,
    at: clock(meter.resetsAt),
    counts: true,
  };
}
