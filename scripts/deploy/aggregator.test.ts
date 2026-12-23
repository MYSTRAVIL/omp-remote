import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deployAggregator } from "./aggregator";
import { GateRefused } from "./common";
import { quiet, rig } from "./driver-rig";

// Every test spawns git, bun and tar: slow on a loaded Windows PC.
setDefaultTimeout(60_000);

const PUBLIC = "https://app.example.test";

test("the aggregator deploy tests the commit, builds the linux binary, ships it intact and only then swaps the release", async () => {
  quiet();
  const t = await rig();
  t.buildWith({ kind: "aggregator", script: "# the commit's own script\n" });
  t.site["/auth/login/options"] = 200;

  await deployAggregator({
    repoRoot: t.repo,
    remote: t.remote(),
    publicUrl: PUBLIC,
    fetch: t.fetch,
    checkout: t.checkout,
    tests: t.tests,
  });

  expect(t.timeline()).toEqual([
    "checkout",
    "tests",
    "build --target bun-linux-x64",
    "ssh upload",
    "ssh script",
    "ssh rm",
    "fetch POST /auth/login/options",
  ]);
  expect(t.checkedOut).toEqual([t.commit]);
  const [upload, script, rm] = t.calls();
  // The box gunzips what it receives: it has to be the built binary, whole.
  expect(Bun.gunzipSync(new Uint8Array(upload?.stdin ?? []))).toEqual(t.binary);
  const uploaded = script?.command.at(-1) ?? "";
  expect(uploaded).toMatch(/^\/tmp\/omp-remote-aggregator\./);
  expect(script?.command).toEqual(["bash", "-s", "--", t.sha, uploaded]);
  expect(new TextDecoder().decode(script?.stdin)).toBe(
    "# the commit's own script\n",
  );
  expect(rm?.command).toEqual(["rm", "-f", uploaded]);
});

test("a dirty tree or another branch stops the aggregator deploy before anything is built or sent", async () => {
  quiet();
  const t = await rig();
  const deploy = () =>
    deployAggregator({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    });
  await writeFile(join(t.repo, "app.txt"), "an edit nobody committed");
  await expect(deploy()).rejects.toBeInstanceOf(GateRefused);
  await writeFile(join(t.repo, "app.txt"), "committed");
  Bun.spawnSync(["git", "checkout", "-q", "-b", "work"], { cwd: t.repo });
  await expect(deploy()).rejects.toBeInstanceOf(GateRefused);
  expect(t.timeline()).toEqual([]);
});

test("red tests stop the aggregator deploy, --force or not, before a binary is built", async () => {
  quiet();
  const t = await rig();
  t.testsFail = true;
  for (const force of [false, true])
    await expect(
      deployAggregator({
        repoRoot: t.repo,
        remote: t.remote(),
        publicUrl: PUBLIC,
        force,
        fetch: t.fetch,
        checkout: t.checkout,
        tests: t.tests,
      }),
    ).rejects.toThrow("tests failed");
  expect(t.timeline()).toEqual(["checkout", "tests", "checkout", "tests"]);
});

test("--force ships HEAD from a dirty tree once the tests pass", async () => {
  const log = quiet();
  const t = await rig();
  t.buildWith({ kind: "aggregator", script: "# s\n" });
  t.site["/auth/login/options"] = 200;
  await writeFile(join(t.repo, "app.txt"), "an edit nobody committed");
  await deployAggregator({
    repoRoot: t.repo,
    remote: t.remote(),
    publicUrl: PUBLIC,
    force: true,
    fetch: t.fetch,
    checkout: t.checkout,
    tests: t.tests,
  });
  expect(t.checkedOut).toEqual([t.commit]);
  expect(log.err.join("\n")).toContain("warning: the working tree is dirty");
});

test("a failed build, upload or release script leaves the box alone and reports the failure", async () => {
  quiet();
  const t = await rig();
  t.site["/auth/login/options"] = 200;
  const deploy = (failing?: "upload" | "script") =>
    deployAggregator({
      repoRoot: t.repo,
      remote: t.remote(failing),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    });

  t.buildWith({ kind: "aggregator", script: "# s\n", fails: true });
  await expect(deploy()).rejects.toThrow("aggregator build failed");
  expect(t.timeline().some((step) => step.startsWith("ssh"))).toBe(false);

  t.buildWith({ kind: "aggregator", script: "# s\n" });
  await expect(deploy("upload")).rejects.toThrow("upload failed");
  expect(t.timeline().filter((step) => step.startsWith("ssh"))).toEqual([
    "ssh upload",
  ]);
  expect(t.timeline().filter((step) => step.startsWith("fetch"))).toEqual([]);

  // The box rolled back (or never swapped): the driver says so and does not
  // ask the public edge, which would only see the old service.
  await expect(deploy("script")).rejects.toThrow("remote deploy failed");
  expect(t.timeline().filter((step) => step.startsWith("fetch"))).toEqual([]);
  const last = t.calls().at(-1);
  expect(last?.kind).toBe("rm");
});

test("an edge that does not answer the auth ceremony is reported as failed", async () => {
  quiet();
  const t = await rig();
  t.buildWith({ kind: "aggregator", script: "# s\n" });
  t.site["/auth/login/options"] = 502;
  await expect(
    deployAggregator({
      repoRoot: t.repo,
      remote: t.remote(),
      publicUrl: PUBLIC,
      fetch: t.fetch,
      checkout: t.checkout,
      tests: t.tests,
    }),
  ).rejects.toThrow("unexpected status 502");
});
