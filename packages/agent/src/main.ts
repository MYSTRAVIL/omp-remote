import {
  type Config,
  loadConfig,
  saveConfig,
  secretPaths,
} from "@omp-remote/config";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import type { Scheduler } from "@omp-remote/protocol";
import {
  IpcEndpointInUseError,
  type SecretOptions,
  devClientSecretPath,
  ipcPath,
  ipcTokenPath,
  loadOrCreateSecret,
  prepareIpcEndpoint,
  readSecret,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import { AgentStatusFile, agentStatusPath } from "./agent-status";
import { resolveAgentBuild } from "./build";
import { CollabController } from "./collab";
import { meetsMinOmp, ompVersion } from "./collab/omp-cli";
import { CollabRegistryClient } from "./collab/registry-client";
import {
  CollabRelayListenError,
  type CollabRelayServer,
  startCollabRelay,
} from "./collab/relay-server";
import { DeviceWatcher, migratePhoneId, uplinkDevices } from "./devices";
import {
  type AgentDiagnosticSink,
  type AgentStartFailure,
  consoleAgentDiagnostic,
  scrubDetail,
} from "./diagnostics";
import { ModelNames, modelNamesPath } from "./model-names";
import { NotifyPolicy, notifyPolicyPath } from "./notify-policy";
import { NotifyState, notifyStatePath } from "./notify-state";
import { ProjectIcons } from "./project-icons";
import { agentSocketUrl } from "./server-url";
import { AgentService, type DevClientConfig } from "./service";
import { TokenWatcher } from "./token-watcher";
import { Uplink, type UplinkDevice } from "./uplink";
import { UsageTracker } from "./usage";

/** A started host-agent. */
export interface RunningAgent {
  stop(): Promise<void>;
}

/**
 * The host-agent could not start; it logged `agent_start_failed` with `code`
 * and, when an error caused it, that error's scrubbed message as `detail`.
 */
export class AgentStartError extends Error {
  readonly code: AgentStartFailure;
  readonly detail: string | undefined;
  constructor(code: AgentStartFailure, detail?: string) {
    super(
      `host-agent failed to start: ${code}${detail === undefined ? "" : ` (${detail})`}`,
    );
    this.code = code;
    this.detail = detail;
  }
}

/** Log `agent_start_failed` with what `cause` says, and return the error to throw. */
function startFailed(
  diagnostic: AgentDiagnosticSink,
  code: AgentStartFailure,
  cause?: unknown,
): AgentStartError {
  const message =
    cause === undefined
      ? undefined
      : scrubDetail(cause instanceof Error ? cause.message : String(cause));
  const detail = message === "" ? undefined : message;
  diagnostic({
    event: "agent_start_failed",
    code,
    ...(detail === undefined ? {} : { detail }),
  });
  return new AgentStartError(code, detail);
}

/**
 * What is wrong with `path` as the IPC endpoint on `platform`, or undefined.
 * Windows listens on a local named pipe only, `\\.\pipe\<name>` (or
 * `\\?\pipe\<name>`), whose name holds no backslash.
 */
export function ipcEndpointProblem(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32" || /^\\\\[.?]\\pipe\\[^\\]+$/i.test(path))
    return undefined;
  return `the IPC path "${path}" is not a Windows named pipe; set OMP_REMOTE_IPC_PATH to one like \\\\.\\pipe\\omp-remote-agent`;
}

/**
 * Drop the deprecated `agent.phoneId` from `config.json` as it is on disk:
 * the config `startAgent` got may differ from it (`run` points the agent at
 * the server it started).
 */
async function dropConfigPhoneId(): Promise<void> {
  const current = await loadConfig();
  const agent = current.agent;
  if (agent?.phoneId === undefined) return;
  await saveConfig({ ...current, agent: { ...agent, phoneId: undefined } });
}

export interface StartAgentOptions {
  /** Timer source for the polls of `pairing.json` and `agent-token`;
   *  injected in tests. */
  pairingScheduler?: Scheduler;
  /**
   * Where the agent's diagnostics go. Defaults to stdout/stderr, which the
   * installed service writes to its log.
   */
  diagnostic?: AgentDiagnosticSink;
}

/**
 * Start the host-agent the config's `agent` section describes: the IPC
 * endpoint its bridges dial, the loopback dev client when configured, the
 * uplink once this machine has joined (an `agent-token`) and paired a device,
 * serving every device the pairing store trusts as they come and go, and
 * presenting the token `agent-token` holds as a re-pair renews it, and
 * Collab discovery when `collab` is on. A start that fails logs
 * `agent_start_failed`, releases what did start, and throws
 * {@link AgentStartError}.
 */
export async function startAgent(
  cfg: Config,
  opts: StartAgentOptions = {},
): Promise<RunningAgent> {
  const diagnostic = opts.diagnostic ?? consoleAgentDiagnostic;
  const agent = cfg.agent;
  if (agent === undefined)
    throw startFailed(diagnostic, "configuration-invalid");
  let uplinkUrl: string;
  try {
    uplinkUrl = agentSocketUrl(agent.serverUrl);
  } catch (err) {
    throw startFailed(diagnostic, "configuration-invalid", err);
  }

  // A secret that stays readable by other accounts is a warning, not fatal.
  const secretOptions: SecretOptions = {
    onAclFailure: (code) => diagnostic({ event: "secret_acl_failed", code }),
  };
  let token: string;
  let devClient: DevClientConfig | undefined;
  try {
    token = await resolveIpcToken(process.env, secretOptions);
    // The loopback dev client is opt-in; otherwise nothing listens on TCP.
    if (agent.devClient)
      devClient = {
        port: agent.devClient.port,
        allowedOrigins: agent.devClient.origins,
        secret: await loadOrCreateSecret(devClientSecretPath(), secretOptions),
      };
  } catch (err) {
    throw startFailed(diagnostic, "secret-unavailable", err);
  }
  const problem = ipcEndpointProblem(ipcPath());
  if (problem !== undefined)
    throw startFailed(diagnostic, "ipc-path-invalid", problem);
  let endpoint: string;
  try {
    endpoint = await prepareIpcEndpoint();
  } catch (err) {
    throw startFailed(diagnostic, "service-start-failed", err);
  }
  // The phone's notify policy, as it last set it; reading it never throws.
  const notifyPolicy = new NotifyPolicy({
    path: notifyPolicyPath(),
    diagnostic,
  });
  await notifyPolicy.load();
  // What the last run sent the phone, so its notices are still cleared.
  const notifyState = new NotifyState({
    path: notifyStatePath(),
    diagnostic,
    secretOptions,
  });
  await notifyState.load();
  // The model names the last run heard: a Collab room listed before its
  // footer and bridge come back names its model by them.
  const modelNames = new ModelNames({ path: modelNamesPath(), diagnostic });
  await modelNames.load();
  // Read once, bounded (git has a 2 s cap), and never throws.
  const build = await resolveAgentBuild();
  // The Collab rooms are listed by the controller's first discovery pass,
  // which starts below: until it ends, the phones wait for the session list
  // instead of being told this machine runs none.
  const discovered = Promise.withResolvers<void>();
  const tokenFile = ipcTokenPath();
  const svc = new AgentService({
    token,
    // A bridge dials with the file as it is now, which may have been
    // rewritten since `token` was read.
    reloadToken: () => readSecret(tokenFile),
    ipcPath: endpoint,
    devClient,
    diagnostic,
    notifyPolicy,
    build,
    // Each listed project's icon, read from its root on this disk.
    projectIcons: new ProjectIcons(),
    spawnIn: agent.spawnIn,
    hidePrompts: agent.hidePrompts,
    modelNames,
    leftWaiting: (sessionId, at) => notifyState.leftWaiting(sessionId, at),
    ompBin: agent.ompBin,
    ...(agent.collab ? { sessionsListed: discovered.promise } : {}),
  });
  try {
    await svc.start();
  } catch (err) {
    const failure = startFailed(
      diagnostic,
      err instanceof IpcEndpointInUseError
        ? "ipc-endpoint-in-use"
        : "service-start-failed",
      err,
    );
    // Close whatever did start (IPC), so no half-started agent lingers.
    await svc.stop();
    throw failure;
  }

  // `agent-status.json` follows the uplink, so `omp-remote doctor` and
  // `install` read the link's state without scanning the log.
  const status = new AgentStatusFile({
    path: agentStatusPath(),
    pid: process.pid,
    build,
    onSaveFailed: () =>
      diagnostic({ event: "agent_status_failed", code: "save-failed" }),
  });
  const uplinkDiagnostic: AgentDiagnosticSink = (event) => {
    diagnostic(event);
    status.observe(event);
  };

  // The outbound uplink runs once pairing has issued this machine's token and
  // the store trusts a device, whichever comes last. Devices paired or
  // removed later, and the token a re-pair renews, by another process, follow
  // from the files as they change.
  let uplink: Uplink | undefined;
  let devices: DeviceWatcher | undefined;
  let tokens: TokenWatcher | undefined;
  // Set first by `stop()`: a file look still in flight must not start an
  // uplink the stop would never reach.
  let stopped = false;
  try {
    const store = new PairingStore(secretPaths.pairing, secretOptions);
    await store.load();
    await migratePhoneId({
      store,
      phoneId: agent.phoneId,
      dropPhoneId: dropConfigPhoneId,
      diagnostic,
    });
    let served: readonly UplinkDevice[] = await uplinkDevices(store);
    let agentToken = await readSecret(secretPaths.agentToken);
    const startUplink = (): void => {
      const token = agentToken;
      if (uplink !== undefined || token === undefined || served.length === 0)
        return;
      uplink = new Uplink({
        url: uplinkUrl,
        machineId: cfg.machineId,
        token,
        devices: served,
        feed: svc,
        diagnostic: uplinkDiagnostic,
        notifyPolicy,
        notifyState,
      });
      uplink.start();
    };
    if (agentToken === undefined)
      uplinkDiagnostic({
        event: "uplink_not_started",
        code: "agent-token-not-found",
      });
    else if (served.length === 0)
      uplinkDiagnostic({
        event: "uplink_not_started",
        code: "pairing-not-found",
      });
    else startUplink();
    devices = new DeviceWatcher({
      path: secretPaths.pairing,
      secretOptions,
      devices: served,
      diagnostic,
      scheduler: opts.pairingScheduler,
      onChange: (next) => {
        if (stopped) return;
        served = next;
        if (uplink !== undefined) uplink.setDevices(next);
        else startUplink();
      },
    });
    tokens = new TokenWatcher({
      path: secretPaths.agentToken,
      token: agentToken,
      scheduler: opts.pairingScheduler,
      onChange: (token) => {
        if (stopped) return;
        agentToken = token;
        if (uplink !== undefined) uplink.setToken(token);
        else startUplink();
      },
    });
    devices.start();
    tokens.start();
  } catch (err) {
    const failure = startFailed(diagnostic, "uplink-start-failed", err);
    await svc.stop();
    await status.settled();
    throw failure;
  }

  // Logged once IPC is listening and the uplink (when configured) has started,
  // so a health check that sees this line also sees any uplink_started before it.
  diagnostic({
    event: "agent_listening",
    devClientPort: devClient ? svc.boundPort : undefined,
    build: build.build,
    version: build.version,
  });
  // The status file names this process before startAgent returns.
  await status.settled();

  // Plan usage for the phone's Usage view; omp owns the provider credentials.
  const usage = new UsageTracker({
    ompBin: agent.ompBin,
    publish: (frame) => svc.publishUsage(frame),
    diagnostic,
  });
  usage.start();

  let collab: CollabController | undefined;
  let relay: CollabRelayServer | undefined;
  if (agent.collab) {
    // omp hosts each session's room on this relay (its `collab.relayUrl`
    // points here), so it listens before the controller looks for rooms.
    try {
      relay = startCollabRelay({ port: agent.collabRelayPort });
      diagnostic({ event: "collab_relay_listening", port: relay.port });
    } catch (err) {
      diagnostic({
        event: "collab_relay_failed",
        code:
          err instanceof CollabRelayListenError ? err.code : "listen-failed",
      });
    }
    try {
      const version = await ompVersion(agent.ompBin);
      if (!meetsMinOmp(version)) {
        diagnostic({ event: "collab_not_started", code: "unsupported-omp" });
      } else {
        const registry = new CollabRegistryClient();
        collab = new CollabController({
          service: svc,
          listHosts: registry.listHosts,
          linkFor: registry.linkFor,
          excludeSessionId: process.env.OMP_REMOTE_SELF_SESSION,
          diagnostic,
        });
        discovered.resolve(collab.start());
      }
    } catch {
      // Collab setup is additive; the IPC bridge remains available.
      diagnostic({ event: "collab_not_started", code: "setup-failed" });
    }
  }
  // No controller started: no rooms to wait for. (Once resolved with its
  // first pass, this does nothing.)
  discovered.resolve();

  return {
    stop: async () => {
      stopped = true;
      collab?.stop();
      relay?.stop();
      usage.stop();
      devices?.stop();
      tokens?.stop();
      uplink?.stop();
      await svc.stop();
      await status.settled();
    },
  };
}
