/**
 * A working directory as this device keeps and compares it: with its drive
 * letter in upper case. Windows ignores that case and programs disagree on it
 * (VS Code hands its terminals `d:\x`, a shell `D:\x`), so one folder would
 * otherwise be two projects.
 */
export function projectPath(cwd: string): string {
  return /^[a-z]:(?:[\\/]|$)/.test(cwd)
    ? cwd.charAt(0).toUpperCase() + cwd.slice(1)
    : cwd;
}
