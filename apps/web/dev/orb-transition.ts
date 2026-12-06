/// <reference lib="dom" />
// Throwaway: one orb with a long crossfade, exposed on window so the browser
// driver can trigger a state change (`orb.setState(state)`) and screenshot
// mid-transition.
import { mount } from "svelte";
import type { OrbState } from "thinking-orbs/engine";
import Orb from "../src/ui/conversation/Orb.svelte";
import type { OrbProps } from "../src/ui/conversation/orb-painter";
import { islandProps } from "../src/ui/island-props.svelte";

const app = document.getElementById("app");
if (!app) throw new Error("missing #app");
app.style.cssText =
  "background:#000;display:grid;place-items:center;height:100vh;margin:0";

const props = islandProps<OrbProps>({
  state: "working",
  size: 64,
  transitionMs: 2000,
});
mount(Orb, { target: app, props });
const orb = {
  setState(state: OrbState | null): void {
    props.state = state;
  },
};
Object.assign(globalThis, { orb });
