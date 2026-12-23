#!/usr/bin/env bun
/**
 * One-command PWA deploy to the VPS.
 *
 * Checks out HEAD into a temporary worktree (./worktree.ts), tests it, builds its
 * apps/web, streams the dist tarball to the deploy host over ssh, and runs
 * scripts/deploy/deploy-web.sh there to land it as a versioned release and flip
 * the nginx symlink atomically. Then verifies the public site serves the new
 * build. No aggregator/nginx touch, no downtime, one-command rollback on the box.
 *
 *   bun run deploy:web             the live app at /
 *   bun run deploy:web --preview   a phone-review build at /preview/, which never
 *                                  touches the live app and needs no tests
 *   bun run deploy:web --force     deploy HEAD from a dirty tree (its changes
 *                                  stay out) or another branch, or a build that
 *                                  is already live; the tests still have to pass
 *
 * Without --force the deploy stops on a dirty tree, a branch other than master,
 * or a sha that the live sw.js already contains (nothing would change on the
 * phones). See ./gate.ts.
 *
 * The target comes from OMP_DEPLOY_HOST (ssh host) and OMP_DEPLOY_URL (public
 * URL), normally set in the repo-root .env; see ./target.ts. Requires ssh access
 * to the host (a key is enough) and tar/ssh/git on PATH.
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

/** What `deployWeb` needs; tests replace the parts that reach the box, the network or a full checkout. */
export interface WebDeploy {
  repoRoot: string;
  remote: Remote;
  /** Public base URL, without a trailing slash. */
  publicUrl: string;
  preview?: boolean;
  force?: boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  checkout?: typeof atCommit;
  tests?: typeof requireTests;
}

export async function deployWeb({
  repoRoot,
  remote,
  publicUrl,
  preview = false,
  force = false,
  fetch = globalThis.fetch,
  checkout: atCheckout = atCommit,
  tests = requireTests,
}: WebDeploy): Promise<void> {
  // 1. Build id = the git short sha the web bundle embeds in its SW cache name.
  // A live deploy also fetches the live sw.js now: if it already holds this sha,
  // the new build would ship an identical sw.js and phones would keep the old shell.
  const { commit, buildId } = await gateBuild(repoRoot, {
    force,
    preview,
    liveSw: preview
      ? undefined
      : async () => {
          const res = await fetch(`${publicUrl}/sw.js`, { cache: "no-store" });
          return res.ok ? await res.text() : "";
        },
  });

  await atCheckout(repoRoot, commit, async (checkout) => {
    // 2. Test the commit, then build its PWA (build.ts stamps the SW cache with the
    // same sha).
    if (!preview) await tests(repoRoot, commit, checkout);
    console.log(`building apps/web${preview ? " preview" : ""} @ ${buildId} …`);
    await step(
      "web build",
      Bun.spawn(
        [
          process.execPath,
          "run",
          "build.ts",
          ...(preview ? ["--preview"] : []),
        ],
        {
          cwd: join(checkout, "apps", "web"),
          stdout: "inherit",
          stderr: "inherit",
          windowsHide: true,
        },
      ).exited,
    );

    // 3. Stream dist/ (flat) into a mktemp file on the box.
    const distDir = join(checkout, "apps", "web", "dist");
    console.log(`shipping dist → ${remote.host} …`);
    const tar = Bun.spawn(["tar", "-czf", "-", "-C", distDir, "."], {
      stdout: "pipe",
      stderr: "inherit",
      windowsHide: true,
    });
    const remoteTarball = await uploadToTemp(
      remote,
      preview ? "web-preview" : "web",
      tar.stdout,
      'cat > "$f"',
    );
    await step("tar", tar.exited);

    // 4. Flip the release atomically on the box (the commit's deploy-web.sh).
    console.log("flipping release …");
    const script = await Bun.file(
      join(checkout, "scripts", "deploy", "deploy-web.sh"),
    ).bytes();
    await runRemoteScript(
      remote,
      script,
      [buildId, remoteTarball, "5", preview ? "preview" : "live"],
      remoteTarball,
    );

    // 5. Verify the public edge serves the new build.
    if (preview) {
      // The hashed entry names this build's code.
      const html = await Bun.file(join(distDir, "index.html")).text();
      const entry = html.match(/\/preview\/assets\/index-[^"]+\.js/)?.[0];
      if (entry === undefined)
        throw new Error("the preview build's index.html names no entry script");
      console.log(`verifying ${publicUrl}/preview/ loads ${entry} …`);
      const served = await (
        await fetch(`${publicUrl}/preview/`, { cache: "no-store" })
      ).text();
      if (!served.includes(entry))
        throw new Error(`public /preview/ does not load ${entry}`);
      console.log(
        `✓ preview live at ${publicUrl}/preview/ (build ${buildId}).`,
      );
    } else {
      // The minifier builds the cache name from the `omp-remote-shell-` prefix and
      // the sha at runtime, so the full name never appears as a literal; look for
      // the sha itself.
      const expected = `omp-remote-shell-${buildId}`;
      console.log(`verifying ${publicUrl}/sw.js serves build ${buildId} …`);
      const swText = await (
        await fetch(`${publicUrl}/sw.js`, { cache: "no-store" })
      ).text();
      if (swText.includes(buildId)) {
        console.log(
          `✓ live: ${expected}. The server announces it to open apps (from version.json); an app older than the announcement needs one reopen.`,
        );
      } else {
        throw new Error(`public sw.js does not contain build ${buildId}`);
      }
    }
  });
}

if (import.meta.main) {
  try {
    const { host, publicUrl } = deployTarget();
    await deployWeb({
      repoRoot: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
      remote: { ssh: ["ssh"], host },
      publicUrl,
      preview: process.argv.includes("--preview"),
      force: process.argv.includes("--force"),
    });
  } catch (err) {
    exitWithFailure(err);
  }
}
