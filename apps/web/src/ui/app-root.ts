import { mount } from "svelte";
import App from "./App.svelte";
import type { SignInProps } from "./shell/sign-in";
import type { WorkspaceProps } from "./shell/workspace";

/**
 * `App.svelte`, the one root main.ts mounts at `#app`: the sign-in screen
 * while signed out, else the workspace. main.ts holds these props as one
 * `islandProps` object and assigns its fields; store data reaches the
 * workspace through `WorkspaceProps.changes`, not through these.
 */
export interface AppProps {
  /** The sign-in screen; each new object draws a fresh one. */
  signIn: SignInProps | undefined;
  /** The workspace, shown while `signIn` is undefined. */
  workspace: WorkspaceProps | undefined;
}

/** What `mountApp` returns. */
export interface AppControls {
  /** Whether a session holds input a reload would lose (an update waits for it). */
  hasDraft(): boolean;
}

/** Mount `App` in `target`. Pass `islandProps(…)` as `props` to change them later. */
export function mountApp(target: Element, props: AppProps): AppControls {
  // tsc types .svelte imports through svelte.d.ts, which knows no exports;
  // svelte-check sees the real ones.
  return mount(App, { target, props }) as unknown as AppControls;
}
