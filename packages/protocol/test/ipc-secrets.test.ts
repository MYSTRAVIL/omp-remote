import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ipcTokenPath,
  loadOrCreateSecret,
  readSecret,
  resolveIpcToken,
} from "../src/ipc";
import {
  checkOwnerOnly,
  restrictToOwner,
  windowsAccount,
} from "../src/ipc-secrets";
import type { AclApi } from "../src/win-acl";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-secrets-"));
  dirs.push(dir);
  return dir;
}

test("a secret is created once as 32 random bytes and then reused", async () => {
  const path = join(await tempDir(), "state", "dev-client-secret");
  expect(await readSecret(path)).toBeUndefined();

  const secret = await loadOrCreateSecret(path);
  expect(Buffer.from(secret, "base64url")).toHaveLength(32);
  expect(Buffer.from(secret, "base64url").toString("base64url")).toBe(secret);

  expect(await loadOrCreateSecret(path)).toBe(secret);
  expect(await readSecret(path)).toBe(secret);
});

test.skipIf(process.platform === "win32")(
  "a created secret is owner-only (0600) in an owner-only directory",
  async () => {
    const dir = join(await tempDir(), "state");
    const path = join(dir, "ipc-token");
    await loadOrCreateSecret(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  },
);

test("concurrent creators agree on one secret and leave no temp files", async () => {
  const dir = await tempDir();
  const path = join(dir, "ipc-token");
  const secrets = await Promise.all(
    Array.from({ length: 16 }, () => loadOrCreateSecret(path)),
  );
  expect(new Set(secrets).size).toBe(1);
  expect(await readSecret(path)).toBe(secrets[0]);
  expect(await readdir(dir)).toEqual(["ipc-token"]);
});

test("an empty or malformed secret file is refused, never trusted", async () => {
  const path = join(await tempDir(), "dev-client-secret");
  await writeFile(path, "\n");
  await expect(loadOrCreateSecret(path)).rejects.toThrow();
  await writeFile(path, "short,secret");
  await expect(readSecret(path)).rejects.toThrow();
});

test("the IPC token is the per-install file; a stale OMP_REMOTE_TOKEN no longer overrides it", async () => {
  const env = { OMP_REMOTE_STATE_DIR: await tempDir() };
  const token = await resolveIpcToken(env);
  expect(await readSecret(ipcTokenPath(env))).toBe(token);
  expect(await resolveIpcToken({ ...env, OMP_REMOTE_TOKEN: "dev-token" })).toBe(
    token,
  );
});

test("messages name the account domain-qualified, so a user named like the machine is not taken for it", () => {
  // User `Chef` on machine `CHEF`: a bare `Chef` reads as the machine.
  expect(windowsAccount({ USERDOMAIN: "CHEF" }, "Chef")).toBe("CHEF\\Chef");
  expect(windowsAccount({ USERDOMAIN: "CORP" }, "CORP\\chef")).toBe(
    "CORP\\chef",
  );
  expect(windowsAccount({}, "chef")).toBe("chef");
});

const FILE = "C:\\Users\\me\\.omp-remote\\ipc-token";
const OWNER = Uint8Array.of(1, 5, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 7, 0, 0, 0);
const SYSTEM = Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0);

/**
 * Fake Win32 ACL calls: this process runs as OWNER, and the file's ACL lists
 * `aces` (an Error: it cannot be read). `fail.owner`: the process account
 * cannot be read; `fail.grant`: setting the ACL fails.
 */
function fakeAcl(
  aces: Uint8Array[] | undefined | Error,
  fail: { owner?: Error; grant?: Error } = {},
) {
  const calls: string[] = [];
  const granted: Uint8Array[] = [];
  const acl: AclApi = {
    currentUserSid() {
      calls.push("owner");
      if (fail.owner) throw fail.owner;
      return OWNER;
    },
    grantOnly(file, sid) {
      calls.push(`grant ${file}`);
      granted.push(sid);
      if (fail.grant) throw fail.grant;
    },
    aceSids(file) {
      calls.push(`read ${file}`);
      if (aces instanceof Error) throw aces;
      return aces;
    },
  };
  return { acl, calls, granted };
}

test("restrictToOwner grants the process's account alone, then reads the ACL back", async () => {
  const fake = fakeAcl([OWNER]);
  expect(await restrictToOwner(FILE, fake.acl)).toBeUndefined();
  expect(fake.calls).toEqual([
    "owner",
    `grant ${FILE}`,
    "owner",
    `read ${FILE}`,
  ]);
  expect(fake.granted).toEqual([OWNER]);
});

test("restrictToOwner reports, never throws, when Windows refuses or the ACL still shares", async () => {
  const noAccount = fakeAcl([OWNER], { owner: new Error("no token") });
  expect(await restrictToOwner(FILE, noAccount.acl)).toBe("acl-call-failed");
  expect(noAccount.calls).toEqual(["owner"]);
  const refused = fakeAcl([OWNER], { grant: new Error("access denied") });
  expect(await restrictToOwner(FILE, refused.acl)).toBe("acl-call-failed");
  const unreadable = fakeAcl(new Error("access denied"));
  expect(await restrictToOwner(FILE, unreadable.acl)).toBe("acl-call-failed");
  const stillShared = fakeAcl([OWNER, SYSTEM]);
  expect(await restrictToOwner(FILE, stillShared.acl)).toBe(
    "acl-not-owner-only",
  );
});

test("only an ACL whose every entry is the owner's SID counts as owner-only", async () => {
  const check = (aces: Uint8Array[] | undefined) =>
    checkOwnerOnly(FILE, fakeAcl(aces).acl);
  expect(await check([OWNER])).toBeUndefined();
  expect(await check([OWNER, OWNER])).toBeUndefined();
  expect(await check([SYSTEM, OWNER])).toBe("acl-not-owner-only");
  // A SID that only starts like the owner's is someone else.
  expect(await check([OWNER.subarray(0, 12)])).toBe("acl-not-owner-only");
  // An entry whose SID cannot be placed, an empty ACL, a null ACL (everyone).
  expect(await check([OWNER, new Uint8Array()])).toBe("acl-not-owner-only");
  expect(await check([])).toBe("acl-not-owner-only");
  expect(await check(undefined)).toBe("acl-not-owner-only");
});

test("checkOwnerOnly only reads the ACL: it never changes what it reports on", async () => {
  const owned = fakeAcl([OWNER]);
  expect(await checkOwnerOnly(FILE, owned.acl)).toBeUndefined();
  expect(owned.calls).toEqual(["owner", `read ${FILE}`]);
  const missing = fakeAcl(new Error("file not found"));
  expect(await checkOwnerOnly(FILE, missing.acl)).toBe("acl-call-failed");
  expect(missing.granted).toEqual([]);
});

/** The entries `icacls` lists for `path` (`DOMAIN\user:(F)`), read independently of the Win32 calls. */
function icaclsPrincipals(path: string): string[] {
  const listing = Bun.spawnSync(["icacls", path]).stdout.toString();
  const aces = listing
    .slice(path.length)
    .split(/\r?\n/)
    .map((line) => line.trim());
  return aces.slice(0, aces.indexOf(""));
}

test.skipIf(process.platform !== "win32")(
  "on Windows, a file with its folder's inherited ACL is open to others until restricted, then lists only the account",
  async () => {
    const path = join(await tempDir(), "secret");
    await writeFile(path, "x");
    expect(await checkOwnerOnly(path)).toBe("acl-not-owner-only");
    expect(await restrictToOwner(path)).toBeUndefined();
    expect(await checkOwnerOnly(path)).toBeUndefined();
    // Full control for the account alone, nothing inherited.
    expect(icaclsPrincipals(path).map((ace) => ace.toLowerCase())).toEqual([
      `${windowsAccount().toLowerCase()}:(f)`,
    ]);
    expect(await checkOwnerOnly(join(path, "..", "missing"))).toBe(
      "acl-call-failed",
    );
  },
);

test.skipIf(process.platform !== "win32")(
  "a new secret file on Windows grants only the current user",
  async () => {
    const path = join(await tempDir(), "ipc-token");
    const failures: string[] = [];
    await loadOrCreateSecret(path, { onAclFailure: (f) => failures.push(f) });
    expect(failures).toEqual([]);
    // Read the ACL back independently: one ACE, for the current account.
    const granted = icaclsPrincipals(path);
    expect(granted).toHaveLength(1);
    expect(granted[0]?.toLowerCase()).toStartWith(
      `${windowsAccount().toLowerCase()}:(`,
    );
  },
);
