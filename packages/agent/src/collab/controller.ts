/**
 * Reconciles the machine's live Collab rooms into bridged sessions. On each
 * refresh it lists the local Collab hosts, attaches a {@link CollabAdapter} for
 * any newly seen room (fetching its control link), and stops adapters for rooms
 * that vanished. Every attached room enters the AgentService registry, so it
 * appears in the phone's existing session list and is driven over the existing
 * prompt/interrupt/interactionReply contract — no new phone frame required.
 *
 * The omp CLI calls (`collab list` / `collab link`) are injected so the
 * controller is pure and unit-testable; main.ts supplies the real shells.
 */
import { basename } from "node:path";
import type { SessionMeta } from "@omp-remote/protocol";
import { worktreeNames } from "@omp-remote/protocol/worktree";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "../diagnostics";
import { CollabAdapter, type CollabSessionSink } from "./adapter";
import type { GuestSocketFactory } from "./guest";

/** True when `pid` is a live OS process. Signal 0 probes existence without
 *  delivering a signal; EPERM means it exists but is not signalable by us. A
 *  non-positive or non-integer pid is treated as live so a bad value never reaps. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

/** One live Collab host on this machine (a projection of `omp collab list --json`). */
export interface CollabHostInfo {
  instanceId: string;
  /** Room number within the process; omp bumps it on an in-process session switch. */
  generation: number;
  sessionId: string;
  cwd: string;
  /** The model's id within its provider; `""` when the room names none. */
  model: string;
  /** The model's catalog id (`provider/id`): two providers can serve one id. */
  modelId?: string;
  sessionName: string | null;
  pid: number;
  startedAt: number;
}

/** How long a live process's room may be missing from discovery before its
 *  session is listed unreachable (as the service's grace for a roomless
 *  prompt-control session). */
const ROOMLESS_GRACE_MS = 20_000;

export interface CollabControllerOptions {
  service: CollabSessionSink;
  /** Enumerate live Collab hosts (wraps `omp collab list --json`). */
  listHosts: () => Promise<CollabHostInfo[]>;
  /** Fetch a control link for a host (wraps `omp collab link <instanceId> --json`). */
  linkFor: (instanceId: string) => Promise<string>;
  /** True while a pid is a live process. A room that vanished from the host
   *  list is only detached once its process is gone; injected in tests. */
  isAlive?: (pid: number) => boolean;
  /** Passed to each adapter's guest; overridden in tests. */
  socketFactory?: GuestSocketFactory;
  /** A session id to never bridge (e.g. the agent's own control session). */
  excludeSessionId?: string;
  /** Poll interval for {@link CollabController.start}; default 5s. */
  intervalMs?: number;
  /** Privacy-safe operational diagnostics. */
  diagnostic?: AgentDiagnosticSink;
  /** Clock for the missing-room grace; injected in tests. */
  now?: () => number;
}

function toMeta(host: CollabHostInfo): SessionMeta {
  return {
    ...worktreeNames(host.cwd),
    id: host.sessionId,
    cwd: host.cwd,
    project: basename(host.cwd) || host.cwd,
    model: host.model,
    ...(host.modelId === undefined ? {} : { modelId: host.modelId }),
    title: host.sessionName ?? "",
    pid: host.pid,
    startedAt: host.startedAt,
  };
}

export class CollabController {
  readonly #opts: CollabControllerOptions;
  /** Attached rooms keyed by instanceId, with the room generation they bridge. */
  readonly #adapters = new Map<
    string,
    {
      adapter: CollabAdapter;
      generation: number;
      /** Since when its room is missing from discovery and no guest is in it,
       *  while its process lives; `undefined` otherwise. */
      missingSince?: number;
    }
  >();
  #timer: Timer | undefined;
  #refreshing = false;
  readonly #diagnostic: AgentDiagnosticSink;
  #discoveryFailure:
    | { code: "list-failed" | "refresh-failed"; suppressedCount: number }
    | undefined;
  readonly #attachFailures = new Set<string>();
  readonly #isAlive: (pid: number) => boolean;

  constructor(opts: CollabControllerOptions) {
    this.#opts = opts;
    this.#diagnostic = opts.diagnostic ?? noAgentDiagnostic;
    this.#isAlive = opts.isAlive ?? processAlive;
  }

  /**
   * Begin periodic reconciliation. Resolves once the first pass has ended:
   * every room it found listed (registered with the service), or discovery
   * failed. Safe to call once; a running controller ignores it.
   */
  start(): Promise<void> {
    if (this.#timer) return Promise.resolve();
    this.#diagnostic({ event: "collab_discovery_started" });
    const first = this.refresh();
    this.#timer = setInterval(
      () => void this.refresh(),
      this.#opts.intervalMs ?? 5000,
    );
    return first;
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    for (const { adapter } of this.#adapters.values()) adapter.stop();
    this.#adapters.clear();
    this.#diagnostic({ event: "collab_discovery_stopped" });
  }

  /** Current bridged instance ids (for tests/inspection). */
  get attached(): string[] {
    return [...this.#adapters.keys()];
  }

  /** One reconciliation pass: attach newly seen rooms, detach vanished ones. */
  async refresh(): Promise<void> {
    if (this.#refreshing) return;
    this.#refreshing = true;
    try {
      let hosts: CollabHostInfo[];
      try {
        hosts = await this.#opts.listHosts();
      } catch {
        this.#reportDiscoveryFailure("list-failed");
        return;
      }
      this.#reportDiscoveryRecovery();

      const seen = new Set<string>();
      const pending: CollabHostInfo[] = [];
      // Rooms whose process now runs another session id, detached only once
      // the new room is attached.
      const replaced = new Map<string, CollabAdapter>();
      for (const host of hosts) {
        if (host.sessionId === this.#opts.excludeSessionId) continue;
        // The IPC bridge (fallback) owns this session; don't double-bridge it.
        if (this.#opts.service.hasIpcSession(host.sessionId)) continue;
        seen.add(host.instanceId);
        const current = this.#adapters.get(host.instanceId);
        if (current?.generation === host.generation) {
          if (current.missingSince !== undefined) {
            current.missingSince = undefined;
            current.adapter.setReachable(true);
          }
          continue;
        }
        // Same process, new room (/new, /resume, fork, an entry fork, a
        // promoted `/btw`; a desk rewind before omp 19.4.9): the old room is
        // gone. One for the same session is dropped before bridging its
        // successor. One for another session stays listed until the new
        // session is: a session that moved is then never missing from the
        // list, and the phone follows it to its new id. Since omp 19.4.9 a
        // desk rewind keeps its room (the translator follows the branch).
        if (current?.adapter.sessionId === host.sessionId)
          this.#detach(host.instanceId, current.adapter);
        else if (current) replaced.set(host.instanceId, current.adapter);
        pending.push(host);
      }
      // Attach every newly seen room concurrently: each link fetch + guest
      // connect is independent I/O, and one slow or wedged host must not stall
      // the others. Failures are swallowed per host, so this never rejects.
      await Promise.all(pending.map((host) => this.#attachHost(host)));
      for (const [instanceId, adapter] of replaced)
        this.#detach(instanceId, adapter);
      const now = (this.#opts.now ?? Date.now)();
      for (const [instanceId, entry] of this.#adapters) {
        if (seen.has(instanceId)) continue;
        const { adapter } = entry;
        // A room can vanish from the host list transiently (relay reconnect or
        // re-host) while its process is alive; keep such a session bridged and
        // listed, and detach only once the process is gone. Past the grace
        // (`/collab stop`, a host that gave up) it is listed unreachable: it
        // would otherwise look live and never update. A guest in the room
        // says it is there: discovery leaves out for a minute an omp that
        // was too busy to answer once.
        if (this.#isAlive(adapter.pid)) {
          if (adapter.joined) {
            if (entry.missingSince !== undefined) {
              entry.missingSince = undefined;
              adapter.setReachable(true);
            }
            continue;
          }
          entry.missingSince ??= now;
          if (now - entry.missingSince >= ROOMLESS_GRACE_MS)
            adapter.setReachable(false);
          continue;
        }
        // Once its room was missing, nothing says the run went on until the
        // process ended. And a new omp may run the session already: the old
        // one's end is no news of it.
        const resumed = [...this.#adapters.values()].some(
          (other) =>
            other.adapter !== adapter &&
            other.adapter.sessionId === adapter.sessionId,
        );
        const died =
          entry.missingSince === undefined && !resumed && adapter.processGone();
        this.#detach(
          instanceId,
          adapter,
          died ? "process-died" : "not-discovered",
        );
      }
    } catch {
      this.#reportDiscoveryFailure("refresh-failed");
    } finally {
      this.#refreshing = false;
    }
  }

  #detach(
    instanceId: string,
    adapter: CollabAdapter,
    code: "not-discovered" | "process-died" = "not-discovered",
  ): void {
    adapter.stop();
    // A replaced room's successor may already hold its slot.
    if (this.#adapters.get(instanceId)?.adapter === adapter)
      this.#adapters.delete(instanceId);
    this.#diagnostic({
      event: "collab_session_detached",
      sessionId: adapter.sessionId,
      code,
    });
  }

  async #attach(host: CollabHostInfo): Promise<void> {
    const link = await this.#opts.linkFor(host.instanceId);
    const adapter = new CollabAdapter({
      meta: toMeta(host),
      link,
      service: this.#opts.service,
      socketFactory: this.#opts.socketFactory,
      diagnostic: this.#diagnostic,
    });
    try {
      await adapter.start();
      this.#adapters.set(host.instanceId, {
        adapter,
        generation: host.generation,
      });
    } catch (error) {
      adapter.stop();
      throw error;
    }
  }

  /** Attach one host, logging its attach failure once per session until it recovers. */
  async #attachHost(host: CollabHostInfo): Promise<void> {
    try {
      await this.#attach(host);
      this.#attachFailures.delete(host.sessionId);
    } catch {
      if (this.#attachFailures.has(host.sessionId)) return;
      this.#attachFailures.add(host.sessionId);
      this.#diagnostic({
        event: "collab_attach_failed",
        sessionId: host.sessionId,
        code: "attach-failed",
      });
    }
  }

  #reportDiscoveryFailure(code: "list-failed" | "refresh-failed"): void {
    if (this.#discoveryFailure?.code === code) {
      this.#discoveryFailure.suppressedCount += 1;
      return;
    }
    this.#discoveryFailure = { code, suppressedCount: 0 };
    this.#diagnostic({ event: "collab_discovery_failed", code });
  }

  #reportDiscoveryRecovery(): void {
    const failure = this.#discoveryFailure;
    if (!failure) return;
    this.#discoveryFailure = undefined;
    this.#diagnostic({
      event: "collab_discovery_recovered",
      suppressedCount: failure.suppressedCount,
    });
  }
}
