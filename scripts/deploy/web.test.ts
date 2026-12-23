import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GateRefused } from "./common";
import { quiet, rig, scratch } from "./driver-rig";
import { deployWeb } from "./web";

// Every test spawns git, bun and tar: slow on a loaded Windows PC.
setDefaultTimeout(60_000);

const PUBLIC = "https://app.example.test";

/** The files in a gzip tar, as the box would unpack them. */
async function listTar(bytes: Uint8Array): Promise<string[]> {
  const dir = await scratch();
  const file = join(dir, "dist.tgz");
  await writeFile(file, bytes);
  const proc = Bun.spawnSync(["tar", "-tzf", file], { windowsHide: true });
  return proc.stdout
    .toString()
    .split(/\r?\n/)
    .map((name) => name.replace(/^\.\//, ""))
    .filter((name) => name !== "" && name !== ".");
}

test("a live deploy tests the commit, builds it, uploads it and only then flips the release", async () => {
  const log = quiet();
  const t = await rig();
  t.buildWith({ kind: "web", script: "# the commit's own script\n" });
  t.site["/sw.js"] = ["const old = 'abcdef0'", `build ${t.sha}`];

  await deployWeb({
    repoRoot: t.repo,
    remote: t.remote(),
    publicUrl: PUBLIC,
    fetch: t.fetch,
    checkout: t.checkout,
    tests: t.tests,
  });

  expect(t.timeline()).toEqual([
    "fetch GET /sw.js", // is this build already live?
    "checkout",
    "tests",
    "build",
    "ssh upload",
    "ssh script",
    "ssh rm",
    "fetch GET /sw.js", // does the public edge serve it now?
  ]);
  expect(t.checkedOut).toEqual([t.commit]);

  const [upload, script, rm] = t.calls();
  // The tarball holds dist/ flat, so nginx finds index.html at the release's root.
  const files = await listTar(upload?.stdin ?? new Uint8Array());
  expect(files).toContain("index.html");
  expect(files).toContain("assets/index-abc123.js");
  expect(files).toContain("sw.js");
  expect(files.some((f) => f.startsWith("dist"))).toBe(false);

  // The script that runs on the box is the commit's, with the build id, the
  // uploaded file and the live target.
  const upPath = script?.command.at(-3) ?? "";
  expect(upPath).toMatch(/^\/tmp\/omp-remote-web\./);
  expect(script?.command).toEqual([
    "bash",
    "-s",
    "--",
    t.sha,
    upPath,
    "5",
    "live",
  ]);
  expect(new TextDecoder().decode(script?.stdin)).toBe(
    "# the commit's own script\n",
  );
  // What the script did not remove is removed once it is over.
  expect(rm?.command).toEqual(["rm", "-f", upPath]);
  expect(log.out.join("")).toContain("DEPLOYED fake report");
});

test("a dirty tree, another branch, or a build that is already live stops the deploy before anything is built or sent", async () => {
  quiet();
  const t = await rig();
  const deploy = () =>
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    });

  // Already live: the phones would keep the old shell.
  t.site["/sw.js"] = `cache ${t.sha}`;
  await expect(deploy()).rejects.toBeInstanceOf(GateRefused);
  t.site["/sw.js"] = "cache of another build";

  await writeFile(join(t.repo, "app.txt"), "an edit nobody committed");
  await expect(deploy()).rejects.toBeInstanceOf(GateRefused);
  await writeFile(join(t.repo, "app.txt"), "committed");

  Bun.spawnSync(["git", "checkout", "-q", "-b", "work"], { cwd: t.repo });
  await expect(deploy()).rejects.toBeInstanceOf(GateRefused);

  expect(t.timeline().filter((step) => !step.startsWith("fetch"))).toEqual([]);
});

test("--force ships HEAD from a dirty tree and says so, but the tests still have to pass", async () => {
  const log = quiet();
  const t = await rig();
  t.site["/sw.js"] = ["old", `build ${t.sha}`];
  await writeFile(join(t.repo, "app.txt"), "an edit nobody committed");
  const deploy = () =>
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      force: true,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    });

  t.testsFail = true;
  await expect(deploy()).rejects.toThrow("tests failed");
  // Red tests: not built, not uploaded.
  expect(t.timeline()).toEqual(["fetch GET /sw.js", "checkout", "tests"]);

  t.testsFail = false;
  await deploy();
  expect(t.timeline()).toContain("ssh script");
  expect(log.err.join("\n")).toContain("warning: the working tree is dirty");
});

test("a preview builds without tests, never looks at the live app, and asks the box for the preview target", async () => {
  quiet();
  const t = await rig();
  t.buildWith({ kind: "web", script: "# s\n" });
  // The live sw.js already holds this sha; for a preview that is no objection.
  t.site["/sw.js"] = `build ${t.sha}`;
  t.site["/preview/"] = '<script src="/preview/assets/index-abc123.js">';

  await deployWeb({
    repoRoot: t.repo,
    remote: t.remote(),
    publicUrl: PUBLIC,
    preview: true,
    fetch: t.fetch,
    checkout: t.checkout,
    tests: t.tests,
  });

  expect(t.timeline()).toEqual([
    "checkout",
    "build --preview",
    "ssh upload",
    "ssh script",
    "ssh rm",
    "fetch GET /preview/",
  ]);
  const [upload, script] = t.calls();
  expect(upload?.command[0]).toContain("/tmp/omp-remote-web-preview.");
  expect(script?.command.at(-1)).toBe("preview");
  // A preview ships no service worker: it would fight the live app's.
  expect(await listTar(upload?.stdin ?? new Uint8Array())).not.toContain(
    "sw.js",
  );
});

test("a preview that the public edge does not serve is reported as failed", async () => {
  quiet();
  const t = await rig();
  t.site["/preview/"] = '<script src="/preview/assets/index-OLD.js">';
  await expect(
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      preview: true,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toThrow("does not load /preview/assets/index-abc123.js");
});

test("a preview of a dirty tree is refused too", async () => {
  quiet();
  const t = await rig();
  await writeFile(join(t.repo, "app.txt"), "uncommitted");
  await expect(
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      preview: true,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toBeInstanceOf(GateRefused);
  expect(t.timeline()).toEqual([]);
});

test("a failed build or upload never reaches the box's release script", async () => {
  quiet();
  const t = await rig();
  t.site["/sw.js"] = "old";
  const deploy = (failing?: "upload") =>
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(failing),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    });

  t.buildWith({ kind: "web", script: "# s\n", fails: true });
  await expect(deploy()).rejects.toThrow("web build failed");
  expect(t.timeline().some((step) => step.startsWith("ssh"))).toBe(false);

  t.buildWith({ kind: "web", script: "# s\n" });
  await expect(deploy("upload")).rejects.toThrow("upload failed");
  expect(t.timeline().filter((step) => step.startsWith("ssh"))).toEqual([
    "ssh upload",
  ]);
});

test("a release script that fails stops the deploy: nothing is reported live and the upload is cleaned up", async () => {
  const log = quiet();
  const t = await rig();
  t.site["/sw.js"] = "old";
  await expect(
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote("script"),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toThrow("remote deploy failed");

  const calls = t.calls();
  expect(calls.map((call) => call.kind)).toEqual(["upload", "script", "rm"]);
  expect(calls[2]?.command[2]).toBe(calls[1]?.command.at(-3));
  // The public edge is not asked, and no success line is printed.
  expect(t.timeline().filter((step) => step.startsWith("fetch"))).toEqual([
    "fetch GET /sw.js",
  ]);
  expect(log.out.join("")).not.toContain("DEPLOYED");
});

test("a deploy the public edge does not serve is reported as failed", async () => {
  quiet();
  const t = await rig();
  // The edge still serves the old worker after the flip.
  t.site["/sw.js"] = "an older build";
  await expect(
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toThrow(`public sw.js does not contain build ${t.sha}`);
});

test("an upload that answers with a path outside the upload folder is not trusted: no script runs on it", async () => {
  quiet();
  const t = await rig();
  t.site["/sw.js"] = "old";
  await expect(
    deployWeb({
      repoRoot: t.repo,
      remote: t.remote(undefined, "/etc/passwd"),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toThrow("unexpected path");
  expect(t.timeline().filter((step) => step.startsWith("ssh"))).toEqual([
    "ssh upload",
  ]);
});
