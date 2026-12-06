import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_WEB_ROOT } from "@omp-remote/aggregator/src/main";
import { configPath } from "@omp-remote/config";

/** apps/web/build.ts writes the PWA into the `dist/` beside it. */
const WEB_BUILD_SCRIPT = join(DEFAULT_WEB_ROOT, "..", "build.ts");

const checkout = resolve(DEFAULT_WEB_ROOT, "..", "..", "..");

/** What the PWA bundle is made from: its own sources and the packages it bundles. */
const SOURCE_ROOTS = [
  join(checkout, "apps", "web", "src"),
  join(checkout, "apps", "web", "public"),
  WEB_BUILD_SCRIPT,
  join(checkout, "packages", "protocol", "src"),
  join(checkout, "packages", "crypto", "src"),
];

/** The newest modification time (ms) of any file under `roots`; 0 when there are none. */
async function newestMtime(roots: readonly string[]): Promise<number> {
  let newest = 0;
  for (const root of roots) {
    const info = await stat(root).catch(() => undefined);
    if (info === undefined) continue;
    if (info.isFile()) {
      newest = Math.max(newest, info.mtimeMs);
      continue;
    }
    for await (const file of new Bun.Glob("**/*").scan({
      cwd: root,
      onlyFiles: true,
    })) {
      const mtime = (await stat(join(root, file))).mtimeMs;
      newest = Math.max(newest, mtime);
    }
  }
  return newest;
}

/**
 * Whether the PWA build whose `index.html` is `index` is older than the
 * sources it was built from: a `git pull` after the build leaves it behind,
 * and the server would keep serving the old app next to a new agent.
 */
export async function webAppStale(
  index: string,
  sources: readonly string[] = SOURCE_ROOTS,
): Promise<boolean> {
  const built = await stat(index).catch(() => undefined);
  if (built === undefined) return true;
  return (await newestMtime(sources)) > built.mtimeMs;
}

export interface EnsureWebAppOptions {
  /** `server.webRoot`: a root the operator fills, never built here. */
  webRoot: string | undefined;
  print: (text: string) => void;
  /** Rebuild even when the build looks current (`install`). */
  force?: boolean;
  /** Test seams: the checkout's build root, its staleness check, and its build (the exit code). */
  checkoutBuild?: {
    root?: string;
    stale?: (index: string) => Promise<boolean>;
    build?: () => Promise<number>;
  };
}

/** Run the checkout's web build; its exit code. */
async function buildWebApp(): Promise<number> {
  const build = Bun.spawn([process.execPath, "run", WEB_BUILD_SCRIPT], {
    cwd: checkout, // the build id is this checkout's commit
    stdout: "inherit",
    stderr: "inherit",
  });
  return build.exited;
}

/**
 * Make sure the PWA the server serves is built and current. The checkout's
 * own build (the default webRoot) is built when it is missing or older than
 * its source; a configured webRoot is the operator's to fill. A rebuild that
 * fails on its own initiative (the build looks stale, `force` is off) leaves
 * the build already there to be served, with a warning: a `git pull` that
 * breaks the build must not keep a working host from starting. `force`
 * (`install`) and a missing build still throw.
 */
export async function ensureWebApp(opts: EnsureWebAppOptions): Promise<void> {
  const root = opts.checkoutBuild?.root ?? DEFAULT_WEB_ROOT;
  const index = join(opts.webRoot ?? root, "index.html");
  const present = await Bun.file(index).exists();
  if (opts.webRoot !== undefined) {
    if (!present)
      throw new Error(
        `${index} is missing; build the web app into server.webRoot, or drop webRoot from ${configPath()}`,
      );
    return;
  }
  // A compiled binary carries no checkout to build from: its paths live in
  // Bun's virtual `$bunfs`, and process.execPath is the binary, not bun.
  if (import.meta.dir.includes("$bunfs")) {
    if (!present)
      throw new Error(
        `this omp-remote binary has no web app to build; set server.webRoot in ${configPath()} to a built apps/web/dist`,
      );
    return;
  }
  const stale = opts.checkoutBuild?.stale ?? webAppStale;
  if (present && !opts.force && !(await stale(index))) return;
  opts.print(
    present
      ? "Rebuilding the web app..."
      : "Building the web app (first run only)...",
  );
  const failure = `building the web app failed; \`bun run ${WEB_BUILD_SCRIPT}\` shows why`;
  const exitCode = await (opts.checkoutBuild?.build ?? buildWebApp)();
  const indexNow = await Bun.file(index).exists();
  if (exitCode === 0 && indexNow) return;
  // The build that was there may be gone with the failed one: serve it only if it is.
  if (present && !opts.force && indexNow) {
    opts.print(`Warning: ${failure}. Serving the existing build.`);
    return;
  }
  throw new Error(failure);
}
