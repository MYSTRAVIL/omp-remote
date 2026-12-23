import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStatus } from "@omp-remote/agent/src/agent-status";
import { RELEASE_RECORD } from "@omp-remote/agent/src/build";
import { newAgentProblem, pointOmpAtRelay } from "../src/commands/install";
import {
  type Runner,
  type Source,
  buildRelease,
  currentReleaseBytes,
  listReleases,
  pruneReleases,
  readCurrentRelease,
  readSource,
  refuseDirtyTree,
  releaseDir,
  releaseEntry,
  releasesToPrune,
} from "../src/service/release";
import { type ServiceSwitch, switchService } from "../src/service/switch";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-install-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const text = (value: string) => Buffer.from(value, "utf8");
const read = (path: string) => readFile(path, "utf8");

/**
 * A service in `dir` whose supervisor, launcher and bridge hold "old", and a
 * switch to "new" ones. `events` records each step with what the supervisor
 * file held at that moment.
 */
async function serviceIn(
  dir: string,
  opts: { installed: boolean; healthy: boolean; failStart?: boolean },
) {
  const supervisor = join(dir, "omp-remote-supervisor.cmd");
  const launcher = join(dir, "Startup", "omp-remote.vbs");
  const bridge = join(dir, "extensions", "omp-remote-bridge.ts");
  const pointer = join(dir, "releases", "current.json");
  if (opts.installed) {
    await mkdir(join(dir, "Startup"), { recursive: true });
    await mkdir(join(dir, "extensions"), { recursive: true });
    await writeFile(supervisor, "old supervisor");
    await writeFile(launcher, "old launcher");
    await writeFile(bridge, "old bridge");
  }
  const events: string[] = [];
  const at = async (step: string): Promise<void> => {
    const held = existsSync(supervisor) ? await read(supervisor) : "none";
    events.push(`${step}: ${held}`);
  };
  let starts = 0;
  let stops = 0;
  const sw: ServiceSwitch = {
    definition: { path: supervisor, bytes: text("new supervisor") },
    files: [
      { path: launcher, bytes: text("new launcher") },
      { path: pointer, bytes: currentReleaseBytes("abc1234") },
      {
        path: bridge,
        bytes: text("new bridge"),
        backup: `${bridge}.bak-1700000000`,
      },
    ],
    stop: async () => {
      // The new files wait beside the live ones before anything stops.
      stops += 1;
      if (stops === 1) {
        expect(await read(`${supervisor}.new`)).toBe("new supervisor");
        expect(await read(`${bridge}.new`)).toBe("new bridge");
      }
      await at("stop");
    },
    whileStopped: () => at("while stopped"),
    start: async () => {
      starts++;
      await at("start");
      if (opts.failStart && starts === 1) throw new Error("wscript failed");
    },
    healthy: async () => {
      await at("health");
      return opts.healthy;
    },
    print: () => {},
  };
  return { sw, events, supervisor, launcher, bridge, pointer };
}

test("install builds and stages first, then stops, swaps and starts; a healthy service keeps the old files as backups", async () => {
  const dir = await tempDir();
  const svc = await serviceIn(dir, { installed: true, healthy: true });
  expect(await switchService(svc.sw)).toBe("healthy");
  expect(svc.events).toEqual([
    "stop: old supervisor",
    "while stopped: old supervisor",
    "start: new supervisor",
    "health: new supervisor",
  ]);
  expect(await read(svc.launcher)).toBe("new launcher");
  expect(await read(svc.bridge)).toBe("new bridge");
  expect(await readCurrentRelease(dir)).toBe("abc1234");
  expect(await read(`${svc.supervisor}.bak`)).toBe("old supervisor");
  expect(await read(`${svc.bridge}.bak-1700000000`)).toBe("old bridge");
  expect(existsSync(`${svc.supervisor}.new`)).toBe(false);
});

test("a new service that never turns healthy is stopped, and the old supervisor, launcher, bridge and release start again", async () => {
  const dir = await tempDir();
  const svc = await serviceIn(dir, { installed: true, healthy: false });
  expect(await switchService(svc.sw)).toBe("rolled-back");
  expect(svc.events).toEqual([
    "stop: old supervisor",
    "while stopped: old supervisor",
    "start: new supervisor",
    "health: new supervisor",
    "stop: new supervisor",
    "start: old supervisor",
  ]);
  expect(await read(svc.supervisor)).toBe("old supervisor");
  expect(await read(svc.launcher)).toBe("old launcher");
  expect(await read(svc.bridge)).toBe("old bridge");
  // There was no release pointer before (a service that ran the checkout).
  expect(existsSync(svc.pointer)).toBe(false);
  expect(await readCurrentRelease(dir)).toBeUndefined();
});

test("a new service that fails to start puts the old files back, starts the old one, and reports the failure", async () => {
  const dir = await tempDir();
  const svc = await serviceIn(dir, {
    installed: true,
    healthy: true,
    failStart: true,
  });
  await expect(switchService(svc.sw)).rejects.toThrow("wscript failed");
  expect(svc.events).toEqual([
    "stop: old supervisor",
    "while stopped: old supervisor",
    "start: new supervisor",
    "stop: new supervisor",
    "start: old supervisor",
  ]);
  expect(await read(svc.supervisor)).toBe("old supervisor");
  expect(await read(svc.bridge)).toBe("old bridge");
  expect(existsSync(`${svc.supervisor}.new`)).toBe(false);
});

test("a first install that never turns healthy stays in place: there is nothing to go back to", async () => {
  const dir = await tempDir();
  const svc = await serviceIn(dir, { installed: false, healthy: false });
  expect(await switchService(svc.sw)).toBe("unhealthy");
  expect(svc.events).toEqual([
    "stop: none",
    "while stopped: none",
    "start: new supervisor",
    "health: new supervisor",
  ]);
  expect(await read(svc.supervisor)).toBe("new supervisor");
});

test("a service that does not stop is left as it was", async () => {
  const dir = await tempDir();
  const svc = await serviceIn(dir, { installed: true, healthy: true });
  await expect(
    switchService({
      ...svc.sw,
      stop: async () => {
        throw new Error("the running omp-remote service did not stop");
      },
    }),
  ).rejects.toThrow("did not stop");
  expect(await read(svc.supervisor)).toBe("old supervisor");
  expect(await read(svc.bridge)).toBe("old bridge");
  expect(existsSync(`${svc.supervisor}.new`)).toBe(false);
  expect(existsSync(`${svc.bridge}.new`)).toBe(false);
});

const T0 = Date.parse("2026-11-13T10:00:00.000Z");

function status(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    pid: 4242,
    build: "1a2b3c4",
    version: "0.4.0",
    startedAt: "2026-11-13T10:00:01.000Z",
    uplink: "connected",
    since: "2026-11-13T10:00:02.000Z",
    updatedAt: "2026-11-13T10:00:02.000Z",
    ...overrides,
  };
}

test("the health gate wants the new agent, on the release's build, connected to the server", () => {
  const want = { startedAfter: T0, build: "1a2b3c4" };
  const alive = () => true;
  expect(newAgentProblem(status(), want, alive)).toBeUndefined();
  expect(newAgentProblem(undefined, want, alive)).toBe(
    "the new host-agent has not started",
  );
  // The old agent's file, still on disk from before the restart.
  expect(
    newAgentProblem(
      status({ startedAt: "2026-11-13T09:59:59.000Z" }),
      want,
      alive,
    ),
  ).toBe("the new host-agent has not started");
  // It wrote its file, then died.
  expect(newAgentProblem(status(), want, () => false)).toBe(
    "the new host-agent has not started",
  );
  expect(newAgentProblem(status({ build: "9f8e7d6" }), want, alive)).toBe(
    "the host-agent runs build 9f8e7d6, not the release's 1a2b3c4",
  );
  // Audit 2026-11-13 #6: an agent that never connects is not healthy.
  expect(newAgentProblem(status({ uplink: "retrying" }), want, alive)).toBe(
    "the host-agent has not connected to the server",
  );
  expect(newAgentProblem(status({ uplink: "starting" }), want, alive)).toBe(
    "the host-agent has not connected to the server",
  );
  expect(
    newAgentProblem(
      status({ uplink: "not-started", code: "pairing-not-found" }),
      want,
      alive,
    ),
  ).toBe(
    "the host-agent did not start its connection to the server (pairing-not-found)",
  );
});

function source(changes: string[] = []): Source {
  return {
    root: "/src/omp-remote",
    commit: "a".repeat(40),
    short: "aaaaaaa",
    build: "1a2b3c4",
    changes,
  };
}

test("install refuses a checkout with uncommitted changes, and --force installs the commit with a warning", () => {
  const warned: string[] = [];
  refuseDirtyTree(source(), false, (line) => warned.push(line));
  expect(warned).toEqual([]);

  const dirty = source([" M packages/agent/src/main.ts", "?? scratch.ts"]);
  expect(() => refuseDirtyTree(dirty, false, (l) => warned.push(l))).toThrow(
    "the checkout has uncommitted changes, and the service would run commit aaaaaaa without them; commit or stash them and rerun, or pass --force to install the commit as it is",
  );
  expect(warned).toEqual([
    "/src/omp-remote has uncommitted changes:",
    "   M packages/agent/src/main.ts",
    "  ?? scratch.ts",
  ]);

  warned.length = 0;
  refuseDirtyTree(dirty, true, (line) => warned.push(line));
  expect(warned[0]).toBe(
    "WARNING: --force: installing commit aaaaaaa. These uncommitted changes are NOT in it:",
  );
  const many = source(Array.from({ length: 13 }, (_, i) => `?? f${i}`));
  warned.length = 0;
  refuseDirtyTree(many, true, (line) => warned.push(line));
  expect(warned.at(-1)).toBe("  … and 3 more");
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

const realRun: Runner = async (argv, cwd) => {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(err);
  return out;
};

test("readSource reads HEAD, its agent build and what is not committed", async () => {
  const repo = await tempDir();
  git(repo, "init", "-q");
  await mkdir(join(repo, "packages"), { recursive: true });
  await writeFile(join(repo, "packages", "a.ts"), "1");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "agent");
  const agentCommit = git(repo, "rev-parse", "--short", "HEAD");
  await writeFile(join(repo, "README.md"), "docs");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "docs");
  const clean = await readSource(repo, realRun);
  expect(clean).toMatchObject({
    root: repo,
    commit: git(repo, "rev-parse", "HEAD"),
    short: git(repo, "rev-parse", "--short", "HEAD"),
    build: agentCommit,
    changes: [],
  });
  await writeFile(join(repo, "packages", "a.ts"), "2");
  await writeFile(join(repo, "scratch.ts"), "x");
  expect((await readSource(repo, realRun)).changes).toEqual([
    " M packages/a.ts",
    "?? scratch.ts",
  ]);
}, 300_000);

test("a release lives at <stateDir>/releases/<short commit>, named by nothing else", () => {
  const stateDir = join("/home/ada", ".omp-remote");
  expect(releaseDir(stateDir, "abc1234")).toBe(
    join(stateDir, "releases", "abc1234"),
  );
  expect(releaseEntry(releaseDir(stateDir, "abc1234"))).toBe(
    join(stateDir, "releases", "abc1234", "apps", "cli", "src", "main.ts"),
  );
  for (const bad of ["..", "abc/../x", "current.json", "ABC1234", ""])
    expect(() => releaseDir(stateDir, bad)).toThrow("named by its commit");
});

test("buildRelease checks the commit out, installs, builds the bridge, and marks the release complete last", async () => {
  const stateDir = await tempDir();
  const calls: string[] = [];
  const dir = releaseDir(stateDir, "aaaaaaa");
  const run: Runner = async (argv, cwd) => {
    calls.push(`${argv.join(" ")}${cwd === undefined ? "" : ` @${cwd}`}`);
    // The checkout is the one step that creates the release folder.
    if (argv.includes("worktree")) await mkdir(dir, { recursive: true });
    // Nothing is marked complete until every step ran.
    expect(existsSync(join(dir, RELEASE_RECORD))).toBe(false);
    return "";
  };
  const release = await buildRelease({
    source: source(),
    stateDir,
    bun: "bun",
    web: false,
    run,
    print: () => {},
    now: () => T0,
  });
  expect(calls).toEqual([
    `git -C /src/omp-remote worktree add --force --detach ${dir} ${"a".repeat(40)}`,
    `bun install --frozen-lockfile @${dir}`,
    `bun ${join(dir, "packages", "bridge", "build.ts")} @${join(dir, "packages", "bridge")}`,
  ]);
  expect(release).toMatchObject({
    name: "aaaaaaa",
    dir,
    build: "1a2b3c4",
    entry: releaseEntry(dir),
  });
  expect(JSON.parse(await read(join(dir, RELEASE_RECORD)))).toEqual({
    commit: "a".repeat(40),
    build: "1a2b3c4",
    createdAt: "2026-11-13T10:00:00.000Z",
  });

  // The same commit again: the complete release is reused, and only the
  // missing web app is built.
  calls.length = 0;
  await buildRelease({
    source: source(),
    stateDir,
    bun: "bun",
    web: true,
    run: async (argv, cwd) => {
      calls.push(`${argv.join(" ")} @${cwd}`);
      return "";
    },
    print: () => {},
  });
  expect(calls).toEqual([
    `bun run ${join(dir, "apps", "web", "build.ts")} @${dir}`,
  ]);
});

test("an incomplete release folder is removed and built again", async () => {
  const stateDir = await tempDir();
  const dir = releaseDir(stateDir, "aaaaaaa");
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, "half-done"), "");
  const calls: string[] = [];
  await buildRelease({
    source: source(),
    stateDir,
    bun: "bun",
    web: false,
    run: async (argv) => {
      calls.push(argv[0] === "git" ? `git ${argv[3]}` : (argv[1] ?? ""));
      if (argv.includes("worktree")) {
        // The old folder is gone before the checkout.
        expect(existsSync(join(dir, "half-done"))).toBe(false);
        await mkdir(dir, { recursive: true });
      }
      return "";
    },
    print: () => {},
  });
  expect(calls[0]).toBe("git worktree");
});

test("pruning keeps the newest releases, the running one and the one to roll back to", () => {
  const releases = [
    { name: "a000001", createdAt: 1 },
    { name: "a000002", createdAt: 2 },
    { name: "a000003", createdAt: 3 },
    { name: "a000004", createdAt: 4 },
    { name: "a000005", createdAt: 5 },
    { name: "a000006", createdAt: 0 },
  ];
  expect(releasesToPrune(releases, new Set(["a000005"]), 3)).toEqual([
    "a000001",
    "a000002",
    "a000006",
  ]);
  // The previous release survives a burst of newer ones.
  expect(
    releasesToPrune(releases, new Set(["a000005", "a000001"]), 3).sort(),
  ).toEqual(["a000002", "a000006"]);
});

test("pruneReleases deletes old release folders and leaves the pointer", async () => {
  const stateDir = await tempDir();
  for (const [i, name] of ["a000001", "a000002", "a000003"].entries()) {
    const dir = releaseDir(stateDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, RELEASE_RECORD),
      JSON.stringify({
        commit: "b".repeat(40),
        build: "1a2b3c4",
        createdAt: new Date(T0 + i).toISOString(),
      }),
    );
  }
  await writeFile(
    join(stateDir, "releases", "current.json"),
    currentReleaseBytes("a000003"),
  );
  const removed = await pruneReleases({
    stateDir,
    keep: new Set(["a000003", "a000001"]),
    kept: 1,
    run: async () => "",
    warn: () => {},
  });
  expect(removed).toEqual(["a000002"]);
  expect((await listReleases(stateDir)).map((r) => r.name).sort()).toEqual([
    "a000001",
    "a000003",
  ]);
  expect(await readCurrentRelease(stateDir)).toBe("a000003");
});

test("install points omp's collab.relayUrl at the loopback relay and says what changed", async () => {
  const sets: string[][] = [];
  const out: string[] = [];
  await pointOmpAtRelay("omp", 4317, (l) => out.push(l), {
    get: async () => "wss://omp-remote.example.test",
    set: async (...args) => {
      sets.push(args);
    },
  });
  expect(sets).toEqual([["omp", "collab.relayUrl", "ws://127.0.0.1:4317"]]);
  expect(out).toHaveLength(1);
  expect(out[0]).toContain(
    "wss://omp-remote.example.test -> ws://127.0.0.1:4317",
  );
});

test("install leaves a collab.relayUrl that already names the loopback relay alone", async () => {
  const sets: string[][] = [];
  const out: string[] = [];
  await pointOmpAtRelay("omp", 4317, (l) => out.push(l), {
    get: async () => "ws://localhost:4317",
    set: async (...args) => {
      sets.push(args);
    },
  });
  expect(sets).toEqual([]);
  expect(out.join("\n")).toContain("already the local relay");
});

test("install warns with the exact command when omp cannot be configured, and does not throw", async () => {
  const out: string[] = [];
  await pointOmpAtRelay("omp", 4400, (l) => out.push(l), {
    get: async () => undefined,
    set: async () => {
      throw new Error("spawn failed");
    },
  });
  expect(out).toHaveLength(1);
  expect(out[0]).toContain(
    "omp config set collab.relayUrl ws://127.0.0.1:4400",
  );
});
