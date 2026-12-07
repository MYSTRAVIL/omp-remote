import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Config, loadConfig, secretPaths } from "@omp-remote/config";
import { newIdentity } from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import { ipcTokenPath, restrictToOwner } from "@omp-remote/protocol/ipc";
import {
  type AgentStatus,
  AgentStatusFile,
  agentStatusPath,
} from "../../../packages/agent/src/agent-status";
import { TESTED_OMP_VERSION } from "../../../packages/agent/src/collab/omp-cli";
import { COLLAB_RELAY_BANNER } from "../../../packages/agent/src/collab/relay-server";
import { startAgent } from "../../../packages/agent/src/main";
import { MachineStore } from "../../aggregator/src/machine-store";
import { startServer } from "../../aggregator/src/main";
import { writeCheapPassword } from "../../aggregator/test/helpers/password";
import { agentBuild, doctor, uplinkState } from "../src/commands/doctor";
import { type DoctorProbes, realProbes } from "../src/commands/doctor-probes";
import { main } from "../src/main";
import { bridgeInstallPath } from "../src/service/bridge";
import {
  currentReleaseBytes,
  currentReleasePath,
} from "../src/service/release";
import { cliDeps } from "./helpers/cli";

const ENV_KEYS = [
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_IPC_PATH",
  "HOME",
  "USERPROFILE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

/**
 * The home the test machine stands in for: doctor looks for the bridge under
 * it. Bun on Linux keeps the real home whatever `HOME` says, so it is passed
 * to doctor explicitly, never through the environment.
 */
let testHome = tmpdir();

/** A healthy one-box stack in a temp state dir: server + agent + paired phone + bridge file. */
async function healthyStack() {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-doctor-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.OMP_REMOTE_STATE_DIR = dir;
  testHome = dir;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.OMP_REMOTE_IPC_PATH =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-doctor-${Math.random().toString(36).slice(2)}`
      : join(dir, "agent.sock");
  await writeFile(join(dir, "session-secret"), "s".repeat(43), { mode: 0o600 });
  const machines = await MachineStore.load(secretPaths.machines);
  await writeFile(
    secretPaths.agentToken,
    await machines.issue("box", Date.now()),
    {
      mode: 0o600,
    },
  );
  // Windows ignores the mode: install's owner-only ACL is what doctor checks.
  if (process.platform === "win32")
    for (const secret of [secretPaths.sessionSecret, secretPaths.agentToken])
      expect(await restrictToOwner(secret)).toBeUndefined();
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.trust({
    id: "phone-1",
    publicKey: (await newIdentity()).publicKey,
  });
  await writeCheapPassword(secretPaths.password, "correct horse", Date.now());
  await writeFile(join(dir, "index.html"), "shell");
  const bridge = bridgeInstallPath(testHome);
  await mkdir(dirname(bridge), { recursive: true });
  await writeFile(bridge, "// bridge");
  // What install leaves: the service runs a release.
  await mkdir(join(dir, "releases"), { recursive: true });
  await writeFile(currentReleasePath(dir), currentReleaseBytes("1a2b3c4"));

  const base = Config.parse({
    version: 1,
    machineId: "box",
    server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
    agent: { serverUrl: "http://127.0.0.1:1" },
  });
  const server = await startServer(base);
  cleanups.push(() => server.stop());
  const cfg = Config.parse({
    ...base,
    server: {
      ...base.server,
      listen: { host: "127.0.0.1", port: server.port },
    },
    agent: { serverUrl: `http://127.0.0.1:${server.port}` },
  });
  const agent = await startAgent(cfg);
  cleanups.push(() => agent.stop());
  return { cfg, server, machines, dir };
}

/** A line the agent logs once it reaches the server. */
const UPLINK_CONNECTED =
  '{"timestamp":"2026-11-03T09:00:00.000Z","level":"info","component":"host.uplink","event":"uplink_connected","machineId":"box","reconnected":false}';

/** What a current agent logs once it listens: its build. */
const AGENT_LISTENING =
  '{"timestamp":"2026-11-03T09:00:00.000Z","level":"info","component":"host","event":"agent_listening","build":"1a2b3c4","version":"0.4.0"}';

/** What a running, connected agent writes to agent-status.json. */
function agentStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    pid: process.pid,
    build: "1a2b3c4",
    version: "0.4.0",
    startedAt: "2026-11-03T09:00:00.000Z",
    uplink: "connected",
    since: "2026-11-03T09:00:01.000Z",
    updatedAt: "2026-11-03T09:00:01.000Z",
    ...overrides,
  };
}

/** Probes for a machine where omp, the bridge, the service and the agent are all fine. */
function healthyProbes(overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    ompVersion: async () => `omp/${TESTED_OMP_VERSION}`,
    ompConfig: async () => undefined,
    env: () => undefined,
    freshBridge: async () => "// bridge",
    bridgePath: () => bridgeInstallPath(testHome),
    serviceInstalled: () => true,
    agentStatus: async () => agentStatus(),
    agentLog: async () => `${AGENT_LISTENING}\n${UPLINK_CONNECTED}`,
    checkoutBuild: async () => "1a2b3c4",
    vscodeHandler: () => ({
      v: 1,
      extension: "mystravil.omp-manager",
      version: "0.4.0",
      launcher: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      updatedAt: 1_794_700_000_000,
    }),
    fetch,
    ...overrides,
  };
}

async function runDoctor(
  cfg: Config,
  probes: Partial<DoctorProbes> = {},
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await doctor({
    load: async () => cfg,
    print: (l) => lines.push(l),
    probes: healthyProbes(probes),
  });
  return { code, lines };
}

test("a healthy stack passes every check", async () => {
  const { cfg } = await healthyStack();
  const { code, lines } = await runDoctor(cfg);
  expect(lines.filter((l) => !l.startsWith("ok "))).toEqual([]);
  expect(code).toBe(0);
});

test("a stopped server fails the server check with a fix", async () => {
  const { cfg, server } = await healthyStack();
  await server.stop();
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(lines.find((l) => l.startsWith("FAIL server answers"))).toContain(
    "omp-remote run",
  );
});

test("a secret other accounts can read fails and names the fix", async () => {
  const { cfg } = await healthyStack();
  // Recreated without restricting it, as a rename over the file would: it
  // takes the state dir's inherited ACL on Windows, a 0644 mode on Unix.
  await rm(secretPaths.sessionSecret);
  await writeFile(secretPaths.sessionSecret, "s".repeat(43));
  if (process.platform !== "win32")
    await chmod(secretPaths.sessionSecret, 0o644);
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(lines.find((l) => l.startsWith("FAIL session secret"))).toEndWith(
    process.platform === "win32"
      ? "→ omp-remote install re-applies owner-only access"
      : `→ chmod 600 ${secretPaths.sessionSecret}`,
  );
});

test("a pairing store other accounts can read fails: it holds the host's secret key", async () => {
  const { cfg } = await healthyStack();
  const store = await readFile(secretPaths.pairing, "utf8");
  await rm(secretPaths.pairing);
  await writeFile(secretPaths.pairing, store);
  if (process.platform !== "win32") await chmod(secretPaths.pairing, 0o644);
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(lines.find((l) => l.startsWith("FAIL pairing keys"))).toEndWith(
    process.platform === "win32"
      ? "→ omp-remote install re-applies owner-only access"
      : `→ chmod 600 ${secretPaths.pairing}`,
  );
});

// `join --force` would rewrite a host's config as agent-only; `pair` keeps it.
test("a machine token the server does not accept fails and names omp-remote pair", async () => {
  const { cfg } = await healthyStack();
  // Well-formed, but never issued: what a revoked token looks like to the server.
  await writeFile(secretPaths.agentToken, "A".repeat(43), { mode: 0o600 });
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(
    lines.find((l) => l.startsWith("FAIL machine accepted by server")),
  ).toEndWith("→ omp-remote pair");
});

test("a missing machine token fails both token checks and names omp-remote pair", async () => {
  const { cfg } = await healthyStack();
  await rm(secretPaths.agentToken);
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  const failures = lines.filter((l) => l.startsWith("FAIL machine"));
  expect(failures).toHaveLength(2);
  for (const line of failures) expect(line).toEndWith("→ omp-remote pair");
});

test("a missing config is one FAIL line", async () => {
  const lines: string[] = [];
  const code = await doctor({
    load: async () => {
      throw new Error("no config at x; run `omp-remote init`");
    },
    print: (l) => lines.push(l),
  });
  expect(code).toBe(1);
  expect(lines).toEqual(["FAIL config: no config at x; run `omp-remote init`"]);
});

test("paired devices passes with the device count", async () => {
  const { cfg } = await healthyStack();
  expect(find((await runDoctor(cfg)).lines, "ok   paired devices")).toBe(
    "ok   paired devices: 1 device",
  );
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.trust({
    id: "phone-2",
    publicKey: (await newIdentity()).publicKey,
  });
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(0);
  expect(lines).toContain("ok   paired devices: 2 devices");
});

test("a pairing store that trusts no device fails and names omp-remote pair", async () => {
  const { cfg } = await healthyStack();
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.remove("phone-1");
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(find(lines, "FAIL paired devices")).toEndWith("→ omp-remote pair");
});

const find = (lines: string[], prefix: string) =>
  lines.find((l) => l.startsWith(prefix));

test("a stopped server skips the machine-token probe instead of failing it too", async () => {
  const { cfg, server } = await healthyStack();
  await server.stop();
  const { lines } = await runDoctor(cfg);
  expect(find(lines, "FAIL server answers")).toBeDefined();
  expect(find(lines, "skip machine accepted by server")).toBeDefined();
  expect(find(lines, "FAIL machine accepted")).toBeUndefined();
});

test("an omp that cannot run fails and names agent.ompBin; an old one warns", async () => {
  const { cfg } = await healthyStack();
  const missing = await runDoctor(cfg, { ompVersion: async () => undefined });
  expect(missing.code).toBe(1);
  expect(find(missing.lines, "FAIL omp")).toContain("agent.ompBin");
  const old = await runDoctor(cfg, { ompVersion: async () => "omp/18.0.3" });
  expect(old.code).toBe(0);
  expect(find(old.lines, "WARN omp")).toContain("omp update");
});

test("an omp newer than the tested one warns; the tested one and older ones above the minimum pass", async () => {
  const { cfg } = await healthyStack();
  const tested = `omp/${TESTED_OMP_VERSION}`;
  const equal = await runDoctor(cfg, { ompVersion: async () => tested });
  expect(equal.lines).toContain(`ok   omp: ${tested}`);
  // With Collab on: without it, an omp before 19.4.3 warns (next test).
  const collab = Config.parse({
    ...cfg,
    agent: { ...cfg.agent, collab: true },
  });
  const older = await runDoctor(collab, {
    ompVersion: async () => "omp/18.16.0",
  });
  expect(older.lines).toContain("ok   omp: omp/18.16.0");
  const [major, minor, patch] = TESTED_OMP_VERSION.split(".").map(Number);
  const newerVersion = `${major}.${minor}.${(patch ?? 0) + 1}`;
  const newer = await runDoctor(cfg, {
    ompVersion: async () => `omp/${newerVersion}`,
  });
  expect(newer.code).toBe(0);
  expect(find(newer.lines, "WARN omp")).toContain(
    `${newerVersion} is newer than ${TESTED_OMP_VERSION}, the omp this omp-remote release was tested with → update omp-remote, or report what breaks`,
  );
});

test("without Collab, an omp older than 19.4.3 warns that the phone cannot answer tool approvals", async () => {
  const { cfg } = await healthyStack();
  const ipcFeed = await runDoctor(cfg, {
    ompVersion: async () => "omp/19.4.2",
  });
  expect(ipcFeed.code).toBe(0);
  expect(find(ipcFeed.lines, "WARN omp")).toContain(
    "omp/19.4.2 is older than 19.4.3, so the phone cannot answer tool approvals in sessions without Collab; they wait at the terminal → omp update",
  );
  const collab = Config.parse({
    ...cfg,
    agent: { ...cfg.agent, collab: true },
  });
  const inCollab = await runDoctor(collab, {
    ompVersion: async () => "omp/19.4.2",
  });
  expect(inCollab.lines).toContain("ok   omp: omp/19.4.2");
});

test("a leftover OMP_REMOTE_APPROVAL warns that omp's --approval-mode decides now; unset or empty does not", async () => {
  const { cfg } = await healthyStack();
  const set = await runDoctor(cfg, {
    env: (name) => (name === "OMP_REMOTE_APPROVAL" ? "1" : undefined),
  });
  expect(set.code).toBe(0);
  const warning = find(set.lines, "WARN approval gate");
  expect(warning).toContain("OMP_REMOTE_APPROVAL is set");
  expect(warning).toContain("--approval-mode");
  const empty = await runDoctor(cfg, {
    env: (name) => (name === "OMP_REMOTE_APPROVAL" ? "" : undefined),
  });
  expect(empty.lines.filter((l) => !l.startsWith("ok "))).toEqual([]);
  const unset = await runDoctor(cfg);
  expect(unset.lines.filter((l) => !l.startsWith("ok "))).toEqual([]);
});

test("the vscode check names omp-manager's version, warns when agent.spawnIn is vscode without it, and is skipped otherwise", async () => {
  const { cfg } = await healthyStack();
  const installed = await runDoctor(cfg);
  expect(installed.lines).toContain("ok   vscode: omp-manager 0.4.0");
  const absent = await runDoctor(cfg, { vscodeHandler: () => undefined });
  expect(absent.code).toBe(0);
  expect(find(absent.lines, "skip vscode")).toBeDefined();
  const wanted = await runDoctor(
    Config.parse({ ...cfg, agent: { ...cfg.agent, spawnIn: "vscode" } }),
    { vscodeHandler: () => undefined },
  );
  expect(wanted.code).toBe(0);
  expect(find(wanted.lines, "WARN vscode")).toEndWith(
    "install the omp-manager VS Code extension 0.4.0 or later and open a VS Code window once",
  );
});

test("a bridge that differs from a fresh build warns, saying open omp sessions keep the old one", async () => {
  const { cfg } = await healthyStack();
  const { code, lines } = await runDoctor(cfg, {
    freshBridge: async () => "// a newer bridge",
  });
  expect(code).toBe(0);
  const warning = find(lines, "WARN omp bridge extension");
  expect(warning).toContain("omp-remote install");
  expect(warning).toContain("restart open omp sessions");
  // Where no bridge can be built to compare with, the installed file passes.
  const unbuildable = await runDoctor(cfg, {
    freshBridge: async () => undefined,
  });
  expect(unbuildable.lines).toContain("ok   omp bridge extension");
});

test("a service that was never installed warns that omp-remote stops with the terminal", async () => {
  const { cfg } = await healthyStack();
  const { code, lines } = await runDoctor(cfg, {
    serviceInstalled: () => false,
  });
  expect(code).toBe(0);
  expect(find(lines, "WARN service installed")).toContain("omp-remote install");
});

// Audit 2026-11-13 #1: production ran the checkout's working tree.
test("a service installed before releases warns that it runs the working tree; one on a release names it", async () => {
  const { cfg, dir } = await healthyStack();
  expect((await runDoctor(cfg)).lines).toContain(
    "ok   service installed: runs release 1a2b3c4",
  );
  await rm(currentReleasePath(dir));
  const legacy = await runDoctor(cfg);
  expect(legacy.code).toBe(0);
  expect(find(legacy.lines, "WARN service installed")).toContain(
    "runs this checkout's working tree",
  );
});

// Audit 2026-11-13 #6: a busy log pushed the agent's lines out of the tail.
test("the agent's status file decides whether it is connected, whatever the log holds", async () => {
  const { cfg } = await healthyStack();
  const quietLog = { agentLog: async () => "" };
  const connected = await runDoctor(cfg, quietLog);
  expect(connected.lines).toContain("ok   agent connected to server");
  expect(find(connected.lines, "ok   agent build")).toContain(
    "build 1a2b3c4, v0.4.0",
  );
  const retrying = await runDoctor(cfg, {
    ...quietLog,
    agentStatus: async () => agentStatus({ uplink: "retrying" }),
  });
  expect(find(retrying.lines, "WARN agent connected to server")).toContain(
    "retrying",
  );
  const starting = await runDoctor(cfg, {
    ...quietLog,
    agentStatus: async () => agentStatus({ uplink: "starting" }),
  });
  expect(find(starting.lines, "WARN agent connected to server")).toContain(
    "has not reached the server yet",
  );
  const notStarted = await runDoctor(cfg, {
    ...quietLog,
    agentStatus: async () =>
      agentStatus({ uplink: "not-started", code: "pairing-not-found" }),
  });
  expect(notStarted.code).toBe(1);
  expect(find(notStarted.lines, "FAIL agent connected to server")).toBe(
    "FAIL agent connected to server: the agent did not start its connection (pairing-not-found) → omp-remote pair; the running agent connects within a few seconds",
  );
});

test("the status probe reads the file the agent writes, and ignores one whose process is gone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-doctor-status-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.OMP_REMOTE_STATE_DIR = dir;
  expect(await realProbes.agentStatus()).toBeUndefined();
  const live = new AgentStatusFile({
    path: agentStatusPath(),
    pid: process.pid,
    build: { build: "1a2b3c4", version: "0.4.0" },
  });
  live.observe({
    event: "uplink_connected",
    machineId: "box",
    reconnected: false,
  });
  await live.settled();
  expect(await realProbes.agentStatus()).toMatchObject({
    pid: process.pid,
    build: "1a2b3c4",
    uplink: "connected",
  });
  // A crashed agent's file: its process exited.
  const gone = Bun.spawn([process.execPath, "-e", ""]);
  await gone.exited;
  const stale = new AgentStatusFile({
    path: agentStatusPath(),
    pid: gone.pid,
    build: { build: "1a2b3c4", version: "0.4.0" },
  });
  stale.observe({
    event: "uplink_connected",
    machineId: "box",
    reconnected: false,
  });
  await stale.settled();
  expect(await realProbes.agentStatus()).toBeUndefined();
});

test("an agent without a status file falls back to its log to say whether it is connected", async () => {
  const { cfg } = await healthyStack();
  const noStatus = { agentStatus: async () => undefined };
  const connected = await runDoctor(cfg, noStatus);
  expect(connected.lines).toContain("ok   agent connected to server");
  const retrying = await runDoctor(cfg, {
    ...noStatus,
    agentLog: async () =>
      `${UPLINK_CONNECTED}\n{"event":"uplink_reconnect_scheduled","code":"transport-closed"}`,
  });
  expect(find(retrying.lines, "WARN agent connected to server")).toContain(
    "retrying",
  );
  const notStarted = await runDoctor(cfg, {
    ...noStatus,
    agentLog: async () =>
      '{"event":"uplink_not_started","code":"pairing-not-found"}',
  });
  expect(notStarted.code).toBe(1);
  expect(find(notStarted.lines, "FAIL agent connected to server")).toContain(
    "omp-remote pair",
  );
  const noLog = await runDoctor(cfg, {
    ...noStatus,
    agentLog: async () => undefined,
  });
  expect(find(noLog.lines, "skip agent connected to server")).toBeDefined();
  expect(noLog.code).toBe(0);
});

test("doctor names the running agent's build, and warns when the checkout's agent code moved on", async () => {
  const { cfg } = await healthyStack();
  const same = await runDoctor(cfg);
  expect(find(same.lines, "ok   agent build")).toContain(
    "build 1a2b3c4, v0.4.0",
  );
  const moved = await runDoctor(cfg, { checkoutBuild: async () => "9f8e7d6" });
  expect(moved.code).toBe(0);
  expect(find(moved.lines, "WARN agent build")).toContain("omp-remote install");
  // Without a status file, the log's agent_listening line names it.
  const logged = await runDoctor(cfg, { agentStatus: async () => undefined });
  expect(find(logged.lines, "ok   agent build")).toContain(
    "build 1a2b3c4, v0.4.0",
  );
  // An older agent logs no build: nothing to say, nothing to flag.
  const older = await runDoctor(cfg, {
    agentStatus: async () => undefined,
    agentLog: async () => `{"event":"agent_listening"}\n${UPLINK_CONNECTED}`,
  });
  expect(find(older.lines, "skip agent build")).toBeDefined();
  expect(older.code).toBe(0);
  // Outside git there is nothing to compare with: the running build shows.
  const noGit = await runDoctor(cfg, { checkoutBuild: async () => undefined });
  expect(find(noGit.lines, "ok   agent build")).toContain("1a2b3c4");
});

test("agentBuild: the latest agent_listening line names it, and a restart clears it until the new process logs one", () => {
  const supervisor =
    "[01.01.2026 10:00] omp-remote supervisor: starting omp-remote run (run #2)";
  const first = AGENT_LISTENING.replace("1a2b3c4", "aaaaaaa");
  expect(agentBuild(`${first}\n${AGENT_LISTENING}`)).toEqual({
    build: "1a2b3c4",
    version: "0.4.0",
  });
  expect(agentBuild(`${AGENT_LISTENING}\n${supervisor}`)).toBeUndefined();
  expect(agentBuild(`${AGENT_LISTENING}\n${supervisor}\n${first}`)?.build).toBe(
    "aaaaaaa",
  );
  expect(agentBuild("not json\n{broken")).toBeUndefined();
});

test("uplinkState: a restart clears an earlier connection until the new process connects", () => {
  const supervisor =
    "[01.01.2026 10:00] omp-remote supervisor: starting omp-remote run (run #2)";
  expect(uplinkState(`${UPLINK_CONNECTED}\n${supervisor}`)).toEqual({
    state: "unknown",
  });
  expect(
    uplinkState(`${UPLINK_CONNECTED}\n${supervisor}\n${UPLINK_CONNECTED}`),
  ).toEqual({ state: "connected" });
});

test("an agent of another state dir on the same endpoint is not mistaken for this one", async () => {
  const { cfg, dir } = await healthyStack();
  // This state dir: a copy of the agent's with its own IPC token. The agent
  // on the endpoint keeps reading the token file of the dir it started from.
  const other = await mkdtemp(join(tmpdir(), "omp-remote-doctor-other-"));
  cleanups.push(() => rm(other, { recursive: true, force: true }));
  // On Linux the agent's endpoint is a socket in `dir`, which cannot be copied.
  await cp(dir, other, {
    recursive: true,
    filter: async (src) => !(await stat(src)).isSocket(),
  });
  process.env.OMP_REMOTE_STATE_DIR = other;
  await writeFile(ipcTokenPath(), "B".repeat(43), { mode: 0o600 });
  const { code, lines } = await runDoctor(cfg);
  expect(code).toBe(1);
  expect(find(lines, "FAIL host-agent running")).toContain(
    "belongs to a different omp-remote",
  );
  // And the log check does not vouch for an agent that is not ours.
  expect(find(lines, "skip agent connected to server")).toBeDefined();
});

test("a state dir whose agent never ran has no host-agent, whoever holds the pipe", async () => {
  const { cfg } = await healthyStack();
  await rm(ipcTokenPath());
  const { lines } = await runDoctor(cfg);
  expect(find(lines, "FAIL host-agent running")).toContain("never started");
});

test("right after init, doctor passes: one warning says to run omp-remote, and nothing that needs the first run or install fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-doctor-fresh-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.OMP_REMOTE_STATE_DIR = dir;
  testHome = dir;
  process.env.OMP_REMOTE_IPC_PATH = join(dir, "never.sock");
  const { deps } = cliDeps({ readStdin: async () => "correct horse battery" });
  expect(
    await main(
      ["init", "--role", "host", "--name", "box", "--password-stdin"],
      deps,
    ),
  ).toBe(0);

  const { code, lines } = await runDoctor(await loadConfig());

  expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual([]);
  expect(code).toBe(0);
  expect(find(lines, "WARN first run")).toContain("omp-remote run");
  expect(find(lines, "skip omp bridge extension")).toContain(
    "omp-remote install",
  );
});

test("a public URL this machine cannot verify warns and says where to look, and never fails doctor (so never blocks install's health wait)", async () => {
  const { cfg } = await healthyStack();
  const publicCfg = Config.parse({
    ...cfg,
    server: { ...cfg.server, publicUrl: "https://omp.example.test" },
  });
  const proxied = (reply: () => Response | Promise<Response>) =>
    (async (input, init) =>
      String(input).startsWith("https://omp.example.test")
        ? reply()
        : fetch(input, init)) as typeof fetch;
  const ok = await runDoctor(publicCfg, {
    fetch: proxied(() => Response.json({ password: true, passkey: true })),
  });
  expect(ok.lines).toContain("ok   public URL");
  const badGateway = await runDoctor(publicCfg, {
    fetch: proxied(() => new Response("bad gateway", { status: 502 })),
  });
  expect(badGateway.code).toBe(0);
  expect(find(badGateway.lines, "WARN public URL")).toContain("upstream");
  const notOurs = await runDoctor(publicCfg, {
    fetch: proxied(() => new Response("<html>welcome to nginx</html>")),
  });
  expect(notOurs.code).toBe(0);
  expect(find(notOurs.lines, "WARN public URL")).toContain(
    "not with omp-remote",
  );
  const down = await runDoctor(publicCfg, {
    fetch: proxied(() => {
      throw new Error("Unable to connect");
    }),
  });
  expect(down.code).toBe(0);
  expect(find(down.lines, "WARN public URL")).toContain("cannot reach");
});

/** A machine with collab on; `relayFetch(reply)` is a fetch whose loopback relay port answers with `reply`. */
async function collabStack() {
  const { cfg } = await healthyStack();
  const collabCfg = Config.parse({
    ...cfg,
    agent: { ...cfg.agent, collab: true },
  });
  const port = collabCfg.agent?.collabRelayPort ?? 0;
  const relay = `http://127.0.0.1:${port}/`;
  const relayFetch = (reply: () => Response | Promise<Response>) =>
    ((input, init) =>
      String(input) === relay ? reply() : fetch(input, init)) as typeof fetch;
  return { cfg: collabCfg, port, relayFetch };
}

const relayBanner = () => new Response(COLLAB_RELAY_BANNER, { status: 404 });

test("collab on with omp pointed at another relay warns and names the fix", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  const { code, lines } = await runDoctor(cfg, {
    fetch: relayFetch(relayBanner),
    ompConfig: async () => "wss://omp-remote.example.test",
  });
  expect(code).toBe(0);
  const warning = find(lines, "WARN collab:");
  expect(warning).toContain("wss://omp-remote.example.test");
  expect(warning).toContain("omp-remote install");
  expect(warning).toContain(
    `omp config set collab.relayUrl ws://127.0.0.1:${port}`,
  );
  expect(find(lines, "ok   collab relay")).toBeDefined();
});

test("collab on with a relayUrl omp-remote cannot read warns", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  const { code, lines } = await runDoctor(cfg, {
    fetch: relayFetch(relayBanner),
    ompConfig: async () => undefined,
  });
  expect(code).toBe(0);
  const warning = find(lines, "WARN collab:");
  expect(warning).toContain("cannot read");
  expect(warning).toContain(
    `omp config set collab.relayUrl ws://127.0.0.1:${port}`,
  );
});

test("collab on with omp on the loopback relay and the relay answering passes", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  for (const host of ["127.0.0.1", "localhost"]) {
    const { code, lines } = await runDoctor(cfg, {
      fetch: relayFetch(relayBanner),
      ompConfig: async () => `ws://${host}:${port}`,
    });
    expect(code).toBe(0);
    expect(lines.filter((l) => !l.startsWith("ok "))).toEqual([]);
    expect(find(lines, "ok   collab:")).toContain("OMP_REMOTE_MODE=collab");
    expect(find(lines, "ok   collab relay")).toBeDefined();
  }
});

test("collab on with another program on the relay port warns and names agent.collabRelayPort", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  for (const reply of [
    () => new Response("<html>welcome</html>"),
    () => new Response("not found", { status: 404 }),
  ]) {
    const { code, lines } = await runDoctor(cfg, {
      fetch: relayFetch(reply),
      ompConfig: async () => `ws://127.0.0.1:${port}`,
    });
    expect(code).toBe(0);
    const warning = find(lines, "WARN collab relay");
    expect(warning).toContain(`127.0.0.1:${port}`);
    expect(warning).toContain("agent.collabRelayPort");
    expect(warning).toContain("collab_relay_failed");
  }
});

test("collab on with nothing on the relay port warns and points at the service log", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  const { code, lines } = await runDoctor(cfg, {
    fetch: relayFetch(() => {
      throw new Error("Unable to connect");
    }),
    ompConfig: async () => `ws://127.0.0.1:${port}`,
  });
  expect(code).toBe(0);
  expect(find(lines, "WARN collab relay")).toContain("collab_relay_failed");
});

test("collab on with the host-agent down skips the relay probe instead of warning twice", async () => {
  const { cfg, port, relayFetch } = await collabStack();
  await rm(ipcTokenPath());
  const { lines } = await runDoctor(cfg, {
    fetch: relayFetch(() => {
      throw new Error("Unable to connect");
    }),
    ompConfig: async () => `ws://127.0.0.1:${port}`,
  });
  expect(find(lines, "FAIL host-agent running")).toBeDefined();
  expect(find(lines, "skip collab relay")).toBeDefined();
  expect(find(lines, "WARN collab relay")).toBeUndefined();
});
