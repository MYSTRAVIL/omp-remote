import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { InstallSecret } from "./local-auth";
import type { AclApi } from "./win-acl";

type Env = Record<string, string | undefined>;

/** The host-agent's per-install state: `OMP_REMOTE_STATE_DIR`, else `~/.omp-remote`. */
export function stateDir(env: Env = process.env): string {
  const override = env.OMP_REMOTE_STATE_DIR;
  return override ? override : join(homedir(), ".omp-remote");
}

/** The token a bridge presents in its IPC `hello`. */
export function ipcTokenPath(env: Env = process.env): string {
  return join(stateDir(env), "ipc-token");
}

/**
 * The current Windows account as `DOMAIN\user`, the way messages name it: the
 * domain from `USERDOMAIN` (the computer name for a local account), so a user
 * named like the machine is not mistaken for it. Bare only when `USERDOMAIN`
 * is unset. The ACL calls take the account from the process token instead.
 */
export function windowsAccount(
  env: Env = process.env,
  username: string = userInfo().username,
): string {
  const domain = env.USERDOMAIN;
  return domain && !username.includes("\\")
    ? `${domain}\\${username}`
    : username;
}

/** The secret the loopback dev client must offer. */
export function devClientSecretPath(env: Env = process.env): string {
  return join(stateDir(env), "dev-client-secret");
}

/** The secret stored at `path`, or `undefined` if the file does not exist. */
export async function readSecret(path: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return InstallSecret.parse(raw.trim());
}

/**
 * Why a Windows secret file could not be made owner-only. The secret is still
 * usable (it keeps the state dir's inherited ACL); the caller logs a warning.
 * - `acl-call-failed`: Windows could not read this process's account, or set
 *   or read the file's ACL.
 * - `acl-not-owner-only`: the ACL was read but still grants someone else.
 */
export type SecretAclFailure = "acl-call-failed" | "acl-not-owner-only";

export interface SecretOptions {
  /** A Windows secret file kept a non-owner-only ACL; never thrown. */
  onAclFailure?: (failure: SecretAclFailure) => void;
}

/**
 * Whether `file`'s ACL grants only the account this process runs as:
 * `undefined` when every entry names it, else why not. A null or empty ACL is
 * not owner-only. Read-only; never throws. `acl` replaces the Win32 calls in
 * tests.
 */
export async function checkOwnerOnly(
  file: string,
  acl?: AclApi,
): Promise<SecretAclFailure | undefined> {
  try {
    // Imported on first use: only Windows has the Win32 calls.
    const api = acl ?? (await import("./win-acl")).windowsAcl();
    const owner = api.currentUserSid();
    const sids = api.aceSids(file);
    const ownerOnly =
      sids !== undefined &&
      sids.length > 0 &&
      sids.every(
        (sid) =>
          sid.length === owner.length &&
          sid.every((byte, i) => byte === owner[i]),
      );
    return ownerOnly ? undefined : "acl-not-owner-only";
  } catch {
    return "acl-call-failed";
  }
}

/**
 * Restrict `file` on Windows to the account this process runs as: inheritance
 * off and one full-control entry, set through the Win32 security API with no
 * process started, then read back to verify nobody else is granted. Returns
 * why it failed instead of throwing: an over-broad ACL is a warning, not a
 * startup failure. `acl` replaces the Win32 calls in tests.
 */
export async function restrictToOwner(
  file: string,
  acl?: AclApi,
): Promise<SecretAclFailure | undefined> {
  let api: AclApi;
  try {
    api = acl ?? (await import("./win-acl")).windowsAcl();
    api.grantOnly(file, api.currentUserSid());
  } catch {
    return "acl-call-failed";
  }
  return checkOwnerOnly(file, api);
}

/**
 * The secret stored at `path`, created owner-only on first use: 0600 in a 0700
 * directory on Unix, an ACL granting only the current user on Windows. Safe
 * against concurrent creators — the agent and every bridge may race to create
 * `ipc-token`: the secret is written to a private temp file, restricted, and
 * published with `link`, which never replaces an existing file. Readers
 * therefore see no file or a complete one, and every caller gets the winner.
 */
export async function loadOrCreateSecret(
  path: string,
  opts: SecretOptions = {},
): Promise<string> {
  const existing = await readSecret(path);
  if (existing !== undefined) return existing;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("base64url");
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temp, secret, { flag: "wx", mode: 0o600 });
  try {
    await chmod(temp, 0o600);
    // A hard link shares the file's ACL, so the published name is never broad.
    if (process.platform === "win32") {
      const failure = await restrictToOwner(temp);
      if (failure) opts.onAclFailure?.(failure);
    }
    await link(temp, path);
    return secret;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await rm(temp, { force: true });
  }
  const winner = await readSecret(path);
  if (winner === undefined) throw new Error(`secret disappeared: ${path}`);
  return winner;
}

/** The IPC token shared by the host-agent and its bridges: the per-install `ipc-token` file. */
export async function resolveIpcToken(
  env: Env = process.env,
  opts: SecretOptions = {},
): Promise<string> {
  return loadOrCreateSecret(ipcTokenPath(env), opts);
}
