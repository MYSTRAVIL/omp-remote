import { fileURLToPath } from "node:url";
import pkg from "../package.json";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));

/** The checkout's short commit, or undefined when this is not a git checkout (a compiled binary). */
async function checkoutCommit(): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(
      ["git", "-C", checkout, "rev-parse", "--short", "HEAD"],
      {
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return code === 0 && out.trim() !== "" ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** `omp-remote <version>`, with the checkout's commit when there is one: the line a bug report quotes. */
export async function versionLine(): Promise<string> {
  const commit = await checkoutCommit();
  return commit === undefined
    ? `omp-remote ${pkg.version}`
    : `omp-remote ${pkg.version} (${commit})`;
}
