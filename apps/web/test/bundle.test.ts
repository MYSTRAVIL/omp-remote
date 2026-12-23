import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { build } from "vite";
import { type WebAssets, buildWeb } from "../build";
import { noNodeBuiltins } from "../vite.config";

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      `/${relative(dir, join(entry.parentPath, entry.name))}`.replaceAll(
        "\\",
        "/",
      ),
    );
}

// A full Vite build: about 1.5 s on the desktop, 7 to 21 s on a small Linux server.
describe("buildWeb", () => {
  let out = "";
  let assets: WebAssets = { shell: [], lazy: [] };

  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), "omp-web-build-"));
    assets = await buildWeb(out, "test-build");
  }, 300_000);

  afterAll(async () => {
    await rm(out, { recursive: true, force: true });
  });

  test("the service worker knows every emitted asset, and precaches all but the lazy renderers", async () => {
    const sw = await readFile(join(out, "sw.js"), "utf8");
    const emitted = (await filesUnder(join(out, "assets"))).filter(
      (path) => !path.endsWith(".map"),
    );
    expect(emitted.length).toBeGreaterThan(0);
    expect([...assets.shell, ...assets.lazy].sort()).toEqual(
      expect.arrayContaining(emitted.map((path) => `/assets${path}`)),
    );
    for (const path of [...assets.shell, ...assets.lazy])
      expect(sw).toContain(JSON.stringify(path));
    // KaTeX with its styles and fonts (woff2 alone), and the diagram renderer.
    expect(assets.lazy.some((path) => /KaTeX_Main-.*\.woff2$/.test(path))).toBe(
      true,
    );
    expect(assets.lazy.filter((path) => /\.(?:woff|ttf)$/.test(path))).toEqual(
      [],
    );
    expect(
      assets.lazy.some((path) => /mermaid-worker-.*\.js$/.test(path)),
    ).toBe(true);
    // The policy refuses a font from a data: URL, which Vite makes of a small one.
    for (const path of emitted.filter((name) => /\.(?:css|js)$/.test(name)))
      expect(
        (await readFile(join(out, "assets", path), "utf8")).includes(
          "data:font",
        ),
      ).toBe(false);
    expect(assets.shell.filter((path) => /katex|mermaid/i.test(path))).toEqual(
      [],
    );
    expect(sw).toContain("test-build");
  });

  test("index.html loads the hashed entry and links the manifest", async () => {
    const html = await readFile(join(out, "index.html"), "utf8");
    const entry = assets.shell.find((path) => html.includes(`src="${path}"`));
    expect(entry).toMatch(/^\/assets\/index-.*\.js$/);
    expect(html).toContain('rel="manifest"');
  });

  test("the manifest keeps installed apps' identity and lets a pairing link reach the open window", async () => {
    const manifest: unknown = JSON.parse(
      await readFile(join(out, "manifest.webmanifest"), "utf8"),
    );
    // Apps installed before the manifest had an `id` got the start_url of that
    // time, "/". Another id would make them a different app.
    // The app takes `#pair=` from its address and never reads launchQueue, so
    // a mode that only focuses the window would lose the code.
    expect(manifest).toMatchObject({
      id: "/",
      launch_handler: { client_mode: "navigate-existing" },
    });
  });

  test("bundles Hardpoint's font faces with their licences", async () => {
    expect(
      assets.shell.some((path) =>
        /\/geist-latin-variable-.*\.woff2$/.test(path),
      ),
    ).toBe(true);
    expect(await filesUnder(join(out, "fonts"))).toEqual(
      expect.arrayContaining(["/OFL.txt", "/OFL-geist-pixel.txt"]),
    );
  });

  test("ends with version.json naming the build, for the server to announce", async () => {
    expect(
      JSON.parse(await readFile(join(out, "version.json"), "utf8")),
    ).toEqual({ build: "test-build" });
  });
});

// A phone-review build under /preview/ on the production origin: it must
// register no service worker and offer no install (plan Task 1b).
describe("buildWeb preview", () => {
  let out = "";

  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), "omp-web-preview-"));
    await buildWeb(out, "test-preview", { preview: true });
  }, 300_000);

  afterAll(async () => {
    await rm(out, { recursive: true, force: true });
  });

  test("loads its assets from /preview/, ships no worker, no manifest and no build id", async () => {
    const html = await readFile(join(out, "index.html"), "utf8");
    expect(html).toMatch(/src="\/preview\/assets\/index-[^"]+\.js"/);
    expect(html).not.toContain('rel="manifest"');
    expect(await Bun.file(join(out, "sw.js")).exists()).toBe(false);
    // No worker to update, so nothing for the server to announce.
    expect(await Bun.file(join(out, "version.json")).exists()).toBe(false);
  });
});

// Vite only warns and stubs a Node built-in reached from browser code; our
// guard fails the build, so a secret writer or the IPC handshake can never
// reach the PWA.
test("browser code that imports a Node built-in fails the build", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-web-node-"));
  try {
    const entry = join(root, "entry.ts");
    await writeFile(
      entry,
      'import { readFileSync } from "node:fs";\nconsole.log(readFileSync);\n',
    );
    await expect(
      build({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [noNodeBuiltins],
        build: { write: false, rollupOptions: { input: entry } },
      }),
    ).rejects.toThrow('imports the Node built-in "node:fs"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
