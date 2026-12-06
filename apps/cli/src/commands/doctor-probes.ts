import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentStatus,
  agentStatusPath,
  processAlive,
  readAgentStatus,
} from "@omp-remote/agent/src/agent-status";
import { checkoutAgentBuild } from "@omp-remote/agent/src/build";
import { ompConfigGet, ompVersion } from "@omp-remote/agent/src/collab/omp-cli";
import { ompAgentDir } from "@omp-remote/agent/src/history";
import {
  type LaunchHandler,
  readLaunchHandler,
} from "@omp-remote/agent/src/vscode-launch";
import { stateDir } from "@omp-remote/protocol/ipc";
import { bridgeInstallPath, buildBridge } from "../service/bridge";
import { serviceInstalled } from "../service/installed";

/** The checkout this CLI runs from. */
const checkout = fileURLToPath(new URL("../../../../", import.meta.url));

/**
 * What `doctor` asks of the world beyond the state dir and the loopback
 * server: the omp binary, a fresh bridge build, the service, the agent's
 * status and log, omp-manager's VS Code launch handler, and the public URL.
 * Tests pass fakes; {@link realProbes} runs them.
 */
export interface DoctorProbes {
  /** `omp --version` output of `bin`; undefined when it cannot be run. */
  ompVersion(bin: string): Promise<string | undefined>;
  /** omp setting `key` (e.g. `collab.relayUrl`) as `bin` reports it; undefined when it cannot be read. */
  ompConfig(bin: string, key: string): Promise<string | undefined>;
  /** The bundle `omp-remote install` would write now; undefined when it cannot be built here. */
  freshBridge(): Promise<string | undefined>;
  /** Where omp loads the installed bridge from, under this account's home. */
  bridgePath(): string;
  /** Whether `omp-remote install` registered the service; undefined where install does not work. */
  serviceInstalled(): boolean | undefined;
  /**
   * What the running agent last wrote to `agent-status.json`, or undefined
   * when there is no file, or it names a process that is gone (an agent from
   * before the file existed, or one that crashed).
   */
  agentStatus(): Promise<AgentStatus | undefined>;
  /**
   * The tail of the agent's log (a JSON line per event), or undefined when
   * there is none to read: the service log on Windows, the journal on Linux.
   * Read only when there is no {@link agentStatus}.
   */
  agentLog(): Promise<string | undefined>;
  /** The agent build of this checkout's HEAD, which the next install runs; undefined outside git. */
  checkoutBuild(): Promise<string | undefined>;
  /** The launch handler the omp-manager VS Code extension registered in
   *  omp's agent directory, or undefined when there is no valid one. */
  vscodeHandler(): LaunchHandler | undefined;
  /** The value of environment variable `name` in doctor's own environment. */
  env(name: string): string | undefined;
  fetch: typeof fetch;
}

/** How much of the log's end is read: a restart's worth of lines. */
const LOG_TAIL_BYTES = 64 * 1024;

async function tailOf(path: string): Promise<string | undefined> {
  try {
    const { size } = await stat(path);
    return await Bun.file(path)
      .slice(Math.max(0, size - LOG_TAIL_BYTES))
      .text();
  } catch {
    return undefined;
  }
}

async function journalTail(): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(
      [
        "journalctl",
        "--user",
        "-u",
        "omp-remote",
        "-n",
        "400",
        "-o",
        "cat",
        "--no-pager",
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return code === 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** A bridge build per process: `install` polls doctor, and a build takes seconds. */
let freshBridge: Promise<string | undefined> | undefined;

export const realProbes: DoctorProbes = {
  async ompVersion(bin) {
    try {
      const text = await ompVersion(bin);
      return text === "" ? undefined : text;
    } catch {
      return undefined;
    }
  },
  ompConfig: ompConfigGet,
  freshBridge() {
    freshBridge ??= buildBridge().catch(() => undefined);
    return freshBridge;
  },
  bridgePath: () => bridgeInstallPath(),
  serviceInstalled() {
    return process.platform === "win32" || process.platform === "linux"
      ? serviceInstalled()
      : undefined;
  },
  async agentStatus() {
    const status = await readAgentStatus(agentStatusPath());
    return status !== undefined && processAlive(status.pid)
      ? status
      : undefined;
  },
  agentLog() {
    return process.platform === "linux"
      ? journalTail()
      : tailOf(join(stateDir(), "omp-remote.log"));
  },
  checkoutBuild() {
    return checkoutAgentBuild(checkout);
  },
  vscodeHandler() {
    const read = readLaunchHandler(ompAgentDir());
    return "handler" in read ? read.handler : undefined;
  },
  env(name) {
    return process.env[name];
  },
  fetch,
};
