/// <reference lib="dom" />
/** The orbs' colours in this app's theme, from Hardpoint's tokens. */
import type { Activity } from "../../core/omp-orbs";
import { themeChanges } from "../theme-changes";

/** The tokens of each tone: its middle ink, and its strongest. */
const TONES = {
  plain: ["--muted", "--text"],
  muted: ["--border", "--muted"],
  question: ["--warn", "--warn"],
  approval: ["--danger", "--danger"],
} as const;
type Tone = keyof typeof TONES;

/** An orb that needs the user has the colour its row or card has; one that
 *  does nothing steps back. */
export function orbTone(activity: Activity): Tone {
  switch (activity) {
    case "question":
    case "approval":
      return activity;
    case "paused":
    case "idle":
      return "muted";
    default:
      return "plain";
  }
}

/** Each tone's inks as CSS colours, from the faintest to the strongest. */
export type OrbInks = Readonly<Record<Tone, readonly string[]>>;

const STEPS = 32;
/** Where on the way to the strongest ink the middle one stands. */
const MIDDLE = 0.68;
/** How much of the middle ink the faintest one has, over the ground. */
const FAINTEST = 0.3;

type Rgb = readonly [number, number, number];

function mix(from: Rgb, to: Rgb, share: number): Rgb {
  const at = (i: 0 | 1 | 2): number => from[i] + (to[i] - from[i]) * share;
  return [at(0), at(1), at(2)];
}

function ramp(ground: Rgb, middle: Rgb, strongest: Rgb): string[] {
  const faintest = mix(ground, middle, FAINTEST);
  return Array.from({ length: STEPS }, (_, i) => {
    const at = i / (STEPS - 1);
    const ink =
      at < MIDDLE
        ? mix(faintest, middle, at / MIDDLE)
        : mix(middle, strongest, (at - MIDDLE) / (1 - MIDDLE));
    return `rgb(${ink.map(Math.round).join()})`;
  });
}

/** The inks now; an effect that reads them runs again on a theme change. */
export function orbInks(): OrbInks {
  themeChanges();
  const style = getComputedStyle(document.documentElement);
  // Hardpoint writes its colours as `#rrggbb`.
  const token = (name: string): Rgb => {
    const hex = Number.parseInt(
      style.getPropertyValue(name).trim().slice(1),
      16,
    );
    return [hex >> 16, (hex >> 8) & 255, hex & 255];
  };
  const ground = token("--canvas");
  const inks = ([middle, strongest]: (typeof TONES)[Tone]): string[] =>
    ramp(ground, token(middle), token(strongest));
  return {
    plain: inks(TONES.plain),
    muted: inks(TONES.muted),
    question: inks(TONES.question),
    approval: inks(TONES.approval),
  };
}
