import { expect, test } from "bun:test";
import type { DateTimePreference } from "@mystravil/hardpoint";
import { messageTime } from "../src/ui/date-time";

// Local times, so the expectations hold in any time zone.
const AT = new Date(2026, 10, 27, 14, 5).getTime();
const SAME_DAY = new Date(2026, 10, 27, 18, 30).getTime();
const LATER_THIS_YEAR = new Date(2026, 11, 1, 9, 0).getTime();
const NEXT_YEAR = new Date(2027, 0, 2, 9, 0).getTime();

/** What a message's time reads with each fixed format: on its own day, on a
 *  later day of its year, in a later year, and its tooltip. */
const FIXED: readonly [DateTimePreference, string, string, string, string][] = [
  [
    "day-first",
    "14:05",
    "27 Nov, 14:05",
    "27 Nov 2026, 14:05",
    "27 Nov 2026, 14:05",
  ],
  ["numeric", "14:05", "27.11. 14:05", "27.11.2026 14:05", "27.11.2026 14:05"],
  ["iso", "14:05", "2026-11-27 14:05", "2026-11-27 14:05", "2026-11-27 14:05"],
];

for (const [preference, sameDay, laterThisYear, nextYear, tooltip] of FIXED) {
  test(`${preference}: the clock time on its own day, then the date; the year only from another year; the tooltip always whole`, () => {
    expect(messageTime(AT, preference, SAME_DAY)).toEqual({
      iso: new Date(AT).toISOString(),
      title: tooltip,
      text: sameDay,
    });
    expect(messageTime(AT, preference, LATER_THIS_YEAR).text).toBe(
      laterThisYear,
    );
    expect(messageTime(AT, preference, NEXT_YEAR).text).toBe(nextYear);
  });
}

test("system reads as the app did before the choice, in this browser's language", () => {
  // The app's formatters before the setting existed, for its own day and a later one.
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const dated = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  expect(messageTime(AT, "system", SAME_DAY).text).toBe(clock.format(AT));
  expect(messageTime(AT, "system", LATER_THIS_YEAR).text).toBe(
    dated.format(AT),
  );
  // New with the setting: another year's date and every tooltip carry the year.
  expect(messageTime(AT, "system", NEXT_YEAR).text).toContain("2026");
  expect(messageTime(AT, "system", SAME_DAY).title).toContain("2026");
});

test("the day turns at local midnight: a minute before it is another day's date", () => {
  const lateEvening = new Date(2026, 10, 27, 23, 59).getTime();
  const pastMidnight = new Date(2026, 10, 28, 0, 1).getTime();
  expect(messageTime(lateEvening, "day-first", pastMidnight).text).toBe(
    "27 Nov, 23:59",
  );
  expect(messageTime(pastMidnight, "day-first", pastMidnight).text).toBe(
    "00:01",
  );
});
