// tsc cannot read .svelte files; svelte-check types them for real and never
// falls back to this declaration.
declare module "*.svelte" {
  import type { Component } from "svelte";
  const component: Component<Record<string, unknown>>;
  export default component;
}
// Vite's `?inline`: a stylesheet's text.
declare module "*.css?inline" {
  const css: string;
  export default css;
}
