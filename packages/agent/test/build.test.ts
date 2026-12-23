import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import {
  RELEASE_RECORD,
  checkoutAgentBuild,
  resolveAgentBuild,
} from "../src/build";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  if (!proc.success) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

/** A git repo whose history is `files`, one commit per entry; returns each commit's short id. */
async function repoWith(commits: string[][]): Promise<{
  dir: string;
  ids: string[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-build-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  const ids: string[] = [];
  for (const [i, files] of commits.entries()) {
    for (const file of files) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), `change ${i}\n`);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `commit ${i}`);
    ids.push(git(dir, "rev-parse", "--short", "HEAD"));
  }
  return { dir, ids };
}

test("the agent build is the last commit that touched the agent's code, not a later docs or web commit", async () => {
  const { dir, ids } = await repoWith([
    ["packages/agent/src/a.ts", "package.json"],
    ["apps/cli/src/main.ts"],
    ["docs/guide.md"],
    ["apps/web/src/main.ts"],
  ]);
  expect(await checkoutAgentBuild(dir)).toBe(ids[1]);
  expect(await resolveAgentBuild(dir)).toEqual({
    build: ids[1],
    version: pkg.version,
  });
  // A lockfile or aggregator change is agent code too.
  const more = await repoWith([["docs/a.md"], ["bun.lock"]]);
  expect(await checkoutAgentBuild(more.dir)).toBe(more.ids[1]);
  const relay = await repoWith([["apps/aggregator/src/x.ts"], ["README.md"]]);
  expect(await checkoutAgentBuild(relay.dir)).toBe(relay.ids[0]);
}, 240_000);

test("a release reports the build recorded when it was built, without asking git", async () => {
  const { dir, ids } = await repoWith([["packages/x.ts"], ["packages/y.ts"]]);
  await writeFile(
    join(dir, RELEASE_RECORD),
    JSON.stringify({
      commit: "a".repeat(40),
      build: "abc1234",
      createdAt: "2026-11-13T10:00:00.000Z",
    }),
  );
  expect((await resolveAgentBuild(dir)).build).toBe("abc1234");
  // A record that does not parse is ignored.
  await writeFile(join(dir, RELEASE_RECORD), '{"build": 12}');
  expect((await resolveAgentBuild(dir)).build).toBe(ids[1]);
}, 240_000);

test("outside git, the version alone stands in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-build-nogit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // Stop git from finding a repo above the temp dir.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
  cleanups.push(() => {
    if (ceiling === undefined)
      Reflect.deleteProperty(process.env, "GIT_CEILING_DIRECTORIES");
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  expect(await resolveAgentBuild(dir)).toEqual({ version: pkg.version });
});

test("the agent in this checkout reports its git log build", async () => {
  const proc = Bun.spawnSync(
    [
      "git",
      "log",
      "-1",
      "--format=%h",
      "--",
      "packages",
      "apps/cli",
      "apps/aggregator",
      "package.json",
      "bun.lock",
    ],
    { cwd: join(import.meta.dir, "..", "..", "..") },
  );
  const build = await resolveAgentBuild();
  expect(build.version).toBe(pkg.version);
  if (proc.success && proc.stdout.toString().trim() !== "")
    expect(build.build).toBe(proc.stdout.toString().trim());
});
