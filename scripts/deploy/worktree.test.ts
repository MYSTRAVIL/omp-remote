import { expect, onTestFinished, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atCommit, requireTests } from "./worktree";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  const proc = Bun.spawnSync(
    ["git", ...identity, "-c", "commit.gpgsign=false", ...args],
    { cwd, windowsHide: true },
  );
  if (!proc.success) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

/** A repo with one commit, whose `app.txt` says "committed". */
async function repo(): Promise<{ root: string; commit: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omp-deploy-t-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  await writeFile(join(root, "package.json"), '{"name":"fixture"}\n');
  await writeFile(join(root, "app.txt"), "committed");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return { root, commit: git(root, "rev-parse", "HEAD") };
}

/** The checkouts git knows of. */
function worktrees(root: string): number {
  return git(root, "worktree", "list").split("\n").length;
}

test("a deploy works on the commit, not on edits or commits made in the live folder meanwhile, and leaves no checkout behind", async () => {
  const { root, commit } = await repo();
  let used = "";
  const shipped = await atCommit(root, commit, async (dir) => {
    used = dir;
    await writeFile(join(root, "app.txt"), "another agent's edit");
    git(root, "commit", "-q", "-a", "-m", "two");
    await writeFile(join(root, "new.txt"), "half done");
    expect(existsSync(join(dir, "new.txt"))).toBe(false);
    expect(git(dir, "rev-parse", "HEAD")).toBe(commit);
    return readFile(join(dir, "app.txt"), "utf8");
  });
  expect(shipped).toBe("committed");
  expect(existsSync(used)).toBe(false);
  expect(worktrees(root)).toBe(1);
  // The live folder keeps its edit.
  expect(await readFile(join(root, "new.txt"), "utf8")).toBe("half done");
}, 120_000);

test("a failed deploy removes its checkout too, and rejects with the failure", async () => {
  const { root, commit } = await repo();
  let used = "";
  await expect(
    atCommit(root, commit, async (dir) => {
      used = dir;
      throw new Error("web build failed");
    }),
  ).rejects.toThrow("web build failed");
  expect(used).not.toBe("");
  expect(existsSync(used)).toBe(false);
  expect(worktrees(root)).toBe(1);

  // Also when the commit cannot be installed.
  await writeFile(join(root, "package.json"), "{ not json");
  git(root, "commit", "-q", "-a", "-m", "broken");
  let reached = false;
  await expect(
    atCommit(root, git(root, "rev-parse", "HEAD"), async () => {
      reached = true;
    }),
  ).rejects.toThrow();
  expect(reached).toBe(false);
  expect(worktrees(root)).toBe(1);
}, 120_000);

test("a deploy removes the checkout a killed deploy left, never a running one's", async () => {
  const { root, commit } = await repo();
  const place = await realpath(await mkdtemp(join(tmpdir(), "omp-deploy-t-")));
  onTestFinished(() => rm(place, { recursive: true, force: true }));
  const killed = Bun.spawnSync(["git", "--version"], { windowsHide: true }).pid;
  const abandoned = join(place, `omp-remote-deploy-${killed}-aaaaaa`);
  const running = join(place, `omp-remote-deploy-${process.pid}-bbbbbb`);
  for (const dir of [abandoned, running])
    git(root, "worktree", "add", "-q", "--detach", dir, commit);
  await atCommit(root, commit, async () => {});
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(running)).toBe(true);
  expect(worktrees(root)).toBe(2);
}, 120_000);

test("the tests run once per commit, in the checkout that ships; a failure is not recorded", async () => {
  const { root, commit } = await repo();
  const runs: string[] = [];
  let green = false;
  const check = async (label: string, _argv: string[], cwd: string) => {
    runs.push(`${label} @${cwd}`);
    if (!green) throw new Error(`${label} failed`);
  };
  await expect(requireTests(root, commit, "/w1", check)).rejects.toThrow(
    "typecheck failed",
  );
  expect(runs).toEqual(["typecheck @/w1"]);
  green = true;
  runs.length = 0;
  await requireTests(root, commit, "/w2", check);
  expect(runs).toEqual(["typecheck @/w2", "tests @/w2"]);
  // `bun run deploy`: the web deploy after the aggregator's.
  await requireTests(root, commit, "/w3", check);
  expect(runs).toHaveLength(2);
  // The record is git's, not a file in the tree a deploy would call dirty.
  expect(git(root, "status", "--porcelain")).toBe("");
  // Another commit passes on its own tests only.
  await requireTests(root, "b".repeat(40), "/w4", check);
  expect(runs).toHaveLength(4);
}, 120_000);
