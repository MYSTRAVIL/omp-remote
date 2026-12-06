import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const bridgeDir = fileURLToPath(
  new URL("../../../../packages/bridge/", import.meta.url),
);

/** How many replaced bridge copies stay beside the installed one. */
export const BRIDGE_BACKUPS_KEPT = 2;

/** OMP loads global extensions from `~/.omp/agent/extensions/`; OMP takes the `.ts` name. */
export function bridgeInstallPath(home: string = homedir()): string {
  return join(home, ".omp", "agent", "extensions", "omp-remote-bridge.ts");
}

/** The suffix of a backup: `.bak-<unix seconds>`. */
const BACKUP = /\.bak-(\d+)$/;

/**
 * Delete the replaced copies of the bridge at `dest` (`<name>.bak-<unix
 * seconds>`) except the newest `keep`. Returns the paths removed.
 */
export async function pruneBridgeBackups(
  dest: string = bridgeInstallPath(),
  keep: number = BRIDGE_BACKUPS_KEPT,
): Promise<string[]> {
  const dir = dirname(dest);
  const name = basename(dest);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const backups = entries
    .filter((entry) => entry.startsWith(`${name}.bak-`))
    .map((entry) => ({ entry, at: Number(BACKUP.exec(entry)?.[1]) }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => b.at - a.at);
  const stale = backups.slice(keep).map(({ entry }) => join(dir, entry));
  for (const path of stale) await rm(path, { force: true });
  return stale;
}

/**
 * Build this checkout's `packages/bridge` with its own `build.ts` and return
 * the bundle's text, left in `packages/bridge/dist/omp-remote-bridge.js`.
 * `doctor` compares it with the installed bridge; `install` builds the bridge
 * inside the release instead.
 */
export async function buildBridge(): Promise<string> {
  const build = Bun.spawn([process.execPath, join(bridgeDir, "build.ts")], {
    cwd: bridgeDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    build.exited,
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(
      `bridge build failed (exit ${code}): ${(stderr || stdout).trim()}`,
    );
  return Bun.file(join(bridgeDir, "dist", "omp-remote-bridge.js")).text();
}

/**
 * Where `install` moves the bridge it replaces: `<dest>.bak-<unix seconds>`.
 * The newest {@link BRIDGE_BACKUPS_KEPT} stay; a rollback moves it back.
 */
export function bridgeBackupPath(dest: string, now: number): string {
  return `${dest}.bak-${Math.floor(now / 1000)}`;
}

/**
 * Remove the installed bridge and prune its backups to the newest one. omp
 * loads whatever is in
 * `~/.omp/agent/extensions/`, so it would otherwise stay in every new omp
 * session after omp-remote is gone. True when a bridge was there.
 */
export async function uninstallBridge(
  dest: string = bridgeInstallPath(),
): Promise<boolean> {
  const present = await Bun.file(dest).exists();
  await rm(dest, { force: true });
  await pruneBridgeBackups(dest, 1);
  return present;
}
