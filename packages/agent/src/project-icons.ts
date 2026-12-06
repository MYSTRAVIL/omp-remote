import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROJECT_ICON_MAX_BYTES,
  type ProjectIcon,
  type ProjectIconEntry,
  type ProjectIconsFrame,
  type SessionMeta,
  worktreeFromPath,
} from "@omp-remote/protocol";
import { worktreeRepoDir } from "@omp-remote/protocol/worktree";

/** Where a project's icon is looked for, in order: the convention Coral reads too. */
const CANDIDATES: readonly { file: string; type: ProjectIcon["type"] }[] = [
  { file: "icon.svg", type: "image/svg+xml" },
  { file: "icon.png", type: "image/png" },
];

/**
 * The icon at a project root: `icon.svg`, else `icon.png`. A candidate that
 * is empty, larger than {@link PROJECT_ICON_MAX_BYTES}, unreadable or not a
 * plain file (a symlink could point at any file on the host) is passed over,
 * as Coral passes it over.
 */
export function readProjectIcon(root: string): ProjectIcon | undefined {
  for (const { file, type } of CANDIDATES) {
    const path = join(root, file);
    try {
      const stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.size === 0 ||
        stat.size > PROJECT_ICON_MAX_BYTES
      )
        continue;
      const bytes = readFileSync(path);
      if (bytes.length === 0 || bytes.length > PROJECT_ICON_MAX_BYTES) continue;
      return { type, data: bytes.toString("base64") };
    } catch {
      // Missing or unreadable: the next candidate, else no icon.
    }
  }
  return undefined;
}

/**
 * The project root a listed session belongs to, and the heading the session
 * list shows for it (the phone groups by `repo`, else a `.worktrees/<name>`
 * path's repo, else `project`). The root is the main checkout of a linked
 * worktree, so every worktree of a repo shares the repo's icon; any other
 * session's root is its cwd, the folder its heading names.
 */
export function projectRoot(
  session: SessionMeta,
): Omit<ProjectIconEntry, "icon"> {
  return {
    root: worktreeRepoDir(session.cwd) ?? session.cwd,
    name:
      session.repo ?? worktreeFromPath(session.cwd)?.repo ?? session.project,
  };
}

/**
 * The `projectIcons` a machine sends: kept for every replay, and built again
 * (reading each root's icon) only when the session list names a different
 * set of roots, so an unchanged set is never sent twice.
 */
export class ProjectIcons {
  readonly #read: (root: string) => ProjectIcon | undefined;
  /** The roots the last frame was built for; "" before any. */
  #roots = "";
  #frame: ProjectIconsFrame | undefined;

  constructor(
    read: (root: string) => ProjectIcon | undefined = readProjectIcon,
  ) {
    this.#read = read;
  }

  /** The latest frame, for a replay; undefined until a session was listed. */
  get frame(): ProjectIconsFrame | undefined {
    return this.#frame;
  }

  /** The frame to send for a new session list, or undefined when it names
   *  the same project roots as the last one. */
  observe(sessions: readonly SessionMeta[]): ProjectIconsFrame | undefined {
    const byRoot = new Map<string, Omit<ProjectIconEntry, "icon">>();
    for (const session of sessions) {
      // No folder to read from (and none to resolve against but the agent's own).
      if (session.cwd === "") continue;
      const entry = projectRoot(session);
      byRoot.set(`${entry.root}\0${entry.name}`, entry);
    }
    const sorted = [...byRoot].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const roots = sorted.map(([key]) => key).join("\n");
    if (roots === this.#roots) return undefined;
    this.#roots = roots;
    const projects = sorted.map(([, entry]): ProjectIconEntry => {
      const icon = this.#read(entry.root);
      return icon === undefined ? entry : { ...entry, icon };
    });
    this.#frame = { t: "projectIcons", projects };
    return this.#frame;
  }
}
