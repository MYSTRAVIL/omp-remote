/**
 * Bundle the bridge into a single self-contained OMP extension file. OMP loads
 * extensions from `~/.omp/agent/extensions/` as standalone modules with no
 * workspace resolution, so the `@omp-remote/*` imports and the bundled
 * `@mystravil/omp-session-core` must be inlined. The host runtime's root
 * (`@oh-my-pi/pi-coding-agent`: types, and the lazy import of omp's command
 * discovery), its service-tier rules (`fast-mode.ts`) and node builtins stay
 * external: they must be the running omp's own. omp's form reader
 * (`@oh-my-pi/pi-coding-agent/tools/html-form/*`) is inlined, so the shadow
 * `ask` reads a form with the pinned omp version the phone reads it with.
 *
 *   bun run build.ts            # -> dist/omp-remote-bridge.js
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
await mkdir(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(here, "src/index.ts")],
  target: "bun",
  format: "esm",
  // `external` would take all of the package's subpaths.
  plugins: [
    {
      name: "omp-host-external",
      setup(build) {
        build.onResolve(
          {
            filter: /^@oh-my-pi\/pi-coding-agent(?:\/config\/service-tier)?$/,
          },
          (args) => ({ path: args.path, external: true }),
        );
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("bridge extension bundle failed");
}

const outfile = join(dist, "omp-remote-bridge.js");
await Bun.write(outfile, await result.outputs[0].text());
console.log(`bundled bridge extension → ${outfile}`);
