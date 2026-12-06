import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stateDir } from "@omp-remote/protocol/ipc";
import { LINUX_UNIT_NAME } from "./linux";
import { type WindowsServicePaths, windowsServicePaths } from "./windows";

/** Absolute, so the service finds the same dir whatever its cwd. */
export function resolvedStateDir(): string {
  return resolve(stateDir());
}

export function windowsPaths(): WindowsServicePaths {
  return windowsServicePaths({
    stateDir: resolvedStateDir(),
    appData: process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
  });
}

/** The systemd user unit `omp-remote install` writes. */
export function linuxUnitPath(): string {
  return join(homedir(), ".config", "systemd", "user", LINUX_UNIT_NAME);
}

/**
 * Whether `omp-remote install` has registered omp-remote to start at login:
 * the supervisor and Startup launcher on Windows, the unit file on Linux.
 * False elsewhere, where install does not work either.
 */
export function serviceInstalled(): boolean {
  if (process.platform === "win32") {
    const paths = windowsPaths();
    return existsSync(paths.supervisor) && existsSync(paths.startup);
  }
  if (process.platform === "linux") return existsSync(linuxUnitPath());
  return false;
}
