import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MachineStore } from "@omp-remote/aggregator/src/machine-store";
import {
  Config,
  loadConfig,
  saveConfig,
  secretPaths,
} from "@omp-remote/config";
import {
  newIdentity,
  pairingConfirmation,
  phoneCommitment,
} from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import {
  MachinesMsg,
  PairClaimResponse,
  clientProtocols,
} from "@omp-remote/protocol";
import { z } from "zod";
import { writeCheapPassword } from "../../aggregator/test/helpers/password";
import type { CliDeps } from "../src/deps";
import { main } from "../src/main";
import { bridgeInstallPath } from "../src/service/bridge";
import { cleanUp, cleanups, cliDeps, freshState, tempDir } from "./helpers/cli";

afterEach(cleanUp);

const PASSWORD = "correct horse battery";

test("run starts server and agent from one config; the machine comes online; stop ends both", async () => {
  const dir = await freshState();
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  // What init and a pairing leave behind: a machine token, a trusted phone, a password.
  const machines = await MachineStore.load(secretPaths.machines);
  await writeFile(
    secretPaths.agentToken,
    await machines.issue("box", Date.now()),
  );
  const phone = await newIdentity();
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.trust({ id: phone.publicKey, publicKey: phone.publicKey });
  // A second back: `iat` has second granularity.
  await writeCheapPassword(secretPaths.password, PASSWORD, Date.now() - 1000);
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
      // Nothing listens here: the in-process agent must dial the bound port.
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );

  const stop = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<string>();
  const { deps, err } = cliDeps({ stopRequested: () => stop.promise });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    const url = /^\s+(http:\/\/127\.0\.0\.1:\d+)\s/.exec(text)?.[1];
    if (url !== undefined) listening.resolve(url);
  };
  const running = main(["run"], deps);
  const base = await Promise.race([
    listening.promise,
    running.then((code) => {
      throw new Error(`run exited ${code}: ${err.join(" ")}`);
    }),
  ]);

  // The owner signs in, attaches to the machine's route and asks who is online.
  const login = await fetch(`${base}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const { token } = z.object({ token: z.string() }).parse(await login.json());
  const socket = new WebSocket(
    `${base.replace("http:", "ws:")}/client`,
    clientProtocols(token),
  );
  const closed = Promise.withResolvers<void>();
  socket.addEventListener("close", () => closed.resolve(), { once: true });
  const online = Promise.withResolvers<void>();
  socket.addEventListener("message", (ev) => {
    const msg = MachinesMsg.safeParse(JSON.parse(String(ev.data)));
    if (msg.success && msg.data.machineIds.includes("box")) online.resolve();
  });
  const opened = Promise.withResolvers<void>();
  socket.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  // Attach first so a later registration is announced; `list` covers an earlier one.
  socket.send(JSON.stringify({ type: "attach", machineId: "box" }));
  socket.send(JSON.stringify({ type: "list" }));
  await online.promise;

  // Close the phone first: a client socket still open when its server stops
  // has crashed Bun 1.4.2 (segfault in the next test file) on Windows.
  socket.close();
  await closed.promise;
  stop.resolve();
  expect(await running).toBe(0);
  expect(err).toEqual([]);
  await expect(fetch(`${base}/auth/methods`)).rejects.toThrow();
});

test("run shows a fresh pairing code when one expires and keeps serving until stopped", async () => {
  const dir = await freshState();
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  await writeCheapPassword(secretPaths.password, PASSWORD, Date.now() - 1000);
  // No machine token yet: run must pair a phone before the agent can start.
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );

  const stop = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<string>();
  const reissued = Promise.withResolvers<void>();
  const codes: string[] = [];
  let skew = 0;
  const { deps, out, err } = cliDeps({
    stopRequested: () => stop.promise,
    now: () => Date.now() + skew,
    // The first code's wait jumps past its lifetime; the second one's never ends.
    sleep: async () => {
      if (codes.length > 1) return Promise.withResolvers<void>().promise;
      skew += 60 * 60_000;
    },
  });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    const url = /^\s+(http:\/\/127\.0\.0\.1:\d+)\s/.exec(text)?.[1];
    if (url !== undefined) listening.resolve(url);
    const code = /^Pairing code: (\S+)$/.exec(text)?.[1];
    if (code === undefined) return;
    codes.push(code);
    if (codes.length === 2) reissued.resolve();
  };
  const running = main(["run"], deps);
  const exited = running.then((code) => {
    throw new Error(`run exited ${code}: ${err.join(" ")}`);
  });
  const base = await Promise.race([listening.promise, exited]);
  await Promise.race([reissued.promise, exited]);

  expect(codes).toHaveLength(2);
  expect(out).toContain(
    "The pairing code expired. Here is a fresh pairing code.",
  );
  expect((await fetch(`${base}/auth/methods`)).ok).toBe(true);

  stop.resolve();
  expect(await running).toBe(0);
  expect(err).toEqual([]);
  await expect(fetch(`${base}/auth/methods`)).rejects.toThrow();
});

test("run shows a fresh pairing code when the phone cancels, and pairs nothing", async () => {
  const dir = await freshState();
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  await writeCheapPassword(secretPaths.password, PASSWORD, Date.now() - 1000);
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );

  const phone = await newIdentity();
  const listening = Promise.withResolvers<string>();
  // The owner's phone claims the first code, then cancels at the codes.
  const claimThenCancel = async (code: string): Promise<void> => {
    const base = await listening.promise;
    const login = await fetch(`${base}/auth/login/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const { token } = z.object({ token: z.string() }).parse(await login.json());
    const { rendezvousId, mac } = await phoneCommitment(code, phone.publicKey);
    const claim = await fetch(`${base}/pair/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        rendezvousId,
        phonePub: phone.publicKey,
        phoneMac: mac,
        confirm: true,
      }),
    });
    if (!claim.ok) throw new Error(`claim failed: ${claim.status}`);
    await claim.text();
    const cancel = await fetch(`${base}/pair/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rendezvousId }),
    });
    if (cancel.status !== 204) throw new Error(`cancel: ${cancel.status}`);
  };
  const stop = Promise.withResolvers<void>();
  const reissued = Promise.withResolvers<void>();
  const codes: string[] = [];
  let phoneDone: Promise<void> = Promise.resolve();
  const { deps, out, err } = cliDeps({
    stopRequested: () => stop.promise,
    // The first code's wait lasts until the phone has cancelled; the second
    // one's never ends.
    sleep: () =>
      codes.length > 1 ? Promise.withResolvers<void>().promise : phoneDone,
  });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    const url = /^\s+(http:\/\/127\.0\.0\.1:\d+)\s/.exec(text)?.[1];
    if (url !== undefined) listening.resolve(url);
    const code = /^Pairing code: (\S+)$/.exec(text)?.[1];
    if (code === undefined) return;
    codes.push(code);
    if (codes.length === 1) phoneDone = claimThenCancel(code);
    if (codes.length === 2) reissued.resolve();
  };
  const running = main(["run"], deps);
  const exited = running.then((code) => {
    throw new Error(`run exited ${code}: ${err.join(" ")}`);
  });
  await Promise.race([reissued.promise, exited]);

  expect(out).toContain(
    "Pairing was cancelled on the phone, so nothing was paired. Here is a fresh pairing code.",
  );
  expect(out.some((line) => line.startsWith("Paired"))).toBe(false);
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  expect(pairing.peer(phone.publicKey)).toBeUndefined();
  expect(await Bun.file(secretPaths.agentToken).exists()).toBe(false);

  stop.resolve();
  expect(await running).toBe(0);
  expect(err).toEqual([]);
  // The server never added the machine.
  const machines = await MachineStore.load(secretPaths.machines);
  expect(machines.list()).toEqual([]);
});

test("run cut off the moment pairing reports success has already trusted the phone", async () => {
  const dir = await freshState();
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  await writeCheapPassword(secretPaths.password, PASSWORD, Date.now() - 1000);
  // No machine token yet: run must pair a phone before the agent can start.
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );

  const phone = await newIdentity();
  const listening = Promise.withResolvers<string>();
  // The owner's phone claims the code as soon as it is shown, and confirms
  // that the codes match.
  const claim = async (code: string): Promise<void> => {
    const base = await listening.promise;
    const login = await fetch(`${base}/auth/login/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const { token } = z.object({ token: z.string() }).parse(await login.json());
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    const { rendezvousId, mac } = await phoneCommitment(code, phone.publicKey);
    const res = await fetch(`${base}/pair/claim`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        rendezvousId,
        phonePub: phone.publicKey,
        phoneMac: mac,
        confirm: true,
      }),
    });
    if (!res.ok) throw new Error(`claim failed: ${res.status}`);
    const { machineId, hostPub } = PairClaimResponse.parse(await res.json());
    const confirm = await fetch(`${base}/pair/confirm`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        rendezvousId,
        confirmMac: await pairingConfirmation(
          code,
          machineId,
          hostPub,
          phone.publicKey,
        ),
      }),
    });
    if (!confirm.ok) throw new Error(`confirm failed: ${confirm.status}`);
  };
  const claimed = Promise.withResolvers<void>();
  const { deps, err } = cliDeps({ sleep: () => claimed.promise });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    const url = /^\s+(http:\/\/127\.0\.0\.1:\d+)\s/.exec(text)?.[1];
    if (url !== undefined) listening.resolve(url);
    const code = /^Pairing code: (\S+)$/.exec(text)?.[1];
    if (code !== undefined) claimed.resolve(claim(code));
    // The process dies as the pairing says it succeeded.
    if (text.startsWith("Paired box with device")) throw new Error("killed");
  };

  expect(await main(["run"], deps)).toBe(1);
  expect(err.join(" ")).toContain("killed");
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  expect(pairing.peer(phone.publicKey)).toBeDefined();
});

/**
 * What init and a pairing leave behind for `box` (a machine token and a
 * trusted phone), so `run` starts the agent at once, and a home of its own.
 */
async function pairedBox(): Promise<{ dir: string; home: string }> {
  const dir = await freshState();
  const home = await tempDir();
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  const machines = await MachineStore.load(secretPaths.machines);
  await writeFile(
    secretPaths.agentToken,
    await machines.issue("box", Date.now()),
  );
  const phone = await newIdentity();
  const pairing = new PairingStore(secretPaths.pairing);
  await pairing.load();
  await pairing.trust({ id: phone.publicKey, publicKey: phone.publicKey });
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: dir },
      agent: { serverUrl: "http://127.0.0.1:1" },
    }),
  );
  return { dir, home };
}

/** Start `run`, stop it once it says it is running, and return its output. */
async function runUntilRunning(
  overrides: Partial<CliDeps>,
): Promise<{ out: string[]; err: string[] }> {
  const stop = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { deps, out, err } = cliDeps({
    stopRequested: () => stop.promise,
    ...overrides,
  });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    if (text.startsWith("omp-remote is running")) started.resolve();
  };
  const running = main(["run"], deps);
  await Promise.race([
    started.promise,
    running.then((code) => {
      throw new Error(`run exited ${code}: ${err.join(" ")}`);
    }),
  ]);
  stop.resolve();
  expect(await running).toBe(0);
  return { out, err };
}

test("run in a terminal keeps the agent's JSON lines in foreground.log and says the omp bridge is missing", async () => {
  const { dir, home } = await pairedBox();

  const { out, err } = await runUntilRunning({
    stdoutIsTerminal: () => true,
    homedir: () => home,
  });

  const logPath = join(dir, "foreground.log");
  expect(out).toContain(`Agent log: ${logPath}`);
  expect(out).toContain(
    "omp sessions will not show yet: the omp bridge is not installed. Ctrl+C, then `omp-remote install`.",
  );
  const events = (await readFile(logPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map(
      (line) => z.object({ event: z.string() }).parse(JSON.parse(line)).event,
    );
  expect(events).toContain("agent_listening");
  // A machine without omp (CI) warns that plan usage cannot be read: as one line.
  expect(err.filter((line) => !line.startsWith("Agent warning: "))).toEqual([]);
});

test("run whose output is the service's log writes no foreground.log, and says nothing of an installed bridge", async () => {
  const { dir, home } = await pairedBox();
  const bridge = bridgeInstallPath(home);
  await mkdir(dirname(bridge), { recursive: true });
  await writeFile(bridge, "// bridge");

  const { out } = await runUntilRunning({ homedir: () => home });

  expect(out.some((line) => line.startsWith("Agent log"))).toBe(false);
  expect(out.some((line) => line.startsWith("omp sessions will not"))).toBe(
    false,
  );
  expect(await Bun.file(join(dir, "foreground.log")).exists()).toBe(false);
});
