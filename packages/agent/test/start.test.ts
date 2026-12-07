import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Config,
  loadConfig,
  saveConfig,
  secretPaths,
} from "@omp-remote/config";
import {
  type Identity,
  SealedChannel,
  type SessionKeys,
  clientSessionKeys,
  deviceTag,
  newIdentity,
} from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import {
  MachinesMsg,
  type SealedRefusal,
  clientProtocols,
  deviceRoute,
} from "@omp-remote/protocol";
import {
  IpcAuthError,
  IpcServer,
  connectIpc,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import { z } from "zod";
import { MachineStore } from "../../../apps/aggregator/src/machine-store";
import { startServer } from "../../../apps/aggregator/src/main";
import { writeCheapPassword } from "../../../apps/aggregator/test/helpers/password";
import { ipcEndpointProblem, startAgent } from "../src/main";
import { ManualScheduler } from "./manual-scheduler";

const enc = new TextEncoder();
const dec = new TextDecoder();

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

/** A fresh state dir and a private IPC endpoint, both set in the env. */
async function freshState(): Promise<{ dir: string; ipcPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-agent-start-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const id = Math.random().toString(36).slice(2);
  const ipcPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-start-${id}`
      : join(dir, "agent.sock");
  process.env.OMP_REMOTE_STATE_DIR = dir;
  process.env.OMP_REMOTE_IPC_PATH = ipcPath;
  return { dir, ipcPath };
}

test("startAgent fails with ipc-endpoint-in-use when another process owns its IPC endpoint", async () => {
  const { ipcPath } = await freshState();
  const squatter = new IpcServer();
  await squatter.listen(ipcPath);
  cleanups.push(() => squatter.close());

  const cfg = Config.parse({
    version: 1,
    machineId: "box",
    agent: { serverUrl: "http://127.0.0.1:1" },
  });
  await expect(startAgent(cfg)).rejects.toMatchObject({
    code: "ipc-endpoint-in-use",
  });
});

test("an agent started before its ipc-token file was rewritten admits bridges holding the new token and the old", async () => {
  const { dir, ipcPath } = await freshState();
  const cfg = Config.parse({
    version: 1,
    machineId: "box",
    agent: { serverUrl: "http://127.0.0.1:1" },
  });
  const agent = await startAgent(cfg);
  cleanups.push(() => agent.stop());
  const startedWith = await resolveIpcToken();
  // What a bridge loaded after something deleted the file does: it makes one.
  await rm(join(dir, "ipc-token"));
  const rewritten = await resolveIpcToken();
  expect(rewritten).not.toBe(startedWith);

  for (const token of [rewritten, startedWith])
    (await connectIpc(ipcPath, token)).close();
  const forged = await connectIpc(ipcPath, "F".repeat(43)).catch(
    (err: unknown) => err,
  );
  expect(forged).toBeInstanceOf(IpcAuthError);
  expect(forged).toMatchObject({ code: "token-rejected" });
});

test("startServer and startAgent from one config: the machine comes online on the router", async () => {
  const { dir } = await freshState();
  // What `init` leaves behind: this machine's token, a paired phone, a password.
  const machines = await MachineStore.load(secretPaths.machines);
  await writeFile(
    secretPaths.agentToken,
    await machines.issue("box", Date.now()),
  );
  const phone = await newIdentity();
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.trust({ id: "phone-1", publicKey: phone.publicKey });
  // Set a second back: a session issued in the same second as the password
  // (`iat` has second granularity) would count as issued before it.
  await writeCheapPassword(
    secretPaths.password,
    "correct horse",
    Date.now() - 1000,
  );

  const cfg = Config.parse({
    version: 1,
    machineId: "box",
    server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
    agent: { serverUrl: "http://127.0.0.1:8788" },
  });
  const server = await startServer(cfg);
  cleanups.push(() => server.stop());
  const http = `http://127.0.0.1:${server.port}`;

  // The owner signs in and attaches to the machine's route.
  const login = await fetch(`${http}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "correct horse" }),
  });
  const { token } = z.object({ token: z.string() }).parse(await login.json());
  const phoneSocket = new WebSocket(
    `ws://127.0.0.1:${server.port}/client`,
    clientProtocols(token),
  );
  cleanups.push(() => phoneSocket.close());
  const online = Promise.withResolvers<void>();
  phoneSocket.addEventListener("message", (ev) => {
    const msg = MachinesMsg.safeParse(JSON.parse(String(ev.data)));
    if (msg.success && msg.data.machineIds.includes("box")) online.resolve();
  });
  const opened = Promise.withResolvers<void>();
  phoneSocket.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  phoneSocket.send(JSON.stringify({ type: "attach", machineId: "box" }));

  // The agent section points at the port the server bound.
  const agent = await startAgent(
    Config.parse({ ...cfg, agent: { ...cfg.agent, serverUrl: http } }),
  );
  cleanups.push(() => agent.stop());
  await online.promise;
});

/** A paired device's end: its keys and the tag its route to `box` names. */
interface DeviceEnd {
  keys: SessionKeys;
  tag: string;
}

/** The end of `device`, paired with the host whose public key is `hostPub`. */
async function endOf(device: Identity, hostPub: string): Promise<DeviceEnd> {
  return {
    keys: await clientSessionKeys(device, hostPub),
    tag: await deviceTag(device.publicKey),
  };
}

/**
 * A device on its own `/client` socket to the server at `base`, attached to
 * `box` under its tag once the relay lists `box` online, with a sealed
 * channel on its route that has said nothing yet: whether the agent acks it
 * or refuses it.
 */
async function phoneOn(
  base: string,
  token: string,
  end: DeviceEnd,
): Promise<{
  channel: SealedChannel;
  ready: Promise<string>;
  refused: Promise<SealedRefusal>;
}> {
  const socket = new WebSocket(
    `${base.replace("http:", "ws:")}/client`,
    clientProtocols(token),
  );
  // Closed before the server stops: a client socket still open then has
  // crashed Bun on Windows.
  cleanups.push(async () => {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = Promise.withResolvers<void>();
    socket.addEventListener("close", () => closed.resolve(), { once: true });
    socket.close();
    await closed.promise;
  });
  const online = Promise.withResolvers<void>();
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  socket.addEventListener("message", (ev) => {
    const raw = String(ev.data);
    const machines = MachinesMsg.safeParse(JSON.parse(raw));
    if (!machines.success) deliver?.(enc.encode(raw));
    else if (machines.data.machineIds.includes("box")) online.resolve();
  });
  const opened = Promise.withResolvers<void>();
  socket.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  socket.send(
    JSON.stringify({ type: "attach", machineId: "box", device: end.tag }),
  );
  await online.promise;
  const ready = Promise.withResolvers<string>();
  const refused = Promise.withResolvers<SealedRefusal>();
  const channel = new SealedChannel(
    end.keys,
    {
      send: (bytes) => socket.send(dec.decode(bytes)),
      onBytes: (cb) => {
        deliver = cb;
      },
    },
    deviceRoute("box", end.tag),
    { role: "initiator", onRefused: refused.resolve },
  );
  channel.onReady(ready.resolve);
  return { channel, ready: ready.promise, refused: refused.promise };
}

/**
 * A server for `box` with this machine's agent token, a renewal of it the
 * server holds as a re-pair leaves it (`renewal`, not yet written to
 * `agent-token`), and a pairing store trusting `trusted` fresh devices,
 * oldest first, and the agent config that points at it (`phoneId` set when
 * given). `token` signs a device in; the agent's diagnostic lines are
 * collected from here on. The agent is not started.
 */
async function hostOf(
  trusted: number,
  phoneId?: (devices: readonly Identity[]) => string,
): Promise<{
  http: string;
  token: string;
  renewal: string;
  agentCfg: Config;
  hostPub: string;
  devices: Identity[];
  lines: string[];
}> {
  const { dir } = await freshState();
  const machines = await MachineStore.load(secretPaths.machines);
  await writeFile(
    secretPaths.agentToken,
    await machines.issue("box", Date.now()),
  );
  const renewal = await machines.renew("box");
  const devices: Identity[] = [];
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  for (let i = 0; i < trusted; i++) {
    const device = await newIdentity();
    devices.push(device);
    await pairing.trust({ id: device.publicKey, publicKey: device.publicKey });
  }
  if (phoneId !== undefined) {
    // A store the one-phone agent kept: no device carries a `pairedAt`.
    const raw = JSON.parse(await readFile(secretPaths.pairing, "utf8")) as {
      peers: { pairedAt?: string }[];
    };
    for (const peer of raw.peers) peer.pairedAt = undefined;
    await writeFile(secretPaths.pairing, JSON.stringify(raw));
  }
  // A second back: `iat` has second granularity.
  await writeCheapPassword(
    secretPaths.password,
    "correct horse",
    Date.now() - 1000,
  );
  const cfg = Config.parse({
    version: 1,
    machineId: "box",
    server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
    agent: {
      serverUrl: "http://127.0.0.1:8788",
      phoneId: phoneId?.(devices),
    },
  });
  // What `config.json` holds; the agent is pointed at the bound port, as
  // `run` does, without writing it there.
  await saveConfig(cfg);
  const server = await startServer(cfg);
  cleanups.push(() => server.stop());
  const http = `http://127.0.0.1:${server.port}`;
  const login = await fetch(`${http}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "correct horse" }),
  });
  const { token } = z.object({ token: z.string() }).parse(await login.json());

  const lines: string[] = [];
  for (const stream of ["log", "error"] as const) {
    const spy = spyOn(console, stream).mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    cleanups.push(() => spy.mockRestore());
  }
  return {
    http,
    token,
    renewal,
    agentCfg: Config.parse({
      ...cfg,
      agent: { ...cfg.agent, serverUrl: http },
    }),
    hostPub: pairing.self().publicKey,
    devices,
    lines,
  };
}

/** The records of `event` among the diagnostic `lines` (the server's too). */
function logged(lines: readonly string[], event: string): unknown[] {
  const Line = z.looseObject({ event: z.string() });
  return lines.flatMap((line) => {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return [];
    }
    const record = Line.safeParse(json);
    return record.success && record.data.event === event ? [record.data] : [];
  });
}

async function trust(device: Identity): Promise<void> {
  // `omp-remote pair`, in another process.
  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  await store.trust({ id: device.publicKey, publicKey: device.publicKey });
}

test("an agent serves every device the store trusts, each on its own route", async () => {
  const host = await hostOf(2);
  const agent = await startAgent(host.agentCfg);
  cleanups.push(() => agent.stop());
  for (const device of host.devices) {
    const phone = await phoneOn(
      host.http,
      host.token,
      await endOf(device, host.hostPub),
    );
    phone.channel.hello();
    await phone.ready;
  }
  expect(logged(host.lines, "uplink_devices")).toEqual([
    expect.objectContaining({
      devices: 2,
      added: await Promise.all(
        host.devices.map((device) => deviceTag(device.publicKey)),
      ),
      removed: [],
    }),
  ]);
});

test("a config that still names agent.phoneId keeps only the device it named, and drops phoneId from config.json", async () => {
  // The named device was paired first: the newer one is what the old agent
  // did not serve.
  const host = await hostOf(2, ([named]) => named?.publicKey ?? "");
  const [named] = host.devices;
  if (named === undefined) throw new Error("no devices");
  const agent = await startAgent(host.agentCfg);
  cleanups.push(() => agent.stop());

  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  expect(store.peers().map((peer) => peer.id)).toEqual([named.publicKey]);
  const saved = await loadConfig();
  expect(saved.agent?.phoneId).toBeUndefined();
  // Only phoneId went: not the server the agent was pointed at in memory.
  expect(saved.agent?.serverUrl).toBe("http://127.0.0.1:8788");
  expect(logged(host.lines, "uplink_phone_migrated")).toEqual([
    expect.objectContaining({ removed: 1 }),
  ]);

  const phone = await phoneOn(
    host.http,
    host.token,
    await endOf(named, host.hostPub),
  );
  phone.channel.hello();
  await phone.ready;
});

// These two tick the started agent's own store poll after `pair` writes the
// store, then await the device binding: no wait on the real poll interval.
test("a device paired while the agent runs is served without a restart, even when it says hello first", async () => {
  const host = await hostOf(1);
  const poll = new ManualScheduler();
  const agent = await startAgent(host.agentCfg, { pairingScheduler: poll });
  cleanups.push(() => agent.stop());
  const late = await newIdentity();
  const phone = await phoneOn(
    host.http,
    host.token,
    await endOf(late, host.hostPub),
  );
  phone.channel.hello();
  await trust(late);
  poll.tick();
  await phone.ready;
});

test("an agent started with no device starts its link once one is paired", async () => {
  const host = await hostOf(0);
  const poll = new ManualScheduler();
  const agent = await startAgent(host.agentCfg, { pairingScheduler: poll });
  cleanups.push(() => agent.stop());
  expect(logged(host.lines, "uplink_not_started")).toEqual([
    expect.objectContaining({ code: "pairing-not-found" }),
  ]);
  const device = await newIdentity();
  await trust(device);
  poll.tick();
  // `box` is listed online once the link starts.
  const phone = await phoneOn(
    host.http,
    host.token,
    await endOf(device, host.hostPub),
  );
  phone.channel.hello();
  await phone.ready;
});

test("a running agent moves to the token a re-pair renewed, without a restart, so the server can retire the old one", async () => {
  const host = await hostOf(1);
  const [device] = host.devices;
  if (device === undefined) throw new Error("no device");
  const poll = new ManualScheduler();
  const connected = Promise.withResolvers<void>();
  const redialled = Promise.withResolvers<void>();
  const agent = await startAgent(host.agentCfg, {
    pairingScheduler: poll,
    diagnostic: (event) => {
      if (event.event !== "uplink_connected") return;
      if (event.reconnected) redialled.resolve();
      else connected.resolve();
    },
  });
  cleanups.push(() => agent.stop());
  await connected.promise;
  const old = await readFile(secretPaths.agentToken, "utf8");
  // What `omp-remote pair` writes once the device confirms the codes.
  await writeFile(secretPaths.agentToken, host.renewal);
  poll.tick();
  await redialled.promise;
  // Only a dial with the renewal adopts it, and then the old token is refused.
  const probe = await fetch(`${host.http}/agent`, {
    headers: { authorization: `Bearer ${old}` },
  });
  expect(probe.status).toBe(401);
  await probe.text();
  const phone = await phoneOn(
    host.http,
    host.token,
    await endOf(device, host.hostPub),
  );
  phone.channel.hello();
  await phone.ready;
});

/** Run `body` with console.error captured; the lines it printed. */
async function warningsOf(body: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const warn = spyOn(console, "error").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    await body();
  } finally {
    warn.mockRestore();
  }
  return lines;
}

const agentOnly = Config.parse({
  version: 1,
  machineId: "box",
  agent: { serverUrl: "http://127.0.0.1:1" },
});

// Audit 2026-11-13 #12: the log said only `service-start-failed`.
test("a start failure logs and throws the cause, not only its code", async () => {
  const { ipcPath } = await freshState();
  const squatter = new IpcServer();
  await squatter.listen(ipcPath);
  cleanups.push(() => squatter.close());
  let failure: unknown;
  const lines = await warningsOf(() =>
    startAgent(agentOnly).catch((err: unknown) => {
      failure = err;
    }),
  );
  expect(failure).toMatchObject({
    code: "ipc-endpoint-in-use",
    message: `host-agent failed to start: ipc-endpoint-in-use (IPC endpoint already in use: ${ipcPath})`,
  });
  const logged = lines
    .map((line) => JSON.parse(line))
    .find((record) => record.event === "agent_start_failed");
  expect(logged).toMatchObject({
    code: "ipc-endpoint-in-use",
    detail: `IPC endpoint already in use: ${ipcPath}`,
  });
});

test("on Windows the IPC path must be a local named pipe", () => {
  for (const good of [
    "\\\\.\\pipe\\omp-remote-agent",
    "\\\\?\\pipe\\omp-remote-agent",
    "\\\\.\\PIPE\\a b",
  ])
    expect(ipcEndpointProblem(good, "win32")).toBeUndefined();
  // One backslash too few, a file path, a remote pipe, a nested name.
  for (const bad of [
    "\\.\\pipe\\omp-remote-agent",
    "\\\\.\\pipeomp-remote-agent",
    "C:\\Users\\ada\\agent.sock",
    "\\\\server\\pipe\\omp-remote-agent",
    "\\\\.\\pipe\\a\\b",
    "\\\\.\\pipe\\",
  ])
    expect(ipcEndpointProblem(bad, "win32")).toContain(
      "set OMP_REMOTE_IPC_PATH to one like \\\\.\\pipe\\omp-remote-agent",
    );
  // A Unix socket path is any path.
  expect(ipcEndpointProblem("/tmp/agent.sock", "linux")).toBeUndefined();
});

test.skipIf(process.platform !== "win32")(
  "an IPC path that is no named pipe stops the agent with a cause that names it",
  async () => {
    await freshState();
    process.env.OMP_REMOTE_IPC_PATH = "\\.\\pipe\\omp-remote-typo";
    let failure: unknown;
    const lines = await warningsOf(() =>
      startAgent(agentOnly).catch((err: unknown) => {
        failure = err;
      }),
    );
    expect(failure).toMatchObject({ code: "ipc-path-invalid" });
    expect(String(failure)).toContain('"\\.\\pipe\\omp-remote-typo"');
    expect(lines.join("\n")).toContain('"code":"ipc-path-invalid"');
  },
);
