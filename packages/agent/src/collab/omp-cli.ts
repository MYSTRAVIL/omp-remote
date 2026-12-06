/**
 * omp CLI calls. Host enumeration and link resolution are handled in-process
 * by {@link CollabRegistryClient}; what still shells out to the omp CLI is the
 * `--version` probe that decides whether this omp is new enough to expose the
 * local Collab host registry at all, and whether a resume spawn can use
 * `--restore` and `omp session lease` (`spawn.ts`), that lease check, and
 * `omp config get|set` (`collab.relayUrl`, read by `doctor`, set by `install`).
 */
import { z } from "zod";

export const MIN_OMP_VERSION = "18.1.20";

/** The omp this omp-remote release was tested with. The release flow sets it
 *  to the release machine's `omp --version`; `doctor` warns on a newer omp. */
export const TESTED_OMP_VERSION = "19.4.6";

/** How long `omp session lease` may run (about 0.4 s when healthy) before it
 *  is killed and the check counts as failed. */
const LEASE_TIMEOUT_MS = 5_000;

/** How long `omp config get|set` may run before it is killed. */
const CONFIG_TIMEOUT_MS = 5_000;

/** `omp config get <key> --json` output. */
const ConfigValue = z.object({ value: z.unknown() });

/** `omp session lease --json` output (omp 18.14.1+). Ids that are not held
 *  are in neither list; `unknown` ones could not be probed. */
const SessionLease = z.object({
  held: z.array(z.string()),
  unknown: z.array(z.string()),
});
export type SessionLease = z.infer<typeof SessionLease>;

/** Extract a semver triple from arbitrary version text (e.g. `omp/18.1.20`). */
function parseSemver(
  text: string,
): { major: number; minor: number; patch: number } | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** True when `version` is at or above the Collab min-omp floor. */
export function meetsMinOmp(
  version: string,
  floor: string = MIN_OMP_VERSION,
): boolean {
  const v = parseSemver(version);
  const f = parseSemver(floor);
  if (!v || !f) return false;
  if (v.major !== f.major) return v.major > f.major;
  if (v.minor !== f.minor) return v.minor > f.minor;
  return v.patch >= f.patch;
}

/** Read the installed omp version string (e.g. `omp/18.2.5`) from `bin`. */
export async function ompVersion(bin: string): Promise<string> {
  const proc = Bun.spawn([bin, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.trim();
}

/**
 * Ask the omp at `bin` which of `ids` a running omp process holds, without
 * taking any lease (`omp session lease --json -- <id>...`). Rejects when omp
 * fails, runs past {@link LEASE_TIMEOUT_MS}, or prints anything but the lease
 * JSON (an omp older than 18.14.1 has no such command).
 */
export async function ompSessionLease(
  bin: string,
  ids: readonly string[],
): Promise<SessionLease> {
  const proc = Bun.spawn([bin, "session", "lease", "--json", "--", ...ids], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: LEASE_TIMEOUT_MS,
    windowsHide: true,
  });
  const [stdout, code] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`omp session lease exited with ${code}`);
  return SessionLease.parse(JSON.parse(stdout));
}

/**
 * Whether `value` (omp's `collab.relayUrl`) names the relay the host-agent
 * serves on loopback `port`. omp keeps only the origin, so a path is ignored
 * and `localhost` counts as `127.0.0.1`.
 */
export function isLoopbackRelayUrl(value: string, port: number): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "ws:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      (url.port === "" ? "80" : url.port) === String(port)
    );
  } catch {
    return false;
  }
}

/**
 * The value of omp setting `key` as a string (`omp config get <key> --json`),
 * or undefined when omp cannot be run, runs past {@link CONFIG_TIMEOUT_MS},
 * prints something else, or the value is not a string.
 */
export async function ompConfigGet(
  bin: string,
  key: string,
): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([bin, "config", "get", key, "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: CONFIG_TIMEOUT_MS,
      windowsHide: true,
    });
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (code !== 0) return undefined;
    const { value } = ConfigValue.parse(JSON.parse(stdout));
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Set omp setting `key` (`omp config set <key> <value>`). Rejects when omp fails or runs past {@link CONFIG_TIMEOUT_MS}. */
export async function ompConfigSet(
  bin: string,
  key: string,
  value: string,
): Promise<void> {
  const proc = Bun.spawn([bin, "config", "set", key, value], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    timeout: CONFIG_TIMEOUT_MS,
    windowsHide: true,
  });
  const [stderr, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `omp config set ${key} exited with ${code}${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}`,
    );
}
