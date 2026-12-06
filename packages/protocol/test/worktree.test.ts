import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worktreeNames, worktreeRepoDir } from "../src/worktree";
import { worktreeFromPath } from "../src/worktree-path";

const root = mkdtempSync(join(tmpdir(), "omp-worktree-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** `<root>/YouTube` as a main checkout with a linked worktree `<root>/YouTube/.worktrees/hm-all-day`. */
function repoWithWorktree(): { repo: string; worktree: string } {
  const repo = join(root, "YouTube");
  const worktree = join(repo, ".worktrees", "hm-all-day");
  mkdirSync(join(repo, ".git", "worktrees", "hm-all-day"), { recursive: true });
  mkdirSync(join(worktree, "scripts", "deep"), { recursive: true });
  writeFileSync(
    join(worktree, ".git"),
    `gitdir: ${join(repo, ".git", "worktrees", "hm-all-day").replace(/\\/g, "/")}\n`,
  );
  return { repo, worktree };
}

test("a linked worktree names its repo and itself", () => {
  const { worktree } = repoWithWorktree();
  expect(worktreeNames(worktree)).toEqual({
    repo: "YouTube",
    worktree: "hm-all-day",
  });
});

test("a folder inside a linked worktree finds the nearest ancestor's .git file", () => {
  const { worktree } = repoWithWorktree();
  expect(worktreeNames(join(worktree, "scripts", "deep"))).toEqual({
    repo: "YouTube",
    worktree: "hm-all-day",
  });
});

test("a worktree whose repo lives elsewhere still names the repo's folder", () => {
  const other = join(root, "elsewhere", "mainrepo");
  mkdirSync(join(other, ".git", "worktrees", "feat"), { recursive: true });
  const wt = join(root, "feature-x");
  mkdirSync(wt, { recursive: true });
  writeFileSync(
    join(wt, ".git"),
    `gitdir: ${join(other, ".git", "worktrees", "feat")}\n`,
  );
  expect(worktreeNames(wt)).toEqual({
    repo: "mainrepo",
    worktree: "feature-x",
  });
});

test("a relative gitdir resolves from the folder holding the .git file", () => {
  const repo = join(root, "relrepo");
  mkdirSync(join(repo, ".git", "worktrees", "r1"), { recursive: true });
  const wt = join(root, "relwt");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: ../relrepo/.git/worktrees/r1\n");
  expect(worktreeNames(wt)).toEqual({ repo: "relrepo", worktree: "relwt" });
});

test("a linked worktree's main checkout directory, its gitdir absolute or relative", () => {
  const { repo, worktree } = repoWithWorktree();
  expect(worktreeRepoDir(join(worktree, "scripts", "deep"))).toBe(repo);
  expect(worktreeRepoDir(repo)).toBeUndefined();
  const relRepo = join(root, "relrepo2");
  mkdirSync(join(relRepo, ".git", "worktrees", "r2"), { recursive: true });
  const relWt = join(root, "relwt2");
  mkdirSync(relWt, { recursive: true });
  writeFileSync(join(relWt, ".git"), "gitdir: ../relrepo2/.git/worktrees/r2\n");
  expect(worktreeRepoDir(relWt)).toBe(relRepo);
});

test("a main checkout (.git directory) is not a worktree", () => {
  const repo = join(root, "plain");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  expect(worktreeNames(repo)).toBeUndefined();
  expect(worktreeNames(join(repo, "src"))).toBeUndefined();
});

test("a submodule's .git file is not a worktree", () => {
  const sub = join(root, "sub");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
  expect(worktreeNames(sub)).toBeUndefined();
});

test("a folder outside any repo is not a worktree", () => {
  const loose = join(root, "loose");
  mkdirSync(loose, { recursive: true });
  expect(worktreeNames(loose)).toBeUndefined();
});

test("the path convention names the repo and worktree with either separator", () => {
  expect(worktreeFromPath("D:\\YouTube\\.worktrees\\hm-all-day")).toEqual({
    repo: "YouTube",
    worktree: "hm-all-day",
  });
  expect(worktreeFromPath("/home/me/YouTube/.worktrees/am-orcas/sub")).toEqual({
    repo: "YouTube",
    worktree: "am-orcas",
  });
  expect(worktreeFromPath("D:\\YouTube")).toBeUndefined();
  expect(worktreeFromPath("D:\\YouTube\\.worktrees")).toBeUndefined();
  expect(worktreeFromPath(".worktrees/x")).toBeUndefined();
});
