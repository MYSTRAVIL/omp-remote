import { readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { WorktreeNames } from "./worktree-path";

const GITDIR = /^gitdir:\s*(.+?)\s*$/m;

/** A linked worktree as its `.git` file names it. */
interface LinkedWorktree {
  names: WorktreeNames;
  /** The main checkout's directory. */
  repoDir: string;
}

const cache = new Map<string, LinkedWorktree | undefined>();

/**
 * The repo and worktree names of the git worktree `cwd` is in, or undefined
 * when it is not in one. Reads files only, never runs git: the nearest
 * ancestor's `.git` is a FILE holding `gitdir: <repo>/.git/worktrees/<name>`
 * in a linked worktree (a directory in a main checkout). The repo is the
 * folder holding that `.git` directory, the worktree the folder holding the
 * `.git` file. Cached per `cwd`.
 */
export function worktreeNames(cwd: string): WorktreeNames | undefined {
  const found = linkedWorktree(cwd);
  return found === undefined ? undefined : { ...found.names };
}

/**
 * The main checkout's directory when `cwd` is in a linked git worktree (the
 * folder {@link worktreeNames} names as its repo), else undefined. Cached per
 * `cwd` with it.
 */
export function worktreeRepoDir(cwd: string): string | undefined {
  return linkedWorktree(cwd)?.repoDir;
}

function linkedWorktree(cwd: string): LinkedWorktree | undefined {
  if (cache.has(cwd)) return cache.get(cwd);
  const found = findWorktree(cwd);
  cache.set(cwd, found);
  return found;
}

function findWorktree(cwd: string): LinkedWorktree | undefined {
  let dir = resolve(cwd);
  for (;;) {
    const marker = join(dir, ".git");
    let isFile: boolean;
    try {
      isFile = statSync(marker).isFile();
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
      continue;
    }
    if (!isFile) return undefined;
    return fromGitFile(marker, dir);
  }
}

function fromGitFile(
  marker: string,
  worktreeDir: string,
): LinkedWorktree | undefined {
  let text: string;
  try {
    text = readFileSync(marker, "utf8");
  } catch {
    return undefined;
  }
  const target = GITDIR.exec(text)?.[1];
  if (target === undefined) return undefined;
  // git may write the path relative to the `.git` file's folder.
  const gitdir = (
    isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target)
      ? target
      : resolve(worktreeDir, target)
  ).replace(/\\/g, "/");
  const match = /^(.+)\/worktrees\/[^/]+\/?$/.exec(gitdir);
  const common = match?.[1];
  if (common === undefined) return undefined;
  const worktree = basename(worktreeDir);
  // `<repo>/.git` is a main checkout; a bare repo `<name>.git` has no checkout.
  const repoDir =
    basename(common) === ".git"
      ? dirname(common)
      : common.replace(/\.git$/, "");
  const repo = basename(repoDir);
  return repo === "" || worktree === ""
    ? undefined
    : { names: { repo, worktree }, repoDir: resolve(repoDir) };
}
