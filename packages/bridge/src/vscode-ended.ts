import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TerminalIdentity } from "@mystravil/omp-session-core";

/**
 * omp-manager closes a VS Code window it opened for a phone spawn only when
 * the phone ended the window's last omp session; a session the user closes at
 * the PC keeps the window open. omp records both exits the same way, so before
 * the bridge ends a session for the phone it leaves
 * `<agentDir>/vscode-launch/<key>.ended` for the omp-manager terminal that runs
 * it. Contract: docs/superpowers/specs/2026-11-15-vscode-launch-requests.md
 * (maintainer spec, when present; not published).
 *
 * `agentDir` is omp's agent directory: `PI_CODING_AGENT_DIR` when set, else
 * `~/.omp/agent`.
 */
export function markEndedFromPhone(
  terminal: TerminalIdentity | undefined,
  agentDir = process.env.PI_CODING_AGENT_DIR ||
    join(homedir(), ".omp", "agent"),
  now = Date.now(),
): void {
  const key = terminal?.vscodeTerminal;
  // Only a terminal omp-manager started has a key. It becomes a file name.
  if (!key || !/^[\w-]+$/.test(key)) return;
  const dir = join(agentDir, "vscode-launch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${key}.ended`), JSON.stringify({ v: 1, at: now }));
}
