import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** A file `install` puts in place while the service is stopped. */
export interface LiveFile {
  path: string;
  bytes: Uint8Array;
  /** Where the file it replaces goes; default `<path>.bak`. */
  backup?: string;
}

/**
 * Replace a running service with a new one, and go back to the old one when
 * the new one does not come up healthy. The caller builds everything first;
 * only the switch itself happens with the service stopped.
 */
export interface ServiceSwitch {
  /** The service definition (supervisor script or unit). A rollback needs the one it replaces. */
  definition: LiveFile;
  /** Files that go live with it: the launcher, the bridge, the release pointer. */
  files: readonly LiveFile[];
  /** Stop the running service; resolves once it is gone. */
  stop(): Promise<void>;
  /** Start the service from the files in place. */
  start(): Promise<void>;
  /** Wait for the new service; false when it never became healthy. */
  healthy(): Promise<boolean>;
  /** Runs while the service is stopped, before the files go live (legacy cleanup). */
  whileStopped?(): Promise<void>;
  /** Where progress lines go. */
  print(line: string): void;
}

/**
 * `healthy`: the new service runs. `unhealthy`: it does not, and there was no
 * service before to go back to, so it stays. `rolled-back`: it did not come up,
 * and the old service runs again from the files it had.
 */
export type SwitchOutcome = "healthy" | "unhealthy" | "rolled-back";

function stagedPath(file: LiveFile): string {
  return `${file.path}.new`;
}

function backupPath(file: LiveFile): string {
  return file.backup ?? `${file.path}.bak`;
}

/** A file that went live, and whether it replaced one (now at its backup path). */
interface Placed {
  file: LiveFile;
  replaced: boolean;
}

/** Put the files back as they were before `placed` went live, newest first. */
async function restore(placed: readonly Placed[]): Promise<void> {
  for (const { file, replaced } of [...placed].reverse()) {
    if (replaced) await rename(backupPath(file), file.path);
    else await rm(file.path, { force: true });
  }
}

/**
 * Run the switch: write every new file beside its target (`<path>.new`) while
 * the old service still runs, stop it, move the old files to their backups and
 * the new ones in place, start, and wait for health. A new service that fails
 * to start or never turns healthy is stopped, the old files come back and the
 * old service starts again (`rolled-back`); with no service before, the new
 * one stays (`unhealthy`). A failure in the switch itself also puts the old
 * files back, then rethrows.
 */
export async function switchService(sw: ServiceSwitch): Promise<SwitchOutcome> {
  const files = [sw.definition, ...sw.files];
  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(stagedPath(file), file.bytes);
  }
  const hadService = existsSync(sw.definition.path);
  try {
    await sw.stop();
  } catch (err) {
    for (const file of files) await rm(stagedPath(file), { force: true });
    throw err;
  }
  const placed: Placed[] = [];
  try {
    await sw.whileStopped?.();
    for (const file of files) {
      const replaced = existsSync(file.path);
      if (replaced) await rename(file.path, backupPath(file));
      placed.push({ file, replaced });
      await rename(stagedPath(file), file.path);
    }
    await sw.start();
  } catch (err) {
    sw.print("  the new service did not start; putting the old one back");
    await sw.stop().catch(() => undefined);
    await restore(placed);
    for (const file of files) await rm(stagedPath(file), { force: true });
    if (hadService) await sw.start();
    throw err;
  }
  if (await sw.healthy()) return "healthy";
  if (!hadService) return "unhealthy";
  sw.print("  the new service is not healthy; going back to the old one");
  await sw.stop();
  await restore(placed);
  await sw.start();
  return "rolled-back";
}
