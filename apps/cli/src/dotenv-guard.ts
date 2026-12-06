import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The files Bun autoloads from the working directory into `process.env`
 * unless started with `--no-env-file`: `.env`, `.env.local` and the
 * `NODE_ENV`-specific pair, for every `NODE_ENV` it knows.
 */
const AUTOLOADED = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
] as const;

/**
 * The `.env` files Bun may have loaded from `cwd` into this process: none when
 * it ran with `--no-env-file`.
 */
export function autoloadedEnvFiles(
  cwd: string,
  execArgv: readonly string[],
  exists: (path: string) => boolean = existsSync,
): string[] {
  if (execArgv.includes("--no-env-file")) return [];
  return AUTOLOADED.map((name) => join(cwd, name)).filter(exists);
}

/**
 * The variables that move where omp-remote keeps its state and secrets, how
 * it reaches the network, or what it runs: its own settings, the home and
 * temp directories its default paths hang off, `PATH`, and proxy, TLS and
 * runtime switches. A project's `.env` has no business setting these.
 */
const SENSITIVE =
  /^(OMP_REMOTE_.*|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PATH|PATHEXT|TEMP|TMP|TMPDIR|XDG_.*|.*_PROXY|NODE_.*|SSL_.*|BUN_.*|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE)$/i;

/** The variable names a dotenv file `text` assigns (`KEY=…`, `export KEY=…`; comments skipped). */
export function definedKeys(text: string): string[] {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(
      line,
    )?.[1];
    if (key !== undefined) keys.push(key);
  }
  return keys;
}

/** An autoloaded file that sets something omp-remote must not take from a folder it does not own. */
export interface RiskyEnvFile {
  file: string;
  keys: string[];
}

/**
 * The autoloaded files in `cwd` that set a sensitive variable. An ordinary
 * project `.env` (an API key, a port) is harmless: omp-remote reads no
 * setting from it, so only one that could redirect its state, secrets,
 * network or processes is refused. A file that cannot be read counts as risky.
 */
export function riskyEnvFiles(
  cwd: string,
  execArgv: readonly string[],
  exists: (path: string) => boolean = existsSync,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): RiskyEnvFile[] {
  const risky: RiskyEnvFile[] = [];
  for (const file of autoloadedEnvFiles(cwd, execArgv, exists)) {
    let keys: string[];
    try {
      keys = definedKeys(read(file));
    } catch {
      risky.push({ file, keys: ["(unreadable)"] });
      continue;
    }
    const sensitive = keys.filter((key) => SENSITIVE.test(key));
    if (sensitive.length > 0) risky.push({ file, keys: sensitive });
  }
  return risky;
}

/**
 * Whether `argv` only asks the CLI to describe itself (`--help`, `--version`,
 * no command at all): such a run reads no state and starts nothing, so an
 * environment it was started in cannot matter.
 */
export function onlyDescribes(argv: readonly string[]): boolean {
  const [first] = argv;
  return (
    first === undefined ||
    first === "help" ||
    first === "--version" ||
    first === "-V" ||
    argv.includes("--help") ||
    argv.includes("-h")
  );
}
