const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Relative times only, in English like the copy around them. Absolute dates
// and times go through Hardpoint's `formatDateTime` (`ui/date-time.ts`).
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** How long before `now` a moment was: "just now", "5 minutes ago", "yesterday". */
export function timeAgo(then: number, now: number): string {
  // A clock set back since then reads as the moment itself, never the future.
  const elapsed = Math.max(0, now - then);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR)
    return relative.format(-Math.floor(elapsed / MINUTE), "minute");
  if (elapsed < DAY)
    return relative.format(-Math.floor(elapsed / HOUR), "hour");
  const days = Math.floor(elapsed / DAY);
  if (days < 7) return relative.format(-days, "day");
  if (days < 30) return relative.format(-Math.floor(days / 7), "week");
  if (days < 365) return relative.format(-Math.floor(days / 30), "month");
  return relative.format(-Math.floor(days / 365), "year");
}
