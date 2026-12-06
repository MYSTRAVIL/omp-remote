/** Helpers shared by the two deploy drivers. */
import { evaluateGate } from "./gate";

export async function capture(cmd: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", cwd });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`${cmd.join(" ")} failed: ${err.trim() || out.trim()}`);
  }
  return out;
}

export async function step(
  label: string,
  exited: Promise<number>,
): Promise<void> {
  if ((await exited) !== 0) throw new Error(`${label} failed`);
}

/**
 * Check the repo state before building. Exits non-zero, with the reasons,
 * unless `--force` was passed. Returns the build id (git short sha).
 */
export async function gateBuild(
  repoRoot: string,
  options: { preview?: boolean; liveSw?: () => Promise<string> },
): Promise<string> {
  const argv = process.argv.slice(2);
  const sha = (
    await capture(["git", "rev-parse", "--short", "HEAD"], repoRoot)
  ).trim();
  const result = evaluateGate({
    porcelain: await capture(["git", "status", "--porcelain"], repoRoot),
    branch: await capture(
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      repoRoot,
    ),
    force: argv.includes("--force"),
    preview: options.preview,
    sha,
    liveSw: await options.liveSw?.(),
  });
  for (const problem of result.problems)
    console.error(`${result.allowed ? "warning" : "refusing"}: ${problem}`);
  if (!result.allowed) {
    console.error("pass --force to deploy anyway");
    process.exit(1);
  }
  return sha;
}

/**
 * Stream `stdin` into a fresh `mktemp` file on the box and return its path.
 * `remoteCommand` reads the path from `$f`. The name is unpredictable, the file
 * is owner-only, and a failed upload removes it.
 */
export async function uploadToTemp(
  host: string,
  label: string,
  stdin: ReadableStream<Uint8Array> | Uint8Array,
  remoteCommand: string,
): Promise<string> {
  const script = `f=$(mktemp /tmp/omp-remote-${label}.XXXXXXXX) || exit 1; ${remoteCommand} || { rm -f "$f"; exit 1; }; printf '%s\\n' "$f"`;
  const put = Bun.spawn(["ssh", host, script], {
    stdin,
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(put.stdout).text();
  await step("upload", put.exited);
  const path = out.trim();
  if (!/^\/tmp\/omp-remote-[\w.-]+$/.test(path))
    throw new Error(`upload returned an unexpected path: ${path}`);
  return path;
}

/** Best-effort removal of a leftover temp file on the box. */
export async function removeRemote(host: string, path: string): Promise<void> {
  await Bun.spawn(["ssh", host, "rm", "-f", path], {
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
}
