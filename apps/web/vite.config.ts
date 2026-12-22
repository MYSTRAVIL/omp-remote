import { spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { type Plugin, defineConfig } from "vite";
import { AGENT_BUILD_PATHS } from "../../packages/agent/src/build-paths.ts";

// A per-build id busts the service-worker precache: the SW cache name embeds it,
// so every deploy ships a byte-changed sw.js the browser detects and reinstalls.
// Falls back to a timestamp outside a git tree.
export function resolveBuildId(): string {
  const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
  });
  const sha = git.status === 0 ? git.stdout.trim() : "";
  return sha.length > 0 ? sha : String(Date.now());
}

// The host-agent build this app goes with: the last commit that touched the
// code an agent runs (packages/agent/src/build.ts reports the same). Settings >
// About compares it with each machine's build, so a docs-only or web-only
// commit flags nothing. Empty outside a git tree.
export function resolveAgentBuildId(): string {
  const git = spawnSync(
    "git",
    [
      "log",
      "-1",
      "--format=%h",
      "--",
      ...AGENT_BUILD_PATHS.map((path) => `:(top)${path}`),
    ],
    { encoding: "utf8" },
  );
  return git.status === 0 ? git.stdout.trim() : "";
}

// Vite swaps a Node built-in reached from browser code for an empty stub and
// only warns. Fail instead when our own code does it: a secret writer or the
// IPC handshake must never reach the PWA (apps/web/test/bundle.test.ts).
// Dependencies keep their guarded fallbacks (libsodium's `require("crypto")`).
export const noNodeBuiltins: Plugin = {
  name: "omp-remote:no-node-builtins",
  enforce: "pre",
  resolveId(id, importer) {
    if (isBuiltin(id) && importer && !/[\\/]node_modules[\\/]/.test(importer))
      this.error(
        `browser code imports the Node built-in "${id}" (from ${importer})`,
      );
    return null;
  },
};

// KaTeX lists each font as woff2, woff and ttf. Every browser that runs this
// app reads woff2; the other two would only add 40 files to the build.
const katexWoff2Only: Plugin = {
  name: "omp-remote:katex-woff2-only",
  enforce: "pre",
  transform(code, id) {
    if (!/[\\/]katex[^?]*\.css/.test(id)) return null;
    const woff2 = code.replace(
      /,\s*url\([^)]*\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g,
      "",
    );
    return { code: woff2, map: null };
  },
};

export default defineConfig({
  plugins: [noNodeBuiltins, katexWoff2Only, svelte()],
  define: {
    __OMP_BUILD_ID__: JSON.stringify(resolveBuildId()),
    __OMP_AGENT_BUILD__: JSON.stringify(resolveAgentBuildId()),
    // build.ts sets it for a phone-review build under /preview/.
    __OMP_PREVIEW__: "false",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    // The app ships as one bundle on purpose (about 1.3 MB): the service
    // worker precaches it whole, so code-splitting buys nothing offline. Only
    // large renderers few replies need load on their own (`lazy.svelte.ts`);
    // the worker keeps those from their first use.
    chunkSizeWarningLimit: 2048,
    // Vite inlines a small file as a data: URL; the app's policy (default-src
    // 'self') refuses a font that comes from one.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rolldownOptions: {
      // Rolldown's per-build plugin timing report is profiling output, not a
      // problem with the build.
      checks: { bundlerTimings: false },
    },
  },
});
