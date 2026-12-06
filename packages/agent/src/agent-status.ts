import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "@omp-remote/config";
import { stateDir } from "@omp-remote/protocol/ipc";
import { z } from "zod";
import type { AgentBuild } from "./build";
import type { AgentDiagnostic } from "./diagnostics";

/** Where the running host-agent keeps its status: `<stateDir>/agent-status.json`. */
export function agentStatusPath(dir: string = stateDir()): string {
  return join(dir, "agent-status.json");
}

/**
 * The agent's link to the server. `starting`: dialing for the first time.
 * `retrying`: the last attempt failed or the link dropped, and it dials
 * again. `not-started`: the agent runs without a link (`code` says why).
 * `stopped`: the agent is stopping.
 */
export const UplinkStatus = z.enum([
  "starting",
  "connected",
  "retrying",
  "not-started",
  "stopped",
]);
export type UplinkStatus = z.infer<typeof UplinkStatus>;

/**
 * What `<stateDir>/agent-status.json` holds. The agent rewrites it whole on
 * every change of its link, so `omp-remote doctor` and `install` read the
 * running agent's state without scanning its log.
 */
export const AgentStatus = z.object({
  pid: z.number().int().positive(),
  build: z.string().optional(),
  version: z.string(),
  /** When this agent process started. */
  startedAt: z.iso.datetime(),
  uplink: UplinkStatus,
  /** Why the link is `not-started` (`agent-token-not-found`, `pairing-not-found`). */
  code: z.string().optional(),
  /** When the link entered its current state. */
  since: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

/** The status file at `path`, or undefined when it is missing or unreadable. */
export async function readAgentStatus(
  path: string = agentStatusPath(),
): Promise<AgentStatus | undefined> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
  const parsed = AgentStatus.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** Whether a process with id `pid` runs (a stale status file names a dead one). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, under an account this one may not signal.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

export interface AgentStatusFileOptions {
  path: string;
  pid: number;
  build: AgentBuild;
  /** Epoch ms; tests pass a fixed clock. */
  now?: () => number;
  /** A write failed; the next change tries again. */
  onSaveFailed?: () => void;
}

/**
 * Keeps `agent-status.json` in step with the agent's link. It follows the
 * uplink's own diagnostics ({@link observe}), and each change replaces the
 * file atomically, so a reader sees the old status or the new one, never a
 * torn mix. Writes run one at a time; a burst of changes writes the latest.
 */
export class AgentStatusFile {
  readonly #path: string;
  readonly #now: () => number;
  readonly #onSaveFailed: () => void;
  #status: AgentStatus;
  #written: string | undefined;
  #pending: string | undefined;
  #saving: Promise<void> = Promise.resolve();

  constructor(opts: AgentStatusFileOptions) {
    this.#path = opts.path;
    this.#now = opts.now ?? Date.now;
    this.#onSaveFailed = opts.onSaveFailed ?? (() => {});
    const at = new Date(this.#now()).toISOString();
    this.#status = {
      pid: opts.pid,
      ...(opts.build.build === undefined ? {} : { build: opts.build.build }),
      version: opts.build.version,
      startedAt: at,
      uplink: "starting",
      since: at,
      updatedAt: at,
    };
  }

  /** The status as last set; written, or about to be. */
  current(): AgentStatus {
    return this.#status;
  }

  /** Follow a diagnostic: the uplink's events move the link's state. */
  observe(event: AgentDiagnostic): void {
    switch (event.event) {
      case "uplink_started":
        this.#set("starting");
        break;
      case "uplink_connected":
        this.#set("connected");
        break;
      case "uplink_reconnect_scheduled":
        this.#set("retrying");
        break;
      case "uplink_stopped":
        this.#set("stopped");
        break;
      case "uplink_not_started":
        this.#set("not-started", event.code);
        break;
    }
  }

  /** Resolves once every write asked for so far has run. */
  async settled(): Promise<void> {
    await this.#saving;
  }

  #set(uplink: UplinkStatus, code?: string): void {
    const at = new Date(this.#now()).toISOString();
    const previous = this.#status;
    this.#status = {
      pid: previous.pid,
      ...(previous.build === undefined ? {} : { build: previous.build }),
      version: previous.version,
      startedAt: previous.startedAt,
      uplink,
      ...(code === undefined ? {} : { code }),
      since: previous.uplink === uplink ? previous.since : at,
      updatedAt: at,
    };
    this.#pending = `${JSON.stringify(this.#status, null, 2)}\n`;
    this.#saving = this.#saving.then(async () => {
      const latest = this.#pending;
      this.#pending = undefined;
      if (latest === undefined || latest === this.#written) return;
      try {
        await writeFileAtomic(this.#path, latest);
        this.#written = latest;
      } catch {
        this.#onSaveFailed();
      }
    });
  }
}
