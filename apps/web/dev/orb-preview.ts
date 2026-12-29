/// <reference lib="dom" />
// Every state an orb has, at both sizes, in the theme's colours. How they look
// in the session list and behind a conversation: main-preview.ts, which also
// says how to serve these pages. `?theme=light` or `system` for another theme.
import "../src/zod-jitless";
import "@mystravil/hardpoint/fonts.css";
import "@mystravil/hardpoint/tokens.css";
import "@mystravil/hardpoint/base.css";
import "../src/styles/app.css";
import { mount } from "svelte";
import { ACTIVITIES, type Activity, type OrbSize } from "../src/core/omp-orbs";
import Orb from "../src/ui/conversation/Orb.svelte";
import { ORB_LABELS } from "../src/ui/conversation/orb-painter";

document.documentElement.dataset.theme =
  new URLSearchParams(location.search).get("theme") ?? "dark";

function cell(state: Activity): HTMLElement {
  const orbs = document.createElement("div");
  orbs.className = "cell-orbs";
  for (const size of [64, 20] satisfies OrbSize[])
    mount(Orb, { target: orbs, props: { state, size } });
  const node = document.createElement("div");
  node.className = "cell";
  node.append(orbs, ORB_LABELS[state]);
  return node;
}

const preview = document.getElementById("preview");
if (!preview) throw new Error("missing #preview");
preview.append(...ACTIVITIES.map(cell));
