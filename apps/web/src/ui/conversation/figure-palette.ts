/// <reference lib="dom" />
/**
 * omp's figure colours in this app's theme, for the svgs `figure-svg.ts`
 * fills in: an `<img>` cannot read the page's custom properties.
 */
import { createSubscriber } from "svelte/reactivity";
import { PREFERS_LIGHT } from "../../core/appearance-preferences";
import type { FigurePalette } from "./figure-svg";

/** omp's figure tokens and the Hardpoint token each one reads. Hardpoint has
 *  five category hues; the sixth series is the ink's muted form. */
const TOKENS = {
  bg: "--canvas",
  fg: "--text",
  muted: "--muted",
  border: "--border-control",
  surface: "--surface-raised",
  accent: "--accent",
  success: "--ok",
  warning: "--warn",
  error: "--danger",
  c1: "--category-1",
  c2: "--category-2",
  c3: "--category-3",
  c4: "--category-4",
  c5: "--category-5",
  c6: "--muted",
} as const;

/** Runs its readers again when the theme changes, chosen or the device's. */
const themeChanges = createSubscriber((update) => {
  const root = new MutationObserver(update);
  root.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const device = matchMedia(PREFERS_LIGHT);
  device.addEventListener("change", update);
  return () => {
    root.disconnect();
    device.removeEventListener("change", update);
  };
});

/** The colours now; an effect or a `$derived` reads them again on a theme change. */
export function figurePalette(): FigurePalette {
  themeChanges();
  const style = getComputedStyle(document.documentElement);
  const palette: Record<string, string> = {};
  for (const [token, property] of Object.entries(TOKENS)) {
    const color = style.getPropertyValue(property).trim();
    if (color !== "") palette[token] = color;
  }
  return palette;
}
