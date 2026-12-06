import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Plugin, build } from "vite";
import { resolveBuildId } from "./vite.config";

const here = dirname(fileURLToPath(import.meta.url));
// Hardpoint's bundled font faces and their licences.
const hardpointFonts = join(
  dirname(fileURLToPath(import.meta.resolve("@mystravil/hardpoint/fonts.css"))),
  "fonts",
);

export interface BuildOptions {
  /**
   * A phone-review build served at `/preview/` on the production origin. It
   * shares production's sign-in and settings, so it must not take over the
   * installed app: no service worker (its cache would share the shell prefix,
   * and each worker's activate deletes the other's) and no manifest.
   */
  readonly preview?: boolean;
}

const MANIFEST_LINK = /\s*<link rel="manifest"[^>]*>/;

// Drops the manifest link, so a preview offers no install.
const dropManifestLink: Plugin = {
  name: "omp-remote:preview-no-manifest",
  transformIndexHtml(html) {
    if (!MANIFEST_LINK.test(html))
      throw new Error("index.html has no manifest link to drop");
    return html.replace(MANIFEST_LINK, "");
  },
};

/**
 * Builds the PWA into `outDir` and returns the files the service worker
 * precaches beyond its static shell: every file Vite emitted but source maps
 * and `index.html`. A full build ends with `version.json`, `{"build": <id>}`,
 * from which the server announces the build to open apps (see the
 * aggregator's `WebBuildWatch`).
 */
export async function buildWeb(
  outDir: string,
  buildId: string,
  { preview = false }: BuildOptions = {},
): Promise<readonly string[]> {
  // The app: index.html, its hashed JS/CSS/font assets, and public/ copied verbatim.
  const output = await build({
    root: here,
    configFile: join(here, "vite.config.ts"),
    base: preview ? "/preview/" : "/",
    plugins: preview ? [dropManifestLink] : [],
    define: {
      __OMP_BUILD_ID__: JSON.stringify(buildId),
      __OMP_PREVIEW__: JSON.stringify(preview),
    },
    build: { outDir, emptyOutDir: true },
    logLevel: "warn",
  });
  if (!("output" in output)) throw new Error("expected one Vite build output");

  // Each bundled font face ships with its licence.
  await mkdir(join(outDir, "fonts"), { recursive: true });
  for (const name of await readdir(hardpointFonts))
    if (/^OFL.*\.txt$/.test(name))
      await copyFile(join(hardpointFonts, name), join(outDir, "fonts", name));

  // Every emitted asset joins the service worker's precache, so the shell opens
  // offline whatever names the bundler picks.
  const assets = output.output
    .map((file) => `/${file.fileName}`)
    .filter((path) => !path.endsWith(".map") && path !== "/index.html");
  if (preview) return assets;

  // The service worker stays a single classic script at /sw.js: a second bundle,
  // so it shares no chunk with the app.
  const sw = await Bun.build({
    entrypoints: [join(here, "src/sw.ts")],
    outdir: outDir,
    define: {
      __OMP_BUILD_ID__: JSON.stringify(buildId),
      __OMP_ASSETS__: JSON.stringify(assets),
    },
    target: "browser",
    minify: true,
    sourcemap: "linked",
  });
  if (!sw.success) {
    for (const log of sw.logs) console.error(log);
    throw new Error("service worker build failed");
  }
  // Written last: by the time the server reads the new id, the new sw.js is
  // in place, so an app told of the build fetches the new worker.
  await writeFile(
    join(outDir, "version.json"),
    `${JSON.stringify({ build: buildId })}\n`,
  );
  return assets;
}

if (import.meta.main) {
  const preview = process.argv.includes("--preview");
  const dist = join(here, "dist");
  const buildId = resolveBuildId();
  const assets = await buildWeb(dist, buildId, { preview });
  const what = preview ? "preview" : "+ sw.js";
  console.log(`built ${assets.length} asset(s) ${what} [${buildId}] → ${dist}`);
}
