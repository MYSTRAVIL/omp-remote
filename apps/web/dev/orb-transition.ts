/// <reference lib="dom" />
// One orb with a long morph, exposed on window so the browser driver can
// trigger a state change (`orb.setState(state)`) and screenshot it midway.
// Served as main-preview.ts is.
import "../src/zod-jitless";
import "@mystravil/hardpoint/fonts.css";
import "@mystravil/hardpoint/tokens.css";
import "@mystravil/hardpoint/base.css";
import "../src/styles/app.css";
import { mount } from "svelte";
import type { Activity } from "../src/core/omp-orbs";
import Orb from "../src/ui/conversation/Orb.svelte";
import type { OrbProps } from "../src/ui/conversation/orb-painter";
import { islandProps } from "../src/ui/island-props.svelte";

const app = document.getElementById("app");
if (!app) throw new Error("missing #app");
app.style.cssText = "display:grid;place-items:center;height:100vh";

const props = islandProps<OrbProps>({
  state: "thinking",
  size: 64,
  transitionMs: 2000,
});
mount(Orb, { target: app, props });
const orb = {
  setState(state: Activity | null): void {
    props.state = state;
  },
};
Object.assign(globalThis, { orb });
