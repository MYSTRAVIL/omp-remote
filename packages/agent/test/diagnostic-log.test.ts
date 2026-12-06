import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDiagnosticLog } from "../src/diagnostic-log";
import type { AgentDiagnostic } from "../src/diagnostics";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function logPath(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-diag-log-"));
  roots.push(root);
  return join(root, "foreground.log");
}

function loggedEvents(path: string): string[] {
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map(
      (line) => z.object({ event: z.string() }).parse(JSON.parse(line)).event,
    );
}

test("every event is a JSON line in the file, and only a warning also goes to the terminal", () => {
  const path = logPath();
  const warnings: AgentDiagnostic[] = [];
  const log = openDiagnosticLog(path, (event) => warnings.push(event));

  log.sink({ event: "uplink_started", machineId: "box" });
  log.sink({ event: "uplink_not_started", code: "pairing-not-found" });
  log.close();

  expect(loggedEvents(path)).toEqual(["uplink_started", "uplink_not_started"]);
  expect(warnings).toEqual([
    { event: "uplink_not_started", code: "pairing-not-found" },
  ]);
});

test("a second run appends to the lines the first one wrote", () => {
  const path = logPath();
  const first = openDiagnosticLog(path, () => {});
  first.sink({ event: "uplink_started", machineId: "box" });
  first.close();

  const second = openDiagnosticLog(path, () => {});
  second.sink({ event: "uplink_stopped", machineId: "box" });
  second.close();

  expect(loggedEvents(path)).toEqual(["uplink_started", "uplink_stopped"]);
});
