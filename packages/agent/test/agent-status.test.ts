import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@omp-remote/config";
import pkg from "../package.json";
import {
  AgentStatusFile,
  agentStatusPath,
  readAgentStatus,
} from "../src/agent-status";
import { startAgent } from "../src/main";

const ENV_KEYS = ["OMP_REMOTE_STATE_DIR", "OMP_REMOTE_IPC_PATH"] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-agent-status-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const T0 = Date.parse("2026-11-13T10:00:00.000Z");

test("the status file follows the uplink: since moves only when the link's state does", async () => {
  const path = join(await tempDir(), "agent-status.json");
  let now = T0;
  const status = new AgentStatusFile({
    path,
    pid: 4242,
    build: { build: "1a2b3c4", version: "0.4.0" },
    now: () => now,
  });
  status.observe({ event: "uplink_started", machineId: "box" });
  await status.settled();
  expect(await readAgentStatus(path)).toEqual({
    pid: 4242,
    build: "1a2b3c4",
    version: "0.4.0",
    startedAt: "2026-11-13T10:00:00.000Z",
    uplink: "starting",
    since: "2026-11-13T10:00:00.000Z",
    updatedAt: "2026-11-13T10:00:00.000Z",
  });

  now = T0 + 5_000;
  status.observe({
    event: "uplink_connected",
    machineId: "box",
    reconnected: false,
  });
  // Events that say nothing about the link change nothing.
  status.observe({ event: "client_connected" });
  await status.settled();
  expect(await readAgentStatus(path)).toMatchObject({
    uplink: "connected",
    since: "2026-11-13T10:00:05.000Z",
  });

  now = T0 + 9_000;
  status.observe({
    event: "uplink_reconnect_scheduled",
    machineId: "box",
    retryDelayMs: 1000,
    code: "transport-closed",
  });
  now = T0 + 10_000;
  status.observe({
    event: "uplink_reconnect_scheduled",
    machineId: "box",
    retryDelayMs: 2000,
    code: "transport-closed",
  });
  await status.settled();
  expect(await readAgentStatus(path)).toMatchObject({
    uplink: "retrying",
    since: "2026-11-13T10:00:09.000Z",
    updatedAt: "2026-11-13T10:00:10.000Z",
  });

  status.observe({ event: "uplink_not_started", code: "pairing-not-found" });
  await status.settled();
  expect(await readAgentStatus(path)).toMatchObject({
    uplink: "not-started",
    code: "pairing-not-found",
  });
  status.observe({ event: "uplink_stopped", machineId: "box" });
  await status.settled();
  const stopped = await readAgentStatus(path);
  expect(stopped?.uplink).toBe("stopped");
  expect(stopped?.code).toBeUndefined();
});

test("a status file that is missing or not one reads as none", async () => {
  const dir = await tempDir();
  expect(await readAgentStatus(join(dir, "absent.json"))).toBeUndefined();
  const torn = join(dir, "torn.json");
  await writeFile(torn, '{"pid": 12');
  expect(await readAgentStatus(torn)).toBeUndefined();
  const foreign = join(dir, "foreign.json");
  await writeFile(foreign, JSON.stringify({ pid: "12", uplink: "up" }));
  expect(await readAgentStatus(foreign)).toBeUndefined();
});

test("a failed write is reported, and the next change writes again", async () => {
  const dir = await tempDir();
  // A directory where the file should be: every rename onto it fails.
  const path = join(dir, "agent-status.json");
  await Bun.write(join(path, "occupied"), "");
  let failures = 0;
  const status = new AgentStatusFile({
    path,
    pid: 1,
    build: { version: "0.4.0" },
    onSaveFailed: () => failures++,
  });
  status.observe({ event: "uplink_started", machineId: "box" });
  await status.settled();
  expect(failures).toBe(1);
  await rm(path, { recursive: true });
  status.observe({
    event: "uplink_connected",
    machineId: "box",
    reconnected: false,
  });
  await status.settled();
  expect((await readAgentStatus(path))?.uplink).toBe("connected");
});

test("startAgent writes the status file before it returns, naming its process and build", async () => {
  const dir = await tempDir();
  process.env.OMP_REMOTE_STATE_DIR = dir;
  process.env.OMP_REMOTE_IPC_PATH =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-status-${Math.random().toString(36).slice(2)}`
      : join(dir, "agent.sock");
  const agent = await startAgent(
    Config.parse({
      version: 1,
      machineId: "box",
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );
  cleanups.push(() => agent.stop());
  const status = await readAgentStatus(agentStatusPath());
  expect(status).toMatchObject({
    pid: process.pid,
    version: pkg.version,
    // This state dir never joined a server: the agent runs without a link.
    uplink: "not-started",
    code: "agent-token-not-found",
  });
  // The file is whole JSON, as a reader in another process sees it.
  expect(JSON.parse(await readFile(agentStatusPath(), "utf8")).pid).toBe(
    process.pid,
  );
});
