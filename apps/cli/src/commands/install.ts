import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentStatus,
  agentStatusPath,
  processAlive,
  readAgentStatus,
} from "@omp-remote/agent/src/agent-status";
import {
  isLoopbackRelayUrl,
  ompConfigGet,
  ompConfigSet,
} from "@omp-remote/agent/src/collab/omp-cli";
import { collabRelayUrl } from "@omp-remote/agent/src/collab/relay-server";
import { configPath, loadConfig, secretPaths } from "@omp-remote/config";
import {
  devClientSecretPath,
  ipcTokenPath,
  restrictToOwner,
  windowsAccount,
} from "@omp-remote/protocol/ipc";
import { z } from "zod";
import { defaultRouteAddress } from "../deps";
import {
  bridgeBackupPath,
  bridgeInstallPath,
  pruneBridgeBackups,
  uninstallBridge,
} from "../service/bridge";
import {
  linuxUnitPath,
  resolvedStateDir,
  windowsPaths,
} from "../service/installed";
import {
  LINUX_UNIT_NAME,
  renderLinuxUnit,
  serviceSearchPath,
} from "../service/linux";
import {
  type Release,
  type Runner,
  buildRelease,
  currentReleaseBytes,
  currentReleasePath,
  listReleases,
  pruneReleases,
  readCurrentRelease,
  readSource,
  refuseDirtyTree,
  releaseDir,
  releaseEntry,
  removeRelease,
} from "../service/release";
import { type LiveFile, switchService } from "../service/switch";
import {
  type LegacyWindowsLaunchers,
  legacyWindowsLaunchers,
  renderWindowsService,
  supervisorChain,
  windowsFileBytes,
} from "../service/windows";
import { labelledPhoneUrl, phoneUrls } from "../urls";

/** The checkout this CLI runs from: what `install` makes a release of. */
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
/** This checkout's own entry point, which an install from before releases ran. */
const checkoutEntry = fileURLToPath(new URL("../main.ts", import.meta.url));

export interface InstallOptions {
  /** Health probe polled once the service is started; `doctor` supplies it. */
  check?: () => Promise<boolean>;
  /** Probes, one second apart. Default 90: longer than the supervisor's 60 s backoff cap. */
  attempts?: number;
  /** Install the last commit although the checkout has uncommitted changes. */
  force?: boolean;
}

/**
 * Call `check` up to `attempts` times, calling `pause` between tries; true as
 * soon as one passes. `check` resolves false while not yet healthy.
 */
export async function waitHealthy(
  check: () => Promise<boolean>,
  attempts: number,
  pause: () => Promise<void> = () => Bun.sleep(1000),
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await pause();
    if (await check()) return true;
  }
  return false;
}

/**
 * Why the agent behind `status` is not yet the new, healthy one, or undefined
 * when it is: a process that started after the restart (`startedAfter`, epoch
 * ms) and still runs, on the release's `build`, connected to the server. An
 * agent that never connects keeps install from calling it healthy.
 */
export function newAgentProblem(
  status: AgentStatus | undefined,
  want: { startedAfter: number; build: string },
  alive: (pid: number) => boolean = processAlive,
): string | undefined {
  if (
    status === undefined ||
    Date.parse(status.startedAt) < want.startedAfter ||
    !alive(status.pid)
  )
    return "the new host-agent has not started";
  if (status.build !== want.build)
    return `the host-agent runs build ${status.build ?? "(none)"}, not the release's ${want.build}`;
  if (status.uplink === "not-started")
    return `the host-agent did not start its connection to the server (${status.code ?? "unknown"})`;
  if (status.uplink !== "connected")
    return "the host-agent has not connected to the server";
  return undefined;
}

/**
 * Point omp's `collab.relayUrl` at the relay the host-agent serves on loopback
 * `port`, so omp's send queue drains at loopback speed. Never throws: an omp
 * that cannot be run gets a warning with the command to run by hand.
 */
export async function pointOmpAtRelay(
  bin: string,
  port: number,
  print: (line: string) => void,
  omp: {
    get: typeof ompConfigGet;
    set: typeof ompConfigSet;
  } = { get: ompConfigGet, set: ompConfigSet },
): Promise<void> {
  const want = collabRelayUrl(port);
  const old = await omp.get(bin, "collab.relayUrl");
  if (old !== undefined && isLoopbackRelayUrl(old, port)) {
    print(`omp collab.relayUrl: ${old} (already the local relay)`);
    return;
  }
  try {
    await omp.set(bin, "collab.relayUrl", want);
  } catch {
    print(
      `warning: could not set omp's collab.relayUrl; run \`omp config set collab.relayUrl ${want}\` so Collab rooms use the relay on this machine`,
    );
    return;
  }
  print(
    `omp collab.relayUrl: ${old ?? "(unset)"} -> ${want} (new omp sessions host their rooms on this machine; open ones move when restarted)`,
  );
}

const run: Runner = async (argv, cwd) => {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(
      `${argv.slice(0, 3).join(" ")} exited ${code}: ${(stderr || stdout).trim()}`,
    );
  return stdout;
};

function unsupported(): Error {
  return new Error(
    `omp-remote install supports Windows and Linux, not ${process.platform}; start \`omp-remote run\` from your own service manager`,
  );
}

function legacyLaunchers(): LegacyWindowsLaunchers {
  return legacyWindowsLaunchers({
    appData: process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
    localAppData:
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
  });
}

/** Every entry point a service of this state dir may run: each release's, and the checkout's. */
async function knownEntries(stateDir: string): Promise<string[]> {
  const releases = await listReleases(stateDir);
  return [
    checkoutEntry,
    ...releases.map(({ name }) => releaseEntry(releaseDir(stateDir, name))),
  ];
}

const WinProcesses = z.array(
  z.object({
    ProcessId: z.number().int(),
    ParentProcessId: z.number().int(),
    CommandLine: z.string().nullable(),
  }),
);

/**
 * Stop the supervisor chains running `scripts` (ours and the legacy
 * launchers'): see {@link supervisorChain}. Processes are stopped one by one,
 * never as a tree: omp sessions the agent started must survive. Waits until
 * they are gone, since cmd.exe reads a running batch file from disk and must
 * not see it rewritten.
 */
async function stopWindowsService(
  scripts: readonly string[],
  entries: readonly string[],
): Promise<void> {
  // CIM through PowerShell is the one way to see command lines (wmic is gone).
  const script =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine)";
  const processes = WinProcesses.parse(
    JSON.parse(
      await run([
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ]),
    ),
  );
  const targets = supervisorChain(processes, scripts, entries);
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGKILL");
      console.log(`  stopped pid ${pid}`);
    } catch {
      // Already gone.
    }
  }
  for (let i = 0; i < 50; i++) {
    if (!targets.some(processAlive)) return;
    await Bun.sleep(100);
  }
  throw new Error("the running omp-remote service did not stop");
}

/** Delete the legacy launcher files that exist, once their chain is stopped. */
async function removeLegacyLaunchers(
  legacy: LegacyWindowsLaunchers,
): Promise<void> {
  for (const file of legacy.files) {
    if (!existsSync(file)) continue;
    await rm(file, { force: true });
    console.log(`  removed the legacy launcher ${file}`);
  }
}

/**
 * Restrict existing secret files to the current user. Files written before
 * anything restricted them keep the profile's inherited ACL. A failure is a
 * warning: the service still runs, and `doctor` reports it.
 */
async function restrictSecrets(): Promise<void> {
  const files = [
    ...Object.values(secretPaths),
    ipcTokenPath(),
    devClientSecretPath(),
  ];
  const account = windowsAccount();
  for (const file of files) {
    if (!existsSync(file)) continue;
    const failure = await restrictToOwner(file);
    if (failure)
      console.warn(
        `  warning: could not restrict ${basename(file)} to ${account} (${failure})`,
      );
  }
}

/** How a platform's service manager runs a release, and how to stop and start it. */
interface ServicePlan {
  /** The supervisor script or unit file. */
  definition: LiveFile;
  stop(): Promise<void>;
  start(): Promise<void>;
  whileStopped?(): Promise<void>;
  /** Where the service's output goes. */
  output: string;
}

function windowsPlan(release: Release, collab: boolean): ServicePlan {
  const paths = windowsPaths();
  const stateDir = resolvedStateDir();
  const logPath = join(stateDir, "omp-remote.log");
  const [supervisor, startup] = renderWindowsService({
    bunPath: process.execPath,
    cliEntry: release.entry,
    stateDir,
    logPath,
    home: homedir(),
    appData: process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
    collab,
  }).files;
  if (supervisor === undefined || startup === undefined)
    throw new Error("expected the supervisor and its Startup launcher");
  // Machines set up by install-agent.ps1 also run its chain: stop it with
  // ours, and delete it, or it restarts a no-op agent at every logon.
  const legacy = legacyLaunchers();
  return {
    definition: { path: supervisor.path, bytes: windowsFileBytes(supervisor) },
    stop: async () =>
      stopWindowsService(
        [paths.supervisor, ...legacy.scripts],
        await knownEntries(stateDir),
      ),
    whileStopped: async () => {
      await removeLegacyLaunchers(legacy);
      // Written in place, never staged or backed up beside it: Windows runs
      // every file in the Startup folder at logon. It names only the
      // supervisor's path, which no release changes, so a rollback keeps it.
      await mkdir(dirname(startup.path), { recursive: true });
      await writeFile(startup.path, windowsFileBytes(startup));
    },
    start: async () => {
      // A fresh chain also resets the restart backoff.
      await run(["wscript.exe", paths.startup]);
      console.log("  started the supervisor");
    },
    output: logPath,
  };
}

function linuxPlan(
  release: Release,
  ompPath: string | undefined,
  collab: boolean,
): ServicePlan {
  const unit = renderLinuxUnit({
    bunPath: process.execPath,
    cliEntry: release.entry,
    stateDir: resolvedStateDir(),
    home: homedir(),
    searchPath: serviceSearchPath({ bun: process.execPath, omp: ompPath }),
    collab,
  });
  return {
    definition: { path: unit.path, bytes: Buffer.from(unit.content, "utf8") },
    // A unit systemd never loaded cannot stop; `restart` in start() replaces
    // whatever still runs, and the unit file may change under a running unit.
    stop: async () => {
      if (existsSync(unit.path))
        await run(["systemctl", "--user", "stop", LINUX_UNIT_NAME]).catch(
          () => undefined,
        );
    },
    start: async () => {
      await run(["systemctl", "--user", "daemon-reload"]);
      await run(["systemctl", "--user", "enable", LINUX_UNIT_NAME]);
      await run(["systemctl", "--user", "restart", LINUX_UNIT_NAME]);
      console.log(`  enabled and started ${LINUX_UNIT_NAME}`);
    },
    output: "journalctl --user -u omp-remote",
  };
}

/**
 * Register `omp-remote run` to start at login and (re)start it now, from a
 * release of this checkout's last commit (see `service/release.ts`), with the
 * bridge extension built from the same commit. Windows: the supervisor `.cmd`
 * plus a Startup `.vbs`; Linux: a systemd user unit. Everything is built
 * before the running service stops; when the new one does not turn healthy,
 * the old supervisor or unit, release and bridge come back and start again.
 */
export async function install(opts: InstallOptions = {}): Promise<void> {
  if (process.platform !== "win32" && process.platform !== "linux")
    throw unsupported();
  // A service without a valid config would only crash-loop.
  const cfg = await loadConfig();
  // The bridge lives in omp sessions: a machine with no agent (a VPS that
  // only serves) has none.
  const ompBin = cfg.agent?.ompBin;
  const ompPath = ompBin === undefined ? undefined : Bun.which(ompBin);
  if (ompBin !== undefined && ompPath === null)
    console.log(
      `warning: ${ompBin} is not on PATH here; install omp or set agent.ompBin in ${configPath()}`,
    );
  const source = await readSource(repoRoot, run);
  refuseDirtyTree(source, opts.force === true, console.warn);
  const stateDir = resolvedStateDir();
  console.log(
    `building release ${source.short} (agent build ${source.build}) from ${repoRoot}`,
  );
  const release = await buildRelease({
    source,
    stateDir,
    bun: process.execPath,
    // The server serves the release's own web app unless webRoot names one.
    web: cfg.server !== undefined && cfg.server.webRoot === undefined,
    run,
    print: console.log,
  });
  if (process.platform === "win32") await restrictSecrets();
  const collab = cfg.agent?.collab === true;
  const plan =
    process.platform === "win32"
      ? windowsPlan(release, collab)
      : linuxPlan(release, ompPath ?? undefined, collab);
  const previous = await readCurrentRelease(stateDir);
  const bridgeDest = bridgeInstallPath();
  const files: LiveFile[] = [
    {
      path: currentReleasePath(stateDir),
      bytes: currentReleaseBytes(release.name),
    },
    ...(cfg.agent === undefined
      ? []
      : [
          {
            path: bridgeDest,
            bytes: await Bun.file(release.bridge).bytes(),
            backup: bridgeBackupPath(bridgeDest, Date.now()),
          },
        ]),
  ];

  let restartedAt = 0;
  let unhealthy = "it did not answer";
  console.log(`switching the omp-remote service to release ${release.name}`);
  const outcome = await switchService({
    definition: plan.definition,
    files,
    stop: plan.stop,
    whileStopped: plan.whileStopped,
    start: async () => {
      restartedAt = Date.now();
      await plan.start();
    },
    healthy: () =>
      waitHealthy(async () => {
        if (cfg.agent !== undefined) {
          const problem = newAgentProblem(
            await readAgentStatus(agentStatusPath(stateDir)),
            { startedAfter: restartedAt, build: release.build },
          );
          if (problem !== undefined) {
            unhealthy = problem;
            return false;
          }
        }
        if (opts.check !== undefined && !(await opts.check())) {
          unhealthy = "omp-remote doctor reports a failure";
          return false;
        }
        return true;
      }, opts.attempts ?? 90),
    print: console.log,
  });
  if (outcome === "rolled-back")
    throw new Error(
      `release ${release.name} did not become healthy (${unhealthy}), so the service runs ${previous === undefined ? "what it ran before" : `release ${previous}`} again; run \`omp-remote doctor\` and read ${plan.output}`,
    );
  if (outcome === "unhealthy")
    throw new Error(
      `omp-remote did not become healthy (${unhealthy}); run \`omp-remote doctor\` and read ${plan.output}`,
    );

  // Healthy: the old release stays for a manual rollback, older ones go.
  await pruneReleases({
    stateDir,
    keep: new Set([
      release.name,
      ...(previous === undefined ? [] : [previous]),
    ]),
    run,
    warn: console.warn,
  });
  if (cfg.agent) {
    await pruneBridgeBackups(bridgeDest);
    console.log(`  bridge: ${bridgeDest}`);
  }
  if (cfg.agent?.collab === true)
    await pointOmpAtRelay(
      ompPath ?? cfg.agent.ompBin,
      cfg.agent.collabRelayPort,
      console.log,
    );
  console.log(`omp-remote runs release ${release.name} (${release.dir})`);
  if (cfg.server) {
    console.log("Open omp-remote at:");
    for (const url of phoneUrls(
      cfg.server,
      cfg.server.listen.port,
      networkInterfaces(),
      await defaultRouteAddress(),
    ))
      console.log(`  ${labelledPhoneUrl(url)}`);
  }
  console.log(`Service output (pairing code and QR included): ${plan.output}`);
  if (cfg.agent)
    console.log(
      "omp sessions that are already open keep the old bridge: restart them to load this one.",
    );
  if (process.platform === "linux")
    console.log(
      `To keep it running after logout and start it at boot: loginctl enable-linger ${userInfo().username}`,
    );
}

/** The files `install` keeps beside `path` while switching: staged and backup copies. */
function switchLeftovers(path: string): string[] {
  return [`${path}.new`, `${path}.bak`];
}

/**
 * Stop the service, remove its login entry, the omp bridge and the releases.
 * Config, secrets and logs stay, so installing again picks up where this left
 * off.
 */
export async function uninstall(): Promise<void> {
  const stateDir = resolvedStateDir();
  if (process.platform === "win32") {
    const paths = windowsPaths();
    const legacy = legacyLaunchers();
    await stopWindowsService(
      [paths.supervisor, ...legacy.scripts],
      await knownEntries(stateDir),
    );
    await rm(paths.startup, { force: true });
    console.log(`  removed ${paths.startup}`);
    for (const path of [paths.supervisor, ...switchLeftovers(paths.supervisor)])
      await rm(path, { force: true });
    console.log(`  removed ${paths.supervisor}`);
    await removeLegacyLaunchers(legacy);
  } else if (process.platform === "linux") {
    const unit = linuxUnitPath();
    if (existsSync(unit)) {
      await run(["systemctl", "--user", "disable", "--now", LINUX_UNIT_NAME]);
      await rm(unit, { force: true });
      await run(["systemctl", "--user", "daemon-reload"]);
      console.log(`  removed ${unit}`);
    }
    for (const leftover of switchLeftovers(unit))
      await rm(leftover, { force: true });
  } else throw unsupported();
  if (await uninstallBridge())
    console.log(`  removed the omp bridge ${bridgeInstallPath()}`);
  for (const { name } of await listReleases(stateDir)) {
    await removeRelease(releaseDir(stateDir, name), run);
    console.log(`  removed the release ${name}`);
  }
  const pointer = currentReleasePath(stateDir);
  for (const path of [pointer, ...switchLeftovers(pointer)])
    await rm(path, { force: true });
  console.log("omp-remote no longer starts at login");
  console.log(
    "omp sessions that are open keep the bridge until you restart them.",
  );
  console.log(
    `Config, secrets and logs stay in ${stateDir}. To remove omp-remote completely, also delete that folder, revoke this machine in the app (Settings) and, if you allowed Bun through the firewall for it, remove that rule.`,
  );
}
