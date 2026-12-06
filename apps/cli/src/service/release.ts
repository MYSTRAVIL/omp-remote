import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  RELEASE_RECORD,
  type ReleaseRecord,
  checkoutAgentBuild,
  readReleaseRecord,
} from "@omp-remote/agent/src/build";
import { z } from "zod";

/**
 * The service runs a release, never the checkout it was installed from: a
 * detached `git worktree` of the committed HEAD at
 * `<stateDir>/releases/<short commit>`, with its own `bun install`, bridge
 * bundle and (on a host that serves the app) web build. Edits, branch
 * switches and half-done refactors in the checkout never reach the running
 * agent until the next `omp-remote install`.
 */

/** How many releases stay on disk; the one running and the one before it always do. */
export const RELEASES_KEPT = 3;

/** A short or full commit id, the name of a release directory. */
const COMMIT = /^[0-9a-f]{4,64}$/;

export function releasesDir(stateDir: string): string {
  return join(stateDir, "releases");
}

/** `<stateDir>/releases/<name>`, where `name` is the release's short commit. */
export function releaseDir(stateDir: string, name: string): string {
  if (!COMMIT.test(name))
    throw new Error(`a release is named by its commit, not ${name}`);
  return join(releasesDir(stateDir), name);
}

/** The CLI entry point the service runs in the release at `dir`. */
export function releaseEntry(dir: string): string {
  return join(dir, "apps", "cli", "src", "main.ts");
}

/** The bridge bundle built in the release at `dir`. */
export function releaseBridge(dir: string): string {
  return join(dir, "packages", "bridge", "dist", "omp-remote-bridge.js");
}

/** The web app the server of the release at `dir` serves (`server.webRoot` unset). */
export function releaseWebRoot(dir: string): string {
  return join(dir, "apps", "web", "dist");
}

/** Which release the installed service runs. */
export function currentReleasePath(stateDir: string): string {
  return join(releasesDir(stateDir), "current.json");
}

const CurrentRelease = z.object({ release: z.string().regex(COMMIT) });

/** The bytes of {@link currentReleasePath} naming the release `name`. */
export function currentReleaseBytes(name: string): Uint8Array {
  return Buffer.from(`${JSON.stringify({ release: name })}\n`);
}

/** The name of the release the installed service runs, or undefined (none, or a service from before releases). */
export async function readCurrentRelease(
  stateDir: string,
): Promise<string | undefined> {
  try {
    const parsed = CurrentRelease.safeParse(
      JSON.parse(await readFile(currentReleasePath(stateDir), "utf8")),
    );
    return parsed.success ? parsed.data.release : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `argv` in `cwd` and resolves with its stdout; rejects on a non-zero exit. */
export type Runner = (argv: string[], cwd?: string) => Promise<string>;

/** The checkout a release is made from. */
export interface Source {
  /** The checkout's root. */
  root: string;
  /** HEAD, in full. */
  commit: string;
  /** HEAD, short: the release's name. */
  short: string;
  /** The agent build of HEAD (`checkoutAgentBuild`). */
  build: string;
  /** `git status --porcelain` lines: changes no release carries. */
  changes: string[];
}

/** Read the checkout at `root`: HEAD, its agent build, and what is not committed. */
export async function readSource(root: string, run: Runner): Promise<Source> {
  let commit: string;
  try {
    commit = (await run(["git", "-C", root, "rev-parse", "HEAD"])).trim();
  } catch {
    throw new Error(
      `${root} is not a git checkout; omp-remote install builds the service from a commit`,
    );
  }
  const short = (
    await run(["git", "-C", root, "rev-parse", "--short", "HEAD"])
  ).trim();
  const build = await checkoutAgentBuild(root);
  if (build === undefined)
    throw new Error(`git cannot tell the agent build of ${root}`);
  const changes = (await run(["git", "-C", root, "status", "--porcelain"]))
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  return { root, commit, short, build, changes };
}

/** How many uncommitted paths a refusal lists. */
const CHANGES_SHOWN = 10;

/**
 * Refuse a checkout with uncommitted changes: a release holds the last commit
 * only, and installing would look like it ships the edits too. The changes
 * go to `warn` either way; `force` installs the commit anyway, with a warning
 * that says they stay out.
 */
export function refuseDirtyTree(
  source: Source,
  force: boolean,
  warn: (line: string) => void,
): void {
  if (source.changes.length === 0) return;
  const listed = source.changes.slice(0, CHANGES_SHOWN);
  const more = source.changes.length - listed.length;
  warn(
    force
      ? `WARNING: --force: installing commit ${source.short}. These uncommitted changes are NOT in it:`
      : `${source.root} has uncommitted changes:`,
  );
  for (const line of listed) warn(`  ${line}`);
  if (more > 0) warn(`  … and ${more} more`);
  if (!force)
    throw new Error(
      `the checkout has uncommitted changes, and the service would run commit ${source.short} without them; commit or stash them and rerun, or pass --force to install the commit as it is`,
    );
}

/** A release on disk. */
export interface Release {
  /** Its directory name: the short commit. */
  name: string;
  dir: string;
  commit: string;
  /** The agent build the agent in it reports. */
  build: string;
  /** The CLI entry point the service runs. */
  entry: string;
  /** Its bridge bundle. */
  bridge: string;
}

export interface BuildReleaseOptions {
  source: Source;
  stateDir: string;
  /** The bun binary that installs and builds. */
  bun: string;
  /** Build the web app into the release: the server serves it (`server.webRoot` unset). */
  web: boolean;
  run: Runner;
  print: (line: string) => void;
  now?: () => number;
}

/**
 * Remove the release at `dir`: its entry in the worktree list of the repo it
 * came from (asked through the release itself, so it works from any
 * checkout), then the files, which git leaves behind on Windows (its cwd)
 * and for `node_modules`. Never throws for a release that is already gone.
 */
export async function removeRelease(dir: string, run: Runner): Promise<void> {
  if (existsSync(join(dir, ".git")))
    await run(["git", "-C", dir, "worktree", "remove", "--force", dir]).catch(
      () => undefined,
    );
  await rm(dir, { recursive: true, force: true });
}

/**
 * Make the release of `source`'s HEAD, or reuse it when a complete one is
 * there: a detached worktree of the commit, `bun install --frozen-lockfile`,
 * the bridge bundle, then the {@link RELEASE_RECORD} that marks it complete.
 * The web app is built when `web` asks for it and it is missing. Nothing the
 * running service uses changes.
 */
export async function buildRelease(
  opts: BuildReleaseOptions,
): Promise<Release> {
  const { source, run, bun } = opts;
  const dir = releaseDir(opts.stateDir, source.short);
  const recorded = await readReleaseRecord(dir);
  if (recorded?.commit !== source.commit) {
    if (existsSync(dir)) {
      opts.print(`  removing the incomplete release ${dir}`);
      await removeRelease(dir, run);
    }
    await mkdir(releasesDir(opts.stateDir), { recursive: true });
    opts.print(`  checking out ${source.short} into ${dir}`);
    // --force: a release folder deleted by hand leaves its worktree entry.
    await run([
      "git",
      "-C",
      source.root,
      "worktree",
      "add",
      "--force",
      "--detach",
      dir,
      source.commit,
    ]);
    opts.print("  installing its dependencies");
    await run([bun, "install", "--frozen-lockfile"], dir);
    opts.print("  building its omp bridge");
    await run(
      [bun, join(dir, "packages", "bridge", "build.ts")],
      join(dir, "packages", "bridge"),
    );
    const record: ReleaseRecord = {
      commit: source.commit,
      build: source.build,
      createdAt: new Date((opts.now ?? Date.now)()).toISOString(),
    };
    await writeFile(
      join(dir, RELEASE_RECORD),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  } else opts.print(`  reusing the release ${dir}`);
  if (opts.web && !existsSync(join(releaseWebRoot(dir), "index.html"))) {
    opts.print("  building its web app");
    await run([bun, "run", join(dir, "apps", "web", "build.ts")], dir);
  }
  return {
    name: source.short,
    dir,
    commit: source.commit,
    build: (await readReleaseRecord(dir))?.build ?? source.build,
    entry: releaseEntry(dir),
    bridge: releaseBridge(dir),
  };
}

/** A release directory and when it was made (0 when its record is unreadable). */
export interface ReleaseAge {
  name: string;
  createdAt: number;
}

/**
 * The releases to delete: all but the newest `kept` and those in `keep` (the
 * running one and the one a rollback returns to).
 */
export function releasesToPrune(
  releases: readonly ReleaseAge[],
  keep: ReadonlySet<string>,
  kept: number = RELEASES_KEPT,
): string[] {
  const newest = [...releases]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, kept)
    .map((release) => release.name);
  return releases
    .map((release) => release.name)
    .filter((name) => !keep.has(name) && !newest.includes(name));
}

/** The release directories under `<stateDir>/releases`. */
export async function listReleases(stateDir: string): Promise<ReleaseAge[]> {
  let entries: string[];
  try {
    entries = await readdir(releasesDir(stateDir));
  } catch {
    return [];
  }
  const releases: ReleaseAge[] = [];
  for (const name of entries) {
    if (!COMMIT.test(name)) continue;
    const record = await readReleaseRecord(join(releasesDir(stateDir), name));
    releases.push({
      name,
      createdAt: record === undefined ? 0 : Date.parse(record.createdAt),
    });
  }
  return releases;
}

/**
 * Delete old releases (see {@link releasesToPrune}) and return their names.
 * A release that cannot be deleted stays, with a warning.
 */
export async function pruneReleases(opts: {
  stateDir: string;
  keep: ReadonlySet<string>;
  kept?: number;
  run: Runner;
  warn: (line: string) => void;
}): Promise<string[]> {
  const stale = releasesToPrune(
    await listReleases(opts.stateDir),
    opts.keep,
    opts.kept,
  );
  const removed: string[] = [];
  for (const name of stale) {
    const dir = releaseDir(opts.stateDir, name);
    try {
      await removeRelease(dir, opts.run);
      removed.push(name);
    } catch (err) {
      opts.warn(
        `  warning: could not delete the old release ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return removed;
}
