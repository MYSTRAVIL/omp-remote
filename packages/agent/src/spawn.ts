import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  type ApprovalMode,
  type SpawnTarget,
  type SpawnThinkingLevel,
  StoredSessionId,
} from "@omp-remote/protocol";
import { meetsMinOmp, ompSessionLease, ompVersion } from "./collab/omp-cli";
import { ompAgentDir } from "./history";
import {
  NO_CWD_LOOKUP,
  type VsCodeLaunchOutcome,
  requestVsCodeLaunch,
} from "./vscode-launch";

/** The first omp with `--restore` (18.10.3). */
const RESTORE_MIN_OMP = "18.10.3";
/** The first omp with `omp session lease` (18.14.1). Older omps are never
 *  asked: one without the `session` command would read the arguments as a
 *  prompt and start a session. */
const LEASE_MIN_OMP = "18.14.1";

export interface SpawnOptions {
  cwd: string;
  model?: string;
  /** A stored session of `cwd` to reopen (`omp --resume <id>`, or `--restore
   *  <id>` on an omp that has it); omp restores that session's own model, so
   *  `model` is ignored then. */
  resume?: string;
  /** omp `--thinking` for the spawned session (thinking effort). */
  thinkingLevel?: SpawnThinkingLevel;
  /** The approval mode the phone chose, passed as omp's own
   *  `--approval-mode`. omp asks at the terminal, and the phone gets the same
   *  prompt: under Collab omp mirrors its dialog to the room's guests, the
   *  host-agent among them; otherwise the bridge relays it (omp 19.4.3+).
   *  The first answer wins. */
  approvalMode?: ApprovalMode;
  /**
   * Phone-generated correlation nonce. Exported to the spawned omp as
   * `OMP_REMOTE_SPAWN_ID` so the bridge echoes it back in `SessionMeta.spawnId`,
   * letting the PWA open exactly the session it asked for.
   */
  spawnId?: string;
  /** The omp executable, `omp` by default. On win32 it is resolved to an
   *  absolute path on the host-agent's PATH before anything starts. */
  ompBin?: string;
  /**
   * win32 only: the Windows Terminal launcher (`wt.exe`) to open omp in, or
   * `null` to use conhost. Defaults to `wt.exe` resolved on the host-agent's
   * PATH, falling back to conhost when it is not installed. Tests pass it.
   */
  windowsTerminal?: string | null;
  /** Linux/other only: the `x-terminal-emulator` launcher found on the
   *  host-agent's PATH, or `null` when there is none (a headless server).
   *  Defaults to a PATH lookup; tests pass it. */
  posixTerminal?: string | null;
  /** The environment omp inherits, the host-agent's own by default. Tests
   *  pass one. */
  env?: NodeJS.ProcessEnv;
  /** Override platform detection (tests only). */
  platform?: NodeJS.Platform;
  /** Override the process launcher (tests only): the terminal, and the VS
   *  Code launcher that opens a new window. */
  launch?: typeof launchDetached;
  /** Read the omp version (`omp --version`); tests pass one. */
  readVersion?: (bin: string) => Promise<string>;
  /** Where to open omp: the OS terminal (the default), or VS Code through
   *  omp-manager's launch requests ({@link requestVsCodeLaunch}), which falls
   *  back to the terminal when no window takes the launch. */
  openIn?: SpawnTarget;
  /** omp's agent directory, where omp-manager keeps its launch handler and
   *  requests; defaults to {@link ompAgentDir}. */
  agentDir?: string;
  /** The VS Code launch's clock and wait (tests only). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Where a launched spawn opened omp. A VS Code spawn opens in the project's
 *  open window (`vscode-window`) or a new window on the project
 *  (`vscode-new-window`); `terminal-fallback` is one no window took. */
export type SpawnRoute =
  | "terminal"
  | "vscode-window"
  | "vscode-new-window"
  | "terminal-fallback";

/** Why a VS Code spawn opened in the terminal: omp-manager registered no
 *  valid launch handler, nobody claimed the new window's request, the VS Code
 *  launcher did not start, or a request file could not be written. */
export type SpawnFallback =
  | Exclude<VsCodeLaunchOutcome, "existing-window" | "new-window">
  | "request-failed";

/** A launched spawn: where omp opened. */
export type SpawnResult =
  | { route: Exclude<SpawnRoute, "terminal-fallback"> }
  | { route: "terminal-fallback"; fallback: SpawnFallback };

/** Why a spawn was not launched, as the phone's `spawnError` names it. */
export type SpawnFailureCode = "bad-cwd" | "no-terminal" | "spawn-failed";

/** A spawn the host refused or could not launch; `message` is the short
 *  human-readable reason the phone shows as the `spawnError` detail. */
export class SpawnFailure extends Error {
  readonly code: SpawnFailureCode;
  constructor(code: SpawnFailureCode, message: string) {
    super(message);
    this.name = "SpawnFailure";
    this.code = code;
  }
}

export interface SpawnHandle {
  pid: number;
  kill(): void;
}

/**
 * The `--model` values a spawn accepts: an omp model id (`provider/id`, a bare
 * id, `:variant` / `@version` suffixes) or an `@role` alias, at most 128
 * characters. Every allowed character is inert to cmd.exe, conhost, POSIX
 * shells, AppleScript strings and terminal `-e` parsing, and the value never
 * starts with `-`, so it cannot pose as another omp flag.
 */
const MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9._:/@+-]{0,127}$/;

/** A fully qualified Windows path: `C:\…`, `C:/…` or UNC `\\server\share…`.
 *  Drive-relative (`C:dir`) and root-relative (`\dir`) forms are refused: they
 *  resolve against the host-agent's own drive and directory. */
const WIN32_FULLY_QUALIFIED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;

/** A drive-letter path `C:\…` / `C:/…`: the only form a phone-chosen win32
 *  cwd may take. UNC and device paths (`\\host\share`, `\\?\`, `\\.\`) are
 *  refused so a phone cannot make the host `stat` a remote SMB share (which
 *  would send the host user's NTLM credentials to that server). */
const WIN32_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/**
 * Characters refused in every win32 omp argument. Windows Terminal and conhost
 * both expand `%VAR%` in the command line they start, and Windows Terminal
 * splits its own command line into subcommands at every `;` (`--model x;new-tab`
 * opened a second tab); both measured on Windows 10 22H2 with Windows Terminal.
 * When omp resolves to a `.cmd`/`.bat` shim (npm-style install) CreateProcess
 * re-parses the line through cmd.exe, whose operators, escapes and delayed
 * expansion are the rest.
 */
const WIN32_UNSAFE_ARG = /[%";!^&|<>()\p{Cc}]/u;

/** conhost.exe by absolute path: spawn resolves a bare command name in the
 *  child's cwd (the phone-chosen project) before PATH, so a project directory
 *  could otherwise shadow the launcher. */
const CONHOST = win32.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "conhost.exe",
);

/**
 * The omp CLI flags for a spawn (pure — the testable core of the argv). Throws
 * when the model is not a {@link MODEL_ID} or the resume id is not a
 * `StoredSessionId`, before any command line exists. A resume drops the model.
 */
export function spawnArgs(
  opts: Pick<
    SpawnOptions,
    "model" | "approvalMode" | "thinkingLevel" | "resume"
  > & {
    /** With `resume`: `--restore` instead of `--resume`, so the session goes
     *  on with a turn its last process left unfinished (omp 18.10.3+). */
    restore?: boolean;
  },
): string[] {
  const args: string[] = [];
  if (opts.resume !== undefined) {
    if (!StoredSessionId.safeParse(opts.resume).success)
      throw new Error(
        `spawn: resume ${JSON.stringify(opts.resume)} is not a stored session id`,
      );
    args.push(opts.restore ? "--restore" : "--resume", opts.resume);
  } else if (opts.model) {
    if (!MODEL_ID.test(opts.model))
      throw new Error(
        `spawn: model ${JSON.stringify(opts.model)} is not a valid omp model id`,
      );
    args.push("--model", opts.model);
  }
  if (opts.thinkingLevel) args.push("--thinking", opts.thinkingLevel);
  if (opts.approvalMode) args.push("--approval-mode", opts.approvalMode);
  return args;
}

/**
 * Refuse a spawn `cwd` that is not fully qualified (on win32: not a
 * drive-letter path), or that carries a control
 * character (Terminal.app's `do script` types the line into a shell, where a
 * control acts as an editing key) or, on win32, a `"`. Pure: `spawnSession`
 * separately requires an existing directory. cmd.exe metacharacters are
 * allowed: the win32 launch passes the cwd only as the launcher's working
 * directory, never on a command line.
 */
export function assertSpawnCwd(platform: NodeJS.Platform, cwd: string): void {
  const qualified =
    platform === "win32" ? WIN32_DRIVE_PATH.test(cwd) : posix.isAbsolute(cwd);
  if (!qualified)
    throw new SpawnFailure(
      "bad-cwd",
      `spawn: cwd ${JSON.stringify(cwd)} is not an absolute path`,
    );
  if (/\p{Cc}/u.test(cwd) || (platform === "win32" && cwd.includes('"')))
    throw new SpawnFailure(
      "bad-cwd",
      `spawn: cwd ${JSON.stringify(cwd)} contains a control character or quote`,
    );
}

export interface TerminalCommand {
  command: string;
  args: string[];
}

/** POSIX single-quote a value for embedding in a Unix shell command line. */
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the OS command that opens `omp` as an interactive TUI in its own
 * terminal window with `cwd` as the working directory. omp's globally-installed
 * bridge extension registers the new session over loopback IPC, so it appears on
 * the phone — the same path an adopted desk session takes. Pure and
 * platform-parameterised so it is unit-testable; the impure launch lives in
 * {@link spawnSession}.
 *
 * win32 opens omp in a new Windows Terminal window:
 * `wt.exe -w new new-tab -d . -- <omp> <args>`, with no cmd.exe in the chain.
 * `-d .` makes the tab start in the launch's working directory, so the
 * phone-chosen `cwd` never appears on a command line (measured with a cwd
 * containing `;`, `&` and `%OS%`); `--` ends Windows Terminal's own options.
 * Windows Terminal renders omp's TUI correctly, which conhost does not. Without
 * `windowsTerminal` (not installed) it falls back to `conhost.exe -- <omp>
 * <args>`. Both launchers expand `%VAR%` and Windows Terminal splits on `;`, so
 * `ompBin` must be fully qualified (a bare name would be searched in the
 * project cwd first) and free of `%`, `;` and `"`, and the arguments are held
 * to {@link WIN32_UNSAFE_ARG}. The former `cmd.exe /c start "" /D <cwd> …`
 * parsed both the cwd and the model with cmd's rules, so a model like `x&calc`
 * ran a second command.
 *
 * The darwin/linux forms use the standard terminal-launch incantations;
 * `spawnSession` also sets `cwd` on the child so the launched shell inherits the
 * working directory.
 */
export function terminalCommand(
  platform: NodeJS.Platform,
  ompBin: string,
  ompArgs: readonly string[],
  cwd: string,
  windowsTerminal: string | null = null,
): TerminalCommand {
  if (platform === "win32") {
    if (!WIN32_FULLY_QUALIFIED.test(ompBin) || /[%;"\p{Cc}]/u.test(ompBin))
      throw new Error(
        `spawn: omp path ${JSON.stringify(ompBin)} must be absolute and free of %, ; and quotes`,
      );
    const unsafe = ompArgs.find((arg) => WIN32_UNSAFE_ARG.test(arg));
    if (unsafe !== undefined)
      throw new Error(
        `spawn: argument ${JSON.stringify(unsafe)} would not reach omp verbatim`,
      );
    if (windowsTerminal !== null) {
      if (!WIN32_FULLY_QUALIFIED.test(windowsTerminal))
        throw new Error(
          `spawn: Windows Terminal path ${JSON.stringify(windowsTerminal)} must be absolute`,
        );
      return {
        command: windowsTerminal,
        args: ["-w", "new", "new-tab", "-d", ".", "--", ompBin, ...ompArgs],
      };
    }
    // `--` ends conhost's own options; everything after it is the client's
    // command line.
    return { command: CONHOST, args: ["--", ompBin, ...ompArgs] };
  }
  if (platform === "darwin") {
    // Terminal.app `do script` runs a login shell; cd + exec binds the window to
    // omp so closing omp closes the window.
    const line = [
      `cd ${shSingleQuote(cwd)} &&`,
      `exec ${shSingleQuote(ompBin)}`,
      ...ompArgs.map(shSingleQuote),
    ].join(" ");
    const script = `tell application "Terminal" to do script "${line
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')}"`;
    return { command: "osascript", args: ["-e", script] };
  }
  // linux/other: the Debian-alternatives terminal; the working directory comes
  // from the child process cwd that `spawnSession` sets.
  return { command: "x-terminal-emulator", args: ["-e", ompBin, ...ompArgs] };
}

/**
 * Start a detached launcher process. Resolves once the OS reports the process
 * started and rejects on the child's `error` event (e.g. ENOENT for a missing
 * terminal). Without that listener a failed launch is an unhandled `error`
 * event, which kills the host-agent. `windowsHide` stays false: it would hide
 * the new terminal window along with the session.
 */
export function launchDetached(
  { command, args }: TerminalCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<SpawnHandle> {
  const { promise, resolve, reject } = Promise.withResolvers<SpawnHandle>();
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    env,
  });
  // Stays attached for the child's lifetime: a later error (e.g. from `kill`)
  // must not become an unhandled `error` event either.
  child.on("error", reject);
  child.once("spawn", () => {
    child.unref();
    const pid = child.pid;
    if (typeof pid !== "number") {
      reject(new Error("spawn produced no pid"));
      return;
    }
    resolve({ pid, kill: () => child.kill() });
  });
  return promise;
}

/**
 * The omp executable a spawn launches, or null when it is missing. With no
 * shell in the win32 launch, omp is found here on the host-agent's PATH
 * (Bun.which never searches the cwd), and a missing omp fails now rather than
 * as a console window that flashes and closes.
 */
function launchedOmp(
  platform: NodeJS.Platform,
  requested: string,
): string | null {
  return platform === "win32" ? Bun.which(requested) : requested;
}

export interface LeaseCheckOptions {
  /** The omp executable, resolved as {@link spawnSession} resolves it. */
  ompBin?: string;
  /** Override platform detection (tests only). */
  platform?: NodeJS.Platform;
  /** Read the omp version (`omp --version`); tests pass one. */
  readVersion?: (bin: string) => Promise<string>;
  /** Run `omp session lease --json`; tests pass one. */
  readLease?: typeof ompSessionLease;
}

/**
 * Whether another live omp process holds stored session `sessionId` (`omp
 * session lease`, omp 18.14.1+), asked of the omp a resume spawn would
 * launch. Resuming a held session makes omp fork it to a new id. False when
 * the session is free or unknown, and whenever omp cannot say (missing, older
 * than the lease command, an unreadable version, a failed call): the resume
 * then goes ahead as it would without the check. Never rejects. Since omp
 * 19.5.0 the lease asks the omp daemon: a session held by an omp started
 * before it reads as free until that omp restarts, so the service also
 * refuses a resume of any session it lists as running.
 */
export async function resumeHeld(
  sessionId: string,
  opts: LeaseCheckOptions = {},
): Promise<boolean> {
  const ompBin = launchedOmp(
    opts.platform ?? process.platform,
    opts.ompBin ?? "omp",
  );
  if (ompBin === null) return false;
  const version = await (opts.readVersion ?? ompVersion)(ompBin).catch(
    () => "",
  );
  if (!meetsMinOmp(version, LEASE_MIN_OMP)) return false;
  return (opts.readLease ?? ompSessionLease)(ompBin, [sessionId]).then(
    (lease) => lease.held.includes(sessionId),
    () => false,
  );
}

const NO_TERMINAL =
  "spawn: this host has no x-terminal-emulator to open omp in";

/**
 * Launch omp for a phone `spawn` frame, in the terminal or, for `openIn:
 * "vscode"`, in VS Code ({@link requestVsCodeLaunch}) with the terminal as
 * the fallback. Everything the phone sent is checked before any process
 * starts or any launch request is written; a refusal rejects, which the
 * service reports as a failed spawn.
 */
export async function spawnSession(opts: SpawnOptions): Promise<SpawnResult> {
  const platform = opts.platform ?? process.platform;
  assertSpawnCwd(platform, opts.cwd);
  const info = await stat(opts.cwd).catch(() => undefined);
  if (!info?.isDirectory())
    throw new SpawnFailure(
      "bad-cwd",
      `spawn: cwd ${JSON.stringify(opts.cwd)} is not an existing directory`,
    );
  const inherited = opts.env ?? process.env;
  // Validate everything the phone sent before reading the omp version below.
  spawnArgs(opts);
  const requested = opts.ompBin ?? "omp";
  const ompBin = launchedOmp(platform, requested);
  if (ompBin === null)
    throw new SpawnFailure(
      "spawn-failed",
      `spawn: ${JSON.stringify(requested)} is not on the host-agent's PATH`,
    );
  // A Linux host opens omp in `x-terminal-emulator`; a headless server has
  // none, and launching would only fail after the fact. A VS Code spawn needs
  // it only to fall back.
  const vscode = opts.openIn === "vscode";
  const noTerminal =
    platform !== "win32" &&
    platform !== "darwin" &&
    (opts.posixTerminal === undefined
      ? Bun.which("x-terminal-emulator")
      : opts.posixTerminal) === null;
  if (noTerminal && !vscode) throw new SpawnFailure("no-terminal", NO_TERMINAL);
  // A resume on omp 18.10.3+ restores: omp resumes the session, then goes on
  // with the turn (and the subagents) a crashed or killed process left
  // unfinished. After a normal exit there is nothing to go on with, and it is
  // a plain resume. An unreadable version resumes.
  const restore =
    opts.resume !== undefined &&
    meetsMinOmp(
      await (opts.readVersion ?? ompVersion)(ompBin).catch(() => ""),
      RESTORE_MIN_OMP,
    );
  const ompArgs = spawnArgs({ ...opts, restore });
  // An npm-style `.cmd` shim starts `node` by name, and cmd.exe looks in the
  // working directory, the project the phone chose, before PATH. Only a shim
  // gets this: programs omp starts inherit it, and then find nothing in their
  // own directory without `.\`.
  const base =
    platform === "win32" && /\.(?:cmd|bat)$/i.test(ompBin)
      ? { ...inherited, [NO_CWD_LOOKUP]: "1" }
      : inherited;
  const env = opts.spawnId
    ? { ...base, OMP_REMOTE_SPAWN_ID: opts.spawnId }
    : base;
  // Windows Terminal is found on the host-agent's PATH like omp (never in the
  // cwd); without it the session opens in a plain conhost console.
  const windowsTerminal =
    platform === "win32"
      ? opts.windowsTerminal === undefined
        ? Bun.which("wt.exe")
        : opts.windowsTerminal
      : null;
  // Built before either route: on win32 it holds omp's path and arguments to
  // what reaches omp verbatim, which a VS Code launch needs too (omp in a VS
  // Code terminal may be a `.cmd` shim).
  const command = terminalCommand(
    platform,
    ompBin,
    ompArgs,
    opts.cwd,
    windowsTerminal,
  );
  const launch = opts.launch ?? launchDetached;
  // On win32 the launched process is wt.exe, which hands the tab to the
  // running Windows Terminal and exits, or conhost, which hosts omp's console.
  const terminal = async () => {
    if (noTerminal) throw new SpawnFailure("no-terminal", NO_TERMINAL);
    await launch(command, opts.cwd, env);
  };
  if (!vscode) {
    await terminal();
    return { route: "terminal" };
  }
  // A request that cannot be written or claimed leaves no file behind; the
  // terminal still opens the session the phone asked for.
  const outcome = await requestVsCodeLaunch({
    agentDir: opts.agentDir ?? ompAgentDir(),
    cwd: opts.cwd,
    args: ompArgs,
    env: base,
    spawnId: opts.spawnId,
    launch,
    now: opts.now,
    sleep: opts.sleep,
  }).catch((): "request-failed" => "request-failed");
  if (outcome === "existing-window") return { route: "vscode-window" };
  if (outcome === "new-window") return { route: "vscode-new-window" };
  await terminal();
  return { route: "terminal-fallback", fallback: outcome };
}
