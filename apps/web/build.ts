import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Plugin, type Rolldown, build } from "vite";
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

type BuildFile = Rolldown.RolldownOutput["output"][number];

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

/** The files a build emitted, source maps and `index.html` aside. */
export interface WebAssets {
  /** What the service worker precaches beyond its static shell. */
  readonly shell: readonly string[];
  /** What only a dynamic import needs (a renderer, its styles and fonts):
   *  the service worker keeps each from its first use. */
  readonly lazy: readonly string[];
}

/** Splits a build's files: what the entry loads by itself is the shell, the rest lazy. */
function splitAssets(files: readonly BuildFile[]): WebAssets {
  const shell = new Set<string>();
  const take = (name: string): void => {
    const file = files.find((candidate) => candidate.fileName === name);
    if (file === undefined || shell.has(name)) return;
    shell.add(name);
    if (file.type !== "chunk") return;
    for (const part of file.viteMetadata?.importedCss ?? []) take(part);
    // A script among the assets is a worker, which loads when something starts it.
    for (const part of file.viteMetadata?.importedAssets ?? [])
      if (!part.endsWith(".js")) take(part);
    for (const part of file.imports) take(part);
  };
  for (const file of files)
    if (file.type === "chunk" && file.isEntry) take(file.fileName);
  const names = files
    .map((file) => file.fileName)
    .filter((name) => !name.endsWith(".map") && name !== "index.html");
  return {
    shell: names.filter((name) => shell.has(name)).map((name) => `/${name}`),
    lazy: names.filter((name) => !shell.has(name)).map((name) => `/${name}`),
  };
}

/**
 * Builds the PWA into `outDir` and returns the files it emitted. A full build
 * ends with `version.json`, `{"build": <id>}`, from which the server
 * announces the build to open apps (see the aggregator's `WebBuildWatch`).
 */
export async function buildWeb(
  outDir: string,
  buildId: string,
  { preview = false }: BuildOptions = {},
): Promise<WebAssets> {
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

  // The shell's assets join the service worker's precache, so it opens offline
  // whatever names the bundler picks.
  const assets = splitAssets(output.output);
  if (preview) return assets;

  // The service worker stays a single classic script at /sw.js: a second bundle,
  // so it shares no chunk with the app.
  const sw = await Bun.build({
    entrypoints: [join(here, "src/sw.ts")],
    outdir: outDir,
    define: {
      __OMP_BUILD_ID__: JSON.stringify(buildId),
      __OMP_ASSETS__: JSON.stringify(assets.shell),
      __OMP_LAZY_ASSETS__: JSON.stringify(assets.lazy),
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
  const count = assets.shell.length + assets.lazy.length;
  console.log(`built ${count} asset(s) ${what} [${buildId}] → ${dist}`);
}
