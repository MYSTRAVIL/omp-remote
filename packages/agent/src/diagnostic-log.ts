import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "@omp-remote/protocol/ipc";
import {
  type AgentDiagnostic,
  type AgentDiagnosticSink,
  formatAgentDiagnostic,
  levelOf,
} from "./diagnostics";
import { rotateLogForLaunch } from "./log-rotation";

/**
 * The diagnostics of an `omp-remote run` in a terminal. The installed service
 * writes its own to `omp-remote.log` (Windows) or the journal (Linux).
 */
export function foregroundLogPath(dir: string = stateDir()): string {
  return join(dir, "foreground.log");
}

/** An open diagnostics file; see {@link openDiagnosticLog}. */
export interface DiagnosticLog {
  readonly path: string;
  /** Appends each event as the JSON line the service log holds. */
  readonly sink: AgentDiagnosticSink;
  close(): void;
}

/**
 * Diagnostics for a host-agent whose output a person reads: each event goes
 * to `path` as one JSON line, and a warning also goes to `onWarning`. The
 * file rotates when it opens, as the service log does at each launch.
 */
export function openDiagnosticLog(
  path: string,
  onWarning: (event: AgentDiagnostic) => void,
): DiagnosticLog {
  // A failed rotation is logged once the file is open.
  const early: AgentDiagnostic[] = [];
  rotateLogForLaunch(path, (event) => early.push(event));
  const fd = openSync(path, "a");
  const sink: AgentDiagnosticSink = (event) => {
    try {
      writeSync(fd, `${formatAgentDiagnostic(event)}\n`);
      if (levelOf(event) === "warn") onWarning(event);
    } catch {
      // Operational diagnostics must never affect host availability.
    }
  };
  for (const event of early) sink(event);
  return { path, sink, close: () => closeSync(fd) };
}
