// Absolute dates and times: every one the app shows goes through Hardpoint's
// `formatDateTime` with the format chosen in Settings > Appearance. Relative
// times ("5 minutes ago") stay in core/time-format.
import { type DateTimePreference, formatDateTime } from "@mystravil/hardpoint";
import type { AppearancePreferences } from "../core/appearance-preferences";
import { tracker } from "./tracker.svelte";

/**
 * Settings > Appearance > Date and time, read so that Svelte redraws the
 * reader on a change: call the returned function in a `$derived` or the
 * template. Handlers with no appearance preferences (tests) read `system`.
 */
export function timeFormatReader(
  appearance: AppearancePreferences | undefined,
): () => DateTimePreference {
  if (appearance === undefined) return () => "system";
  const track = tracker(appearance);
  return () => {
    track();
    return appearance.timeFormat;
  };
}

/** A message's host time as its `<time>` draws it. */
export interface MessageTimeText {
  /** The `datetime` attribute. */
  iso: string;
  /** The tooltip: the whole moment, with its year. */
  title: string;
  /** The clock time on the day of `now`, else the date and the time. */
  text: string;
}

export function messageTime(
  at: number,
  preference: DateTimePreference,
  now: number,
): MessageTimeText {
  const date = new Date(at);
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  return {
    iso: date.toISOString(),
    title: formatDateTime(date, { preference, shape: "full", now }),
    text: formatDateTime(date, {
      preference,
      shape: sameDay ? "time" : "datetime",
      now,
    }),
  };
}
