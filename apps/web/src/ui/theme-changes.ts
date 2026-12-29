/// <reference lib="dom" />
import { createSubscriber } from "svelte/reactivity";
import { PREFERS_LIGHT } from "../core/appearance-preferences";

/** Runs its readers again when the theme changes, chosen or the device's: an
 *  effect or a `$derived` that calls it before it reads a colour token. */
export const themeChanges = createSubscriber((update) => {
  const root = new MutationObserver(update);
  root.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const device = matchMedia(PREFERS_LIGHT);
  device.addEventListener("change", update);
  return () => {
    root.disconnect();
    device.removeEventListener("change", update);
  };
});
