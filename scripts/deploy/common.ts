/** Helpers shared by the two deploy drivers. */
import { evaluateGate } from "./gate";

export async function capture(cmd: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    cwd,
    windowsHide: true,
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(`${cmd.join(" ")} failed: ${err.trim() || out.trim()}`);
  return out;
}

export async function step(
  label: string,
  exited: Promise<number>,
): Promise<void> {
  if ((await exited) !== 0) throw new Error(`${label} failed`);
}

/** The commit a deploy ships. */
export interface DeployCommit {
  /** The full sha. */
  commit: string;
  /** The git short sha: the build id, and the release's name on the box. */
  buildId: string;
}

/** The gate stopped the deploy; the reasons were printed. */
export class GateRefused extends Error {
  constructor() {
    super("pass --force to deploy anyway");
  }
}

/** End a deploy that failed: the gate's reasons are already printed, any other failure shows its stack. */
export function exitWithFailure(err: unknown): never {
  console.error(err instanceof GateRefused ? err.message : err);
  process.exit(1);
}

/** How to reach the box. Tests put a fake of `ssh` in its place. */
export interface Remote {
  /** The ssh command and its own arguments, before the host. */
  ssh: readonly string[];
  /** The ssh destination. */
  host: string;
}

/**
 * Check the repo state before building. Throws `GateRefused`, after printing
 * the reasons, unless `force` is set. Returns the commit to deploy: HEAD now,
 * whatever is committed in the checkout from here on.
 */
export async function gateBuild(
  repoRoot: string,
  options: {
    force?: boolean;
    preview?: boolean;
    liveSw?: () => Promise<string>;
  },
): Promise<DeployCommit> {
  const commit = (await capture(["git", "rev-parse", "HEAD"], repoRoot)).trim();
  const sha = (
    await capture(["git", "rev-parse", "--short", commit], repoRoot)
  ).trim();
  const result = evaluateGate({
    porcelain: await capture(["git", "status", "--porcelain"], repoRoot),
    branch: await capture(
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      repoRoot,
    ),
    force: options.force === true,
    preview: options.preview,
    sha,
    liveSw: await options.liveSw?.(),
  });
  for (const problem of result.problems)
    console.error(`${result.allowed ? "warning" : "refusing"}: ${problem}`);
  if (!result.allowed) throw new GateRefused();
  return { commit, buildId: sha };
}

/**
 * Stream `stdin` into a fresh `mktemp` file on the box and return its path.
 * `remoteCommand` reads the path from `$f`. The name is unpredictable, the file
 * is owner-only, and a failed upload removes it.
 */
export async function uploadToTemp(
  remote: Remote,
  label: string,
  stdin: ReadableStream<Uint8Array> | Uint8Array,
  remoteCommand: string,
): Promise<string> {
  const script = `f=$(mktemp /tmp/omp-remote-${label}.XXXXXXXX) || exit 1; ${remoteCommand} || { rm -f "$f"; exit 1; }; printf '%s\\n' "$f"`;
  const put = Bun.spawn([...remote.ssh, remote.host, script], {
    stdin,
    stdout: "pipe",
    stderr: "inherit",
    windowsHide: true,
  });
  const out = await new Response(put.stdout).text();
  await step("upload", put.exited);
  const path = out.trim();
  if (!/^\/tmp\/omp-remote-[\w.-]+$/.test(path))
    throw new Error(`upload returned an unexpected path: ${path}`);
  return path;
}

/** Best-effort removal of a leftover temp file on the box. */
export async function removeRemote(
  remote: Remote,
  path: string,
): Promise<void> {
  await Bun.spawn([...remote.ssh, remote.host, "rm", "-f", path], {
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  }).exited;
}

/**
 * Run a deploy script on the box (piped over ssh stdin) and print its report.
 * `leftover` is the upload the script removes itself; this covers a script that
 * never ran.
 */
export async function runRemoteScript(
  remote: Remote,
  script: Uint8Array,
  args: readonly string[],
  leftover: string,
): Promise<void> {
  const deploy = Bun.spawn(
    [...remote.ssh, remote.host, "bash", "-s", "--", ...args],
    { stdin: script, stdout: "pipe", stderr: "inherit", windowsHide: true },
  );
  const report = await new Response(deploy.stdout).text();
  const exit = await deploy.exited;
  await removeRemote(remote, leftover);
  if (exit !== 0) throw new Error("remote deploy failed");
  process.stdout.write(report);
}
