/**
 * What a deploy works on: a temporary checkout of one commit, and the tests
 * that commit must pass.
 */
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { removeRelease } from "../../apps/cli/src/service/release";
import { capture, step } from "./common";

/** A deploy's checkout is `omp-remote-deploy-<pid of the deploy>-<random>`. */
const CHECKOUT = /^omp-remote-deploy-(\d+)-/;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Remove the checkouts of deploys that were killed before they could. */
async function removeAbandoned(repoRoot: string): Promise<void> {
  const list = ["worktree", "list", "--porcelain"];
  const listed = await capture(["git", "-C", repoRoot, ...list]);
  for (const line of listed.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const dir = line.slice("worktree ".length);
    const pid = CHECKOUT.exec(basename(dir))?.[1];
    if (pid !== undefined && !isRunning(Number(pid))) await removeCheckout(dir);
  }
}

/** A checkout that stays behind costs disk space, not the deploy: only a warning. */
function removeCheckout(dir: string): Promise<void> {
  return removeRelease(dir, capture).catch((err: unknown) =>
    console.error(`warning: could not remove ${dir}: ${String(err)}`),
  );
}

/**
 * Run `use` on a detached `git worktree` of `commit` with its own
 * dependencies, then remove it, also when `use` fails or Ctrl+C stops the
 * deploy; one a killed deploy left goes with the next. Several agents edit the
 * live checkout at once: nothing they write or commit while a deploy runs
 * reaches the build. It lies in the temp folder, where no `pathIgnorePatterns`
 * of bunfig.toml hides its tests.
 */
export async function atCommit<T>(
  repoRoot: string,
  commit: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  await removeAbandoned(repoRoot);
  // realpath: %TEMP% can be an 8.3 short path, which tests compare unequal.
  const dir = await mkdtemp(
    join(await realpath(tmpdir()), `omp-remote-deploy-${process.pid}-`),
  );
  const stop = (): void =>
    void removeCheckout(dir).finally(() => process.exit(130));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    console.log(`checking out ${commit.slice(0, 7)} into ${dir} …`);
    const add = ["worktree", "add", "--detach", dir, commit];
    await capture(["git", "-C", repoRoot, ...add]);
    await capture([process.execPath, "install", "--frozen-lockfile"], dir);
    return await use(dir);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await removeCheckout(dir);
  }
}

/** Runs one check of a commit in `cwd`; rejects, naming `label`, when it fails. */
export type Check = (
  label: string,
  argv: string[],
  cwd: string,
) => Promise<void>;

const runCheck: Check = (label, argv, cwd) =>
  step(
    label,
    Bun.spawn(argv, {
      cwd,
      stdout: "inherit",
      stderr: "inherit",
      windowsHide: true,
    }).exited,
  );

/**
 * Require `commit` to pass the typecheck and the whole test suite in its
 * checkout `dir`: every live deploy does, `--force` or not. The last commit
 * that passed is recorded in the git directory all checkouts share, so
 * `bun run deploy` tests a commit once for both of its deploys.
 */
export async function requireTests(
  repoRoot: string,
  commit: string,
  dir: string,
  check: Check = runCheck,
): Promise<void> {
  const gitDir = await capture(
    ["git", "rev-parse", "--git-common-dir"],
    repoRoot,
  );
  const record = join(
    resolve(repoRoot, gitDir.trim()),
    "omp-remote-tests-passed",
  );
  const passed = await readFile(record, "utf8").catch(() => "");
  if (passed.trim() === commit) {
    console.log(`tests already passed for ${commit.slice(0, 7)}`);
    return;
  }
  console.log(`testing ${commit.slice(0, 7)} …`);
  const bun = process.execPath;
  const tsc = ["x", "tsc", "-p", "tsconfig.base.json", "--noEmit"];
  await check("typecheck", [bun, ...tsc], dir);
  // On a busy PC a healthy test outlasts the default 5 s.
  await check("tests", [bun, "test", "--timeout", "60000"], dir);
  await writeFile(record, `${commit}\n`);
}
