/**
 * Lets `bun test` import Svelte components the way the Vite build does.
 *
 * - Compiles `.svelte` files and rune modules (`.svelte.js`, `.svelte.ts`) for
 *   the client.
 * - Pins the packages whose browser build hides behind an export condition Bun
 *   does not apply. Bun's runtime `onResolve` never sees bare specifiers, so
 *   each one becomes a virtual module re-exporting the browser file: `svelte`
 *   (and its split subpaths) → the client runtime, `@mystravil/hardpoint` →
 *   its `svelte` entry, `esm-env` → BROWSER true. Every importer, ours or a
 *   dependency's, then shares the one client runtime.
 *
 * Svelte's motion module and Bits UI detect the browser once, at import
 * (`prefersReducedMotion`, `isBrowser = typeof document !== "undefined"`).
 * DOM tests register happy-dom only after their imports run, so the preload
 * evaluates that graph once under a short-lived happy-dom window.
 *
 * Svelte parses a component's template once, in the first window that renders
 * it, and clones that parse for every later render. Each DOM test file
 * registers a fresh happy-dom window, so from the second file that renders a
 * component on, its nodes belong to the first window. happy-dom shares most
 * DOM classes between windows (`Node`, `Element`, `HTMLElement`,
 * `HTMLMediaElement`), but `Comment`, `Text` and `EventTarget` are made per
 * window, so `instanceof` those is false for such a node. Svelte's
 * `first_child()` (`dom/operations.js`) skips a fragment's leading empty
 * comment with `instanceof Comment`; a miss shifts every block anchor by one,
 * and a list or branch that changes leaves its old rows on screen. The
 * transcript search walks the text it shows and keeps the nodes that are
 * `instanceof Text`; a miss drops a markdown island's text from the matches.
 * So each registration makes the new window's `Comment` and `Text` answer by
 * node type, from any window. Svelte's client runtime tests nodes against
 * `EventTarget` only in `deep_read` (`runtime.js`), which reads action
 * arguments and legacy props; nothing here passes a node there. A window that
 * outlived its file would also fix this, but it would carry listeners and
 * storage from one file into the next.
 *
 * Each registration also gives DOM nodes a short `Bun.inspect.custom` form,
 * e.g. `<button aria-label="Close"> "Close"`. A failed `expect(node)` prints
 * its value, and Bun's default formatter walks the whole happy-dom graph: two
 * bare nodes printed 12 MB, and a failing focus check in a file with mounted
 * Svelte dialogs grew one test process to 77 GB.
 *
 * Registered for every test file by the root bunfig.toml.
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { compile, compileModule } from "svelte/compiler";

const modules = join(import.meta.dir, "..", "node_modules");

const BROWSER_ENTRIES: Record<string, string> = {
  svelte: "svelte/src/index-client.js",
  "svelte/legacy": "svelte/src/legacy/legacy-client.js",
  "svelte/reactivity": "svelte/src/reactivity/index-client.js",
  "svelte/store": "svelte/src/store/index-client.js",
  "@mystravil/hardpoint": "@mystravil/hardpoint/dist/index.js",
  "@mystravil/hardpoint/motion": "@mystravil/hardpoint/dist/motion/index.js",
};

const tsToJs = new Bun.Transpiler({ loader: "ts" });

plugin({
  name: "svelte-for-bun-test",
  setup(build) {
    for (const [specifier, path] of Object.entries(BROWSER_ENTRIES)) {
      const target = realpathSync(join(modules, path)).replaceAll("\\", "/");
      build.module(specifier, () => ({
        contents: `export * from ${JSON.stringify(target)};`,
        loader: "js",
      }));
    }
    build.module("esm-env", () => ({
      contents: "export const BROWSER = true, DEV = false, NODE = false;",
      loader: "js",
    }));
    // Vite's `?inline` stylesheet text; no test reads a style from it.
    build.module("katex/dist/katex.min.css?inline", () => ({
      contents: 'export default "";',
      loader: "js",
    }));
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const { js } = compile(source, {
        filename: path,
        generate: "client",
        css: "injected",
      });
      return { contents: js.code, loader: "js" };
    });
    build.onLoad({ filter: /\.svelte\.(js|ts)$/ }, async ({ path }) => {
      const raw = await Bun.file(path).text();
      const source = path.endsWith(".ts") ? tsToJs.transformSync(raw) : raw;
      const { js } = compileModule(source, {
        filename: path,
        generate: "client",
      });
      return { contents: js.code, loader: "js" };
    });
  },
});

const COMMENT_NODE = 8;
const TEXT_NODE = 3;

/** An `instanceof` check by node type, so a node from any window passes. */
function nodeTypeIs(nodeType: number): (node: unknown) => boolean {
  return (node) =>
    typeof node === "object" &&
    node !== null &&
    "nodeType" in node &&
    node.nodeType === nodeType;
}

const register = GlobalRegistrator.register.bind(GlobalRegistrator);
GlobalRegistrator.register = (options) => {
  register(options);
  // happy-dom reads no doctype, so it reports quirks mode; the app's page has
  // one, and KaTeX refuses to draw without it.
  Object.defineProperty(document, "compatMode", {
    configurable: true,
    value: "CSS1Compat",
  });
  Object.defineProperty(globalThis.Comment, Symbol.hasInstance, {
    value: nodeTypeIs(COMMENT_NODE),
  });
  Object.defineProperty(globalThis.Text, Symbol.hasInstance, {
    value: nodeTypeIs(TEXT_NODE),
  });
  Object.defineProperty(globalThis.Node.prototype, Bun.inspect.custom, {
    configurable: true,
    value: describeNode,
  });
};

/** A node as `bun test` prints it: tag, id and label, then its text. */
function describeNode(this: Node): string {
  if (!(this instanceof Element)) return `#${this.nodeName.toLowerCase()}`;
  const id = this.id ? `#${this.id}` : "";
  const label = this.getAttribute("aria-label");
  const named = label === null ? "" : ` aria-label="${label}"`;
  const text = (this.textContent ?? "").trim().slice(0, 60);
  return `<${this.localName}${id}${named}>${text ? ` "${text}"` : ""}`;
}

GlobalRegistrator.register();
// Dynamic: a static import would run before the plugin and the window exist.
await import("@mystravil/hardpoint");
await GlobalRegistrator.unregister();
