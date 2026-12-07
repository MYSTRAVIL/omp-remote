import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentStatus } from "@omp-remote/agent/src/agent-status";
import {
  MIN_OMP_VERSION,
  TESTED_OMP_VERSION,
  isLoopbackRelayUrl,
  meetsMinOmp,
} from "@omp-remote/agent/src/collab/omp-cli";
import {
  COLLAB_RELAY_BANNER,
  collabRelayUrl,
} from "@omp-remote/agent/src/collab/relay-server";
import {
  type Config,
  configPath,
  loadConfig,
  secretPaths,
} from "@omp-remote/config";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import {
  IpcAuthError,
  checkOwnerOnly,
  connectIpc,
  ipcPath,
  ipcTokenPath,
  readSecret,
  windowsAccount,
} from "@omp-remote/protocol/ipc";
import { resolvedStateDir } from "../service/installed";
import {
  readCurrentRelease,
  releaseDir,
  releaseWebRoot,
} from "../service/release";
import { webAppStale } from "../web-app";
import { type DoctorProbes, realProbes } from "./doctor-probes";

export interface CheckResult {
  name: string;
  /**
   * `warn`: it works, but something is off; only `fail` fails doctor. `skip`:
   * not checked, because what it depends on failed (the detail says what).
   */
  status: "ok" | "warn" | "fail" | "skip";
  /**
   * For a warning or failure: what is wrong and how to fix it. For a pass: an
   * informational note, when there is something worth knowing.
   */
  detail?: string;
}

type Check = () => Promise<CheckResult>;

/** The oldest omp that lets the bridge answer omp's tool approvals
 *  (`ctx.resolveToolApproval`): an IPC-feed session on an older one asks
 *  only at the desk. Collab sessions get the prompt from the room on any. */
const PHONE_APPROVAL_OMP_VERSION = "19.4.3";

/** Where the server answers on this machine: a wildcard bind is reached over loopback. */
function localServerBase(cfg: Config): string | undefined {
  const listen = cfg.server?.listen;
  if (listen === undefined) return undefined;
  const host =
    listen.host === "0.0.0.0" || listen.host === "::"
      ? "127.0.0.1"
      : listen.host;
  return `http://${host}:${listen.port}`;
}

/** The HTTP base the agent dials, from `agent.serverUrl` (ws/wss mapped back). */
function agentHttpBase(serverUrl: string): string {
  const url = new URL(serverUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return url.toString().replace(/\/+$/, "");
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * What is wrong with who may read the secret at `path`, with the fix, or
 * `undefined` when only its owner may. Unix: no group or other mode bits.
 * Windows: the file's ACL names one principal, the current user, as install's
 * `restrictToOwner` leaves it; mode bits mean nothing there.
 */
async function sharedSecret(path: string): Promise<string | undefined> {
  if (process.platform !== "win32")
    return ((await stat(path)).mode & 0o077) === 0
      ? undefined
      : `${path} is readable by others → chmod 600 ${path}`;
  const account = windowsAccount();
  const failure = await checkOwnerOnly(path);
  if (failure === undefined) return undefined;
  const fix = "omp-remote install re-applies owner-only access";
  return failure === "acl-call-failed"
    ? `Windows cannot read the access list of ${path} → ${fix}`
    : `${path} is open to accounts other than ${account} → ${fix}`;
}

function pass(name: string, detail?: string): CheckResult {
  return detail === undefined
    ? { name, status: "ok" }
    : { name, status: "ok", detail };
}
function warn(name: string, detail: string): CheckResult {
  return { name, status: "warn", detail };
}
function fail(name: string, detail: string): CheckResult {
  return { name, status: "fail", detail };
}
function skip(name: string, detail: string): CheckResult {
  return { name, status: "skip", detail };
}

function secretCheck(name: string, path: string, fix: string): Check {
  return async () => {
    if (!(await exists(path))) return fail(name, `${path} is missing → ${fix}`);
    const shared = await sharedSecret(path);
    return shared === undefined ? pass(name) : fail(name, shared);
  };
}

/**
 * Does the server accept this machine token? A plain GET to `/agent` is checked
 * like an upgrade: a bad token is 401, a good one reaches the upgrade and gets
 * 426. Nothing registers, and a renewed token `pair` just wrote is not adopted
 * (only an upgrade adopts it), so a running agent keeps its route.
 */
async function probeToken(
  httpBase: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<"ok" | "unauthorized" | "unreachable"> {
  try {
    const res = await fetchImpl(`${httpBase}/agent`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 426) return "ok";
    return res.status === 401 ? "unauthorized" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** How long a host-agent may take to answer the IPC handshake before it counts as wedged. */
const IPC_PROBE_MS = 3000;

/**
 * Is a host-agent of THIS state dir listening on the IPC endpoint? The probe
 * runs the real handshake with this state dir's IPC token, so an agent of
 * another state dir that owns the endpoint (Windows has one fixed pipe name)
 * is told apart from our own.
 */
async function probeAgentIpc(): Promise<CheckResult> {
  const name = "host-agent running";
  const token = await readSecret(ipcTokenPath());
  if (token === undefined)
    return fail(
      name,
      "the host-agent has never started with this state dir → omp-remote run (or omp-remote install)",
    );
  const endpoint = ipcPath();
  const timedOut = Symbol("timed out");
  const timer = Promise.withResolvers<typeof timedOut>();
  const handle = setTimeout(() => timer.resolve(timedOut), IPC_PROBE_MS);
  try {
    const conn = await Promise.race([
      connectIpc(endpoint, token),
      timer.promise,
    ]);
    if (conn === timedOut)
      return fail(
        name,
        `the host-agent on ${endpoint} does not answer → restart it: omp-remote install`,
      );
    conn.close();
    return pass(name);
  } catch (err) {
    if (err instanceof IpcAuthError && err.code !== "agent-closed")
      return fail(
        name,
        `${endpoint} belongs to a different omp-remote (another state dir, or a stale agent), not the one set up in this state dir → stop it, then omp-remote run (or omp-remote install)`,
      );
    return fail(
      name,
      "the host-agent is not listening → omp-remote run (or omp-remote install)",
    );
  } finally {
    clearTimeout(handle);
  }
}

/** What the agent's status file or log says about its connection to the server. */
export type UplinkState =
  | { state: "connected" }
  | { state: "retrying" }
  | { state: "not-started"; code: string }
  | { state: "unknown" };

/** The link state in the agent's status file; `starting` and `stopped` are not yet (or no longer) connected. */
export function statusUplink(status: AgentStatus): UplinkState {
  switch (status.uplink) {
    case "connected":
      return { state: "connected" };
    case "retrying":
      return { state: "retrying" };
    case "not-started":
      return { state: "not-started", code: status.code ?? "unknown" };
    default:
      return { state: "unknown" };
  }
}

/** The "agent connected to server" result for `uplink`, read from the agent's status file or its log. */
function uplinkResult(
  name: string,
  uplink: UplinkState,
  source: "status" | "log",
): CheckResult {
  if (uplink.state === "connected") return pass(name);
  if (uplink.state === "retrying")
    return warn(
      name,
      "the agent's last attempt to reach the server failed and it is retrying → check that the server runs and agent.serverUrl is right",
    );
  if (uplink.state === "not-started")
    return fail(
      name,
      `the agent did not start its connection (${uplink.code}) → omp-remote pair; the running agent connects within a few seconds`,
    );
  return warn(
    name,
    source === "status"
      ? "the agent has not reached the server yet (it may still be starting) → run omp-remote doctor again in a moment"
      : "the log shows no connection to the server since the agent started (it may still be starting) → run omp-remote doctor again in a moment",
  );
}

/**
 * The agent's latest word on the uplink in its `log`: a JSON line per event,
 * with the service supervisor's own lines between runs. A fresh start (the
 * supervisor or `uplink_started`) clears an earlier state, since the new
 * process has not connected yet.
 */
export function uplinkState(log: string): UplinkState {
  let state: UplinkState = { state: "unknown" };
  for (const line of log.split(/\r?\n/)) {
    if (line.includes("supervisor: starting omp-remote run")) {
      state = { state: "unknown" };
      continue;
    }
    if (!line.startsWith("{")) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    const event = "event" in record ? record.event : undefined;
    if (event === "uplink_connected") state = { state: "connected" };
    else if (event === "uplink_reconnect_scheduled")
      state = { state: "retrying" };
    else if (event === "uplink_started" || event === "uplink_stopped")
      state = { state: "unknown" };
    else if (event === "uplink_not_started")
      state = {
        state: "not-started",
        code: "code" in record ? String(record.code) : "unknown",
      };
  }
  return state;
}

/** What the running agent says about its build, or undefined when it says none. */
export interface RunningBuild {
  build?: string;
  version?: string;
}

/**
 * The build in the agent's latest `agent_listening` line of its `log`. A
 * restart by the supervisor clears an earlier one: the new process has not
 * logged its own yet.
 */
export function agentBuild(log: string): RunningBuild | undefined {
  let running: RunningBuild | undefined;
  for (const line of log.split(/\r?\n/)) {
    if (line.includes("supervisor: starting omp-remote run")) {
      running = undefined;
      continue;
    }
    if (!line.startsWith("{")) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      typeof record !== "object" ||
      record === null ||
      !("event" in record) ||
      record.event !== "agent_listening"
    )
      continue;
    const build = "build" in record ? record.build : undefined;
    const version = "version" in record ? record.version : undefined;
    running =
      typeof build === "string" || typeof version === "string"
        ? {
            ...(typeof build === "string" ? { build } : {}),
            ...(typeof version === "string" ? { version } : {}),
          }
        : undefined;
  }
  return running;
}

/**
 * The checks for this machine's config, in the order a broken setup should be
 * fixed. A machine that was never started or paired (right after `init`)
 * gets one warning that says to start it, not a FAIL for every check that
 * needs the first run: that state is expected, so doctor still exits 0. A
 * check that needs the server is skipped while the server is down.
 */
export async function doctorChecks(
  cfg: Config,
  probes: DoctorProbes = realProbes,
): Promise<Check[]> {
  const checks: Check[] = [];
  const server = cfg.server;
  const agent = cfg.agent;
  // No phone has ever been paired (right after `init`): `omp-remote run`
  // starts the server, builds the app and pairs.
  const neverStarted =
    agent !== undefined && !(await exists(secretPaths.pairing));
  let serverUp: boolean | undefined;
  let agentUp: boolean | undefined;
  // The release the installed service runs; undefined before the first
  // install, or for a service installed before releases (it ran the checkout).
  const release = await readCurrentRelease(resolvedStateDir());

  if (neverStarted)
    checks.push(async () =>
      warn(
        "first run",
        "this machine has not been started or paired yet → omp-remote run starts it and shows the pairing code and QR for your phone",
      ),
    );

  if (server !== undefined) {
    const base = localServerBase(cfg);
    checks.push(
      secretCheck(
        "session secret",
        secretPaths.sessionSecret,
        "omp-remote init --force",
      ),
      async () =>
        (await exists(secretPaths.password)) || server.publicUrl !== undefined
          ? pass("sign-in method")
          : fail(
              "sign-in method",
              "no password is set and passkeys are off (no https publicUrl) → omp-remote passwd",
            ),
      async () => {
        const name = "web app build";
        // The installed service serves its release's build; `run` from this
        // checkout serves the checkout's.
        const index = resolve(
          server.webRoot ??
            (release === undefined
              ? resolve(import.meta.dir, "../../../web/dist")
              : releaseWebRoot(releaseDir(resolvedStateDir(), release))),
          "index.html",
        );
        if (!(await exists(index)))
          return neverStarted
            ? skip(name, "not built yet; omp-remote run builds it")
            : fail(
                name,
                release === undefined
                  ? `${index} is missing → omp-remote run builds it, or bun run --cwd apps/web build`
                  : `${index} is missing → omp-remote install builds it`,
              );
        // Only the checkout's own build can be older than its source; a
        // release never changes.
        return server.webRoot === undefined &&
          release === undefined &&
          (await webAppStale(index))
          ? warn(
              name,
              "the web app is older than its source (updated since it was built?) → omp-remote install rebuilds it",
            )
          : pass(name);
      },
    );
    if (!neverStarted)
      checks.push(async () => {
        try {
          const res = await probes.fetch(`${base}/auth/methods`);
          serverUp = res.ok;
          return res.ok
            ? pass("server answers")
            : fail(
                "server answers",
                `${base}/auth/methods returned ${res.status}`,
              );
        } catch {
          serverUp = false;
          return fail(
            "server answers",
            `nothing listens on ${base} → omp-remote run (or omp-remote install)`,
          );
        }
      });
    // A warning, never a failure: this host may not reach its own public URL
    // (no NAT loopback, split DNS) while phones do, and `install` waits for
    // doctor to exit 0.
    const publicUrl = server.publicUrl;
    if (publicUrl !== undefined)
      checks.push(async () => {
        const name = "public URL";
        const root = publicUrl.replace(/\/+$/, "");
        const fromHere =
          "(this machine may only fail to reach its own address)";
        try {
          const res = await probes.fetch(`${root}/auth/methods`);
          if (!res.ok)
            return warn(
              name,
              `${root}/auth/methods returned ${res.status}: the proxy is not passing requests to the omp-remote server → check its upstream (${base}) ${fromHere}`,
            );
          await res.json();
          return pass(name);
        } catch (err) {
          const reply = err instanceof SyntaxError;
          return warn(
            name,
            reply
              ? `${root} answers, but not with omp-remote → check the proxy's upstream (${base}) ${fromHere}`
              : `cannot reach ${root} from this machine → check DNS, the certificate and that the proxy runs; a phone may still reach it (no NAT loopback, split DNS)`,
          );
        }
      });
  }
  if (agent !== undefined) {
    checks.push(
      async () => {
        const name = "omp";
        const version = await probes.ompVersion(agent.ompBin);
        if (version === undefined)
          return fail(
            name,
            `\`${agent.ompBin}\` cannot be run from here → install omp, or set agent.ompBin in ${configPath()} to its full path`,
          );
        if (!meetsMinOmp(version))
          return warn(
            name,
            `${version} is older than ${MIN_OMP_VERSION}, the oldest omp-remote supports → omp update`,
          );
        if (!agent.collab && !meetsMinOmp(version, PHONE_APPROVAL_OMP_VERSION))
          return warn(
            name,
            `${version} is older than ${PHONE_APPROVAL_OMP_VERSION}, so the phone cannot answer tool approvals in sessions without Collab; they wait at the terminal → omp update`,
          );
        // Newer than tested: the tested version is not at or above this one.
        if (!meetsMinOmp(TESTED_OMP_VERSION, version))
          return warn(
            name,
            `${/\d+\.\d+\.\d+/.exec(version)?.[0] ?? version} is newer than ${TESTED_OMP_VERSION}, the omp this omp-remote release was tested with → update omp-remote, or report what breaks`,
          );
        return pass(name, version);
      },
      async () => {
        const name = "collab";
        if (!agent.collab) return pass(name);
        const want = collabRelayUrl(agent.collabRelayPort);
        const fix = `omp-remote install, or omp config set collab.relayUrl ${want}`;
        const have = await probes.ompConfig(agent.ompBin, "collab.relayUrl");
        if (have === undefined)
          return warn(
            name,
            `cannot read omp's collab.relayUrl with \`${agent.ompBin} config get\`; it must be ${want} so Collab rooms use this machine's relay → ${fix}`,
          );
        if (!isLoopbackRelayUrl(have, agent.collabRelayPort))
          return warn(
            name,
            `omp's collab.relayUrl is ${have}, not ${want}, so its Collab rooms do not use this machine's relay → ${fix}; open omp sessions keep their old room until restarted`,
          );
        return pass(
          name,
          "omp needs OMP_REMOTE_MODE=collab in its environment",
        );
      },
      async () => {
        const name = "vscode";
        const handler = probes.vscodeHandler();
        if (handler !== undefined)
          return pass(name, `omp-manager ${handler.version}`);
        return agent.spawnIn === "vscode"
          ? warn(
              name,
              "agent.spawnIn is vscode, but no VS Code window has registered omp-manager's launch handler, so new sessions from the phone open in the terminal → install the omp-manager VS Code extension 0.4.0 or later and open a VS Code window once",
            )
          : skip(
              name,
              "omp-manager's launch handler is not installed; new sessions from the phone open in the terminal",
            );
      },
    );
    // The bridge's own approval gate is gone; the variable now does nothing.
    if (probes.env("OMP_REMOTE_APPROVAL"))
      checks.push(async () =>
        warn(
          "approval gate",
          "OMP_REMOTE_APPROVAL is set, but the bridge's own approval gate was retired and the variable does nothing; omp's --approval-mode now decides approvals, and the phone can answer them → unset OMP_REMOTE_APPROVAL, and set omp's approval mode if you want prompts",
        ),
      );
    if (!neverStarted)
      checks.push(
        // `pair` re-issues the token whatever the role; `join --force` would
        // rewrite a host's config as agent-only and drop its server.
        secretCheck("machine token", secretPaths.agentToken, "omp-remote pair"),
        async () => {
          const name = "machine accepted by server";
          const token = await readSecret(secretPaths.agentToken);
          if (token === undefined)
            return fail(name, "no machine token → omp-remote pair");
          if (serverUp === false)
            return skip(name, "this machine's server is not answering");
          const base = agentHttpBase(agent.serverUrl);
          const outcome = await probeToken(base, token, probes.fetch);
          if (outcome === "ok") return pass(name);
          return fail(
            name,
            outcome === "unauthorized"
              ? "the server refused this machine's token (revoked?) → omp-remote pair"
              : `cannot reach ${base} → start the server, or check agent.serverUrl`,
          );
        },
        // pairing.json holds this host's long-term secret key.
        secretCheck("pairing keys", secretPaths.pairing, "omp-remote pair"),
        async () => {
          const name = "paired devices";
          const store = new PairingStore(secretPaths.pairing);
          try {
            await store.load();
          } catch {
            return fail(
              name,
              `${secretPaths.pairing} is unreadable → omp-remote pair`,
            );
          }
          const count = store.peers().length;
          if (count === 0)
            return fail(
              name,
              "no device is paired with this machine → omp-remote pair",
            );
          return {
            name,
            status: "ok",
            detail: `${count} ${count === 1 ? "device" : "devices"}`,
          };
        },
      );
    checks.push(async () => {
      const name = "omp bridge extension";
      const installed = probes.bridgePath();
      const have = Bun.file(installed);
      if (!(await have.exists()))
        return neverStarted
          ? skip(name, "not installed yet; omp-remote install installs it")
          : fail(name, `${installed} is missing → omp-remote install`);
      const fresh = await probes.freshBridge();
      // Nothing to compare with (a compiled binary has no bridge source).
      if (fresh === undefined) return pass(name);
      return (await have.text()) === fresh
        ? pass(name)
        : warn(
            name,
            `${installed} differs from this checkout's bridge (updated since the last install?) → omp-remote install, then restart open omp sessions: they keep the bridge they started with`,
          );
    });
    if (!neverStarted)
      checks.push(
        async () => {
          const result = await probeAgentIpc();
          agentUp = result.status === "ok";
          return result;
        },
        async () => {
          const name = "agent connected to server";
          if (!agentUp) return skip(name, "the host-agent is not running");
          const status = await probes.agentStatus();
          if (status !== undefined)
            return uplinkResult(name, statusUplink(status), "status");
          // An agent from before agent-status.json: its log says.
          const log = await probes.agentLog();
          if (log === undefined)
            return skip(
              name,
              "no status file or service log to read here (omp-remote install keeps one)",
            );
          return uplinkResult(name, uplinkState(log), "log");
        },
        async () => {
          const name = "agent build";
          if (!agentUp) return skip(name, "the host-agent is not running");
          const status = await probes.agentStatus();
          let running: RunningBuild | undefined;
          if (status !== undefined)
            running = {
              ...(status.build === undefined ? {} : { build: status.build }),
              version: status.version,
            };
          else {
            const log = await probes.agentLog();
            if (log === undefined)
              return skip(name, "no status file or service log to read here");
            running = agentBuild(log);
          }
          if (running === undefined)
            return skip(
              name,
              "the log names no build for the running agent (an older agent, or it has not logged one yet)",
            );
          const label = [
            running.build === undefined ? undefined : `build ${running.build}`,
            running.version === undefined ? undefined : `v${running.version}`,
          ]
            .filter((fact) => fact !== undefined)
            .join(", ");
          const checkout = await probes.checkoutBuild();
          if (
            running.build !== undefined &&
            checkout !== undefined &&
            !running.build.startsWith(checkout) &&
            !checkout.startsWith(running.build)
          )
            return warn(
              name,
              `the running agent is build ${running.build}, but the agent code in this checkout is at ${checkout} → omp-remote install builds a release of it and restarts the agent on it`,
            );
          return pass(name, label);
        },
      );
    if (agent.collab && !neverStarted)
      checks.push(async () => {
        const name = "collab relay";
        // The "host-agent running" check already says the agent is down; the
        // relay is its listener.
        if (agentUp === false)
          return skip(name, "the host-agent is not running");
        const port = agent.collabRelayPort;
        const where = `127.0.0.1:${port}`;
        let res: Response;
        try {
          res = await probes.fetch(`http://${where}/`);
        } catch {
          return warn(
            name,
            `the host-agent is not serving the Collab relay on ${where}, so omp's Collab rooms cannot start → look for collab_relay_failed in the service log, then restart the service (omp-remote install)`,
          );
        }
        if (res.status === 404 && (await res.text()) === COLLAB_RELAY_BANNER)
          return pass(name, where);
        return warn(
          name,
          `another program answers on ${where}, so the host-agent cannot serve the Collab relay there (port in use) → set agent.collabRelayPort in ${configPath()} to a free port, then omp-remote install; the service log shows collab_relay_failed`,
        );
      });
  }
  const installed = probes.serviceInstalled();
  if (installed !== undefined)
    checks.push(async () => {
      const name = "service installed";
      if (!installed)
        return warn(
          name,
          "omp-remote runs only while a terminal holds it, and does not start at login → omp-remote install",
        );
      return release === undefined
        ? warn(
            name,
            "the service runs this checkout's working tree, so any edit here goes live at its next restart → omp-remote install runs it from a release of the last commit",
          )
        : pass(name, `runs release ${release}`);
    });
  return checks;
}

/** Run every check, print one line each, and return the exit code (1 on any
 *  failure; a warning or a skipped check alone still exits 0). */
export async function doctor(
  opts: {
    load?: () => Promise<Config>;
    print?: (line: string) => void;
    probes?: DoctorProbes;
  } = {},
): Promise<number> {
  const print = opts.print ?? console.log;
  let cfg: Config;
  try {
    cfg = await (opts.load ?? loadConfig)();
  } catch (err) {
    print(`FAIL config: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  print("ok   config");
  let failed = false;
  for (const check of await doctorChecks(cfg, opts.probes)) {
    const result = await check();
    if (result.status === "ok")
      print(
        result.detail === undefined
          ? `ok   ${result.name}`
          : `ok   ${result.name}: ${result.detail}`,
      );
    else {
      if (result.status === "fail") failed = true;
      const label = { fail: "FAIL", warn: "WARN", skip: "skip" }[result.status];
      print(`${label} ${result.name}: ${result.detail ?? ""}`);
    }
  }
  return failed ? 1 : 0;
}
