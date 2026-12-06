import { posix } from "node:path";

export const LINUX_UNIT_NAME = "omp-remote.service";

export interface LinuxServiceOptions {
  /** Absolute path of the bun binary. */
  bunPath: string;
  /** Absolute path of `apps/cli/src/main.ts` in the release the service runs. */
  cliEntry: string;
  /** The state dir `run` reads; also the service's working directory. */
  stateDir: string;
  /** `$HOME`: the unit goes to `~/.config/systemd/user`, and `~/.omp-remote` is the default state dir. */
  home: string;
  /** Directories for the service's `PATH` (where bun and omp live); empty leaves systemd's default. */
  searchPath?: readonly string[];
  /** `agent.collab`: sessions the agent starts from the phone run in Collab mode (`OMP_REMOTE_MODE=collab`). */
  collab?: boolean;
}

function unitPath(value: string): string {
  if ([...value].some((c) => c < " " || c === "\u007f"))
    throw new Error(`a unit file cannot carry control characters: ${value}`);
  if (!posix.isAbsolute(value))
    throw new Error(`unit paths must be absolute: ${value}`);
  return value;
}

/**
 * One C-quoted word for ExecStart=/Environment=. `%` starts a specifier in
 * both; `$` expands a variable in ExecStart= only.
 */
function quoted(value: string, dollars: boolean): string {
  const escaped = value
    .replaceAll("\\", () => "\\\\")
    .replaceAll('"', () => '\\"')
    .replaceAll("%", () => "%%");
  return `"${dollars ? escaped.replaceAll("$", () => "$$") : escaped}"`;
}

/**
 * A systemd user unit that runs `omp-remote run` and restarts it on failure.
 * Output goes to the journal (`journalctl --user -u omp-remote`).
 */
export function renderLinuxUnit(opts: LinuxServiceOptions): {
  path: string;
  content: string;
} {
  const bun = unitPath(opts.bunPath);
  const entry = unitPath(opts.cliEntry);
  const stateDir = unitPath(opts.stateDir);
  const home = unitPath(opts.home);
  const custom = posix.resolve(stateDir) !== posix.resolve(home, ".omp-remote");
  const searchPath = (opts.searchPath ?? []).map(unitPath);
  const lines = [
    "[Unit]",
    "Description=omp-remote",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${stateDir.replaceAll("%", () => "%%")}`,
    ...(custom
      ? [`Environment=${quoted(`OMP_REMOTE_STATE_DIR=${stateDir}`, false)}`]
      : []),
    // A systemd user manager's PATH lacks ~/.local/bin and ~/.bun/bin, where
    // bun and omp usually live: name the ones found at install.
    ...(searchPath.length > 0
      ? [`Environment=${quoted(`PATH=${searchPath.join(":")}`, false)}`]
      : []),
    // The agent's environment is what omp inherits for a session started from
    // the phone: with Collab on, it must be in Collab mode too.
    ...(opts.collab ? ['Environment="OMP_REMOTE_MODE=collab"'] : []),
    `ExecStart=${quoted(bun, true)} --no-env-file ${quoted(entry, true)} run`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return {
    path: posix.join(home, ".config", "systemd", "user", LINUX_UNIT_NAME),
    content: lines.join("\n"),
  };
}

/** Where a systemd user service finds system tools (git, x-terminal-emulator) without a login shell. */
const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"] as const;

/**
 * The service's `PATH`: the directories of the bun and omp binaries found at
 * install (a login shell's `~/.bun/bin`, `~/.local/bin`), then the system's.
 */
export function serviceSearchPath(found: {
  bun: string;
  omp?: string;
}): string[] {
  const dirs = [posix.dirname(found.bun)];
  if (found.omp !== undefined) dirs.push(posix.dirname(found.omp));
  return [...new Set([...dirs, ...SYSTEM_PATH])];
}
