#!/usr/bin/env bun
/**
 * One-command aggregator deploy to the VPS — the service twin of deploy:web, so
 * the content-blind relay never drifts behind the source again.
 *
 * Checks out HEAD into a temporary worktree (./worktree.ts), tests it,
 * cross-compiles its apps/aggregator to a linux-x64 binary, streams it to the
 * box, and runs scripts/deploy/deploy-aggregator.sh there: it lands the binary as a
 * versioned release, flips the systemd ExecStart symlink atomically, restarts
 * the service, and rolls back if the new build does not come up or does not
 * answer the auth ceremony. Then confirms the public edge serves it.
 *
 *   bun run deploy:aggregator            # deploys HEAD
 *   bun run deploy:aggregator --force    # HEAD, from a dirty tree (its changes
 *                                        # stay out) or another branch
 *   OMP_DEPLOY_HOST / OMP_DEPLOY_URL (repo-root .env) name the target; see ./target.ts
 *
 * Without --force the deploy stops on a dirty tree or a branch other than
 * master. See ./gate.ts. The commit has to pass the tests either way.
 *
 * Requires SSH (root) to the box. The unit, env file (/etc/omp-remote/
 * aggregator.env), credential store and session secret are never touched, so a
 * deploy is a pure code swap — existing passkeys keep working. The restart
 * closes every open socket and drops pending sign-ins; phones reconnect.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Remote,
  exitWithFailure,
  gateBuild,
  runRemoteScript,
  step,
  uploadToTemp,
} from "./common";
import { deployTarget } from "./target";
import { atCommit, requireTests } from "./worktree";

const target = "bun-linux-x64";

/** What `deployAggregator` needs; tests replace the parts that reach the box, the network or a full checkout. */
export interface AggregatorDeploy {
  repoRoot: string;
  remote: Remote;
  /** Public base URL, without a trailing slash. */
  publicUrl: string;
  force?: boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  checkout?: typeof atCommit;
  tests?: typeof requireTests;
}

export async function deployAggregator({
  repoRoot,
  remote,
  publicUrl,
  force = false,
  fetch = globalThis.fetch,
  checkout: atCheckout = atCommit,
  tests = requireTests,
}: AggregatorDeploy): Promise<void> {
  // 1. Build id = git short sha (matches deploy:web's scheme and the release dir).
  const { commit, buildId } = await gateBuild(repoRoot, { force });

  await atCheckout(repoRoot, commit, async (checkout) => {
    // 2. Test the commit, then cross-compile its aggregator for the box.
    await tests(repoRoot, commit, checkout);
    console.log(`building apps/aggregator @ ${buildId} (${target}) …`);
    await step(
      "aggregator build",
      Bun.spawn([process.execPath, "run", "build.ts", "--target", target], {
        cwd: join(checkout, "apps", "aggregator"),
        stdout: "inherit",
        stderr: "inherit",
        windowsHide: true,
      }).exited,
    );

    // 3. Stream the binary (gzipped in-process) into a mktemp file on the box.
    const binPath = join(
      checkout,
      "apps",
      "aggregator",
      "dist",
      `omp-remote-aggregator-${target}`,
    );
    console.log(`shipping binary → ${remote.host} …`);
    const gz = Bun.gzipSync(await Bun.file(binPath).bytes());
    const remoteBin = await uploadToTemp(
      remote,
      "aggregator",
      gz,
      'gunzip -c > "$f"',
    );

    // 4. Swap the release + restart atomically on the box (the commit's script).
    console.log("swapping release + restarting service …");
    const script = await Bun.file(
      join(checkout, "scripts", "deploy", "deploy-aggregator.sh"),
    ).bytes();
    await runRemoteScript(remote, script, [buildId, remoteBin], remoteBin);

    // 5. Confirm the public edge reaches the new aggregator (auth ceremony
    // answers). The box already rolled back on a failed local check, so a failure
    // here means the proxy path, not the build.
    console.log(`verifying ${publicUrl}/auth/login/options …`);
    const res = await fetch(`${publicUrl}/auth/login/options`, {
      method: "POST",
      cache: "no-store",
    });
    if (res.status !== 200)
      throw new Error(`unexpected status ${res.status} from the public edge`);
    console.log("✓ aggregator live — public edge serves the auth ceremony");
  });
}

if (import.meta.main) {
  try {
    const { host, publicUrl } = deployTarget();
    await deployAggregator({
      repoRoot: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
      remote: { ssh: ["ssh"], host },
      publicUrl,
      force: process.argv.includes("--force"),
    });
  } catch (err) {
    exitWithFailure(err);
  }
}
