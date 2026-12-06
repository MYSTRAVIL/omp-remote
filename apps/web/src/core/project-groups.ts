import { type WorktreeNames, worktreeFromPath } from "@omp-remote/protocol";
import type { KnownProject } from "./launch-preferences";

/** A remembered worktree, listed under its repo by its own folder name. */
export interface WorktreeEntry {
  readonly name: string;
  readonly project: KnownProject;
}

/** One repo or plain project in New session's list. */
export interface ProjectGroup {
  /** The repo's (or project's) folder name. */
  readonly name: string;
  /** Remembered directories of that name that are not worktrees: normally one main checkout. */
  readonly checkouts: readonly KnownProject[];
  readonly worktrees: readonly WorktreeEntry[];
}

/**
 * Group remembered projects by repo: every worktree goes under its repo's
 * name, beside the main checkout when that is remembered too. The repo comes
 * from the host (`KnownProject.repo`), a `<repo>/.worktrees/<name>` path, or,
 * failing both, a remembered directory above it with a `worktrees` folder in
 * between (`<repo>/overnight/runs/x/worktrees/<name>`).
 */
export function groupProjects(
  projects: readonly KnownProject[],
): ProjectGroup[] {
  const named = new Map<KnownProject, WorktreeNames>();
  for (const project of projects) {
    const names =
      project.repo !== undefined
        ? { repo: project.repo, worktree: project.worktree ?? project.project }
        : worktreeFromPath(project.cwd);
    if (names) named.set(project, names);
  }
  const plain = projects.filter((project) => !named.has(project));
  const groups = new Map<
    string,
    { checkouts: KnownProject[]; worktrees: WorktreeEntry[] }
  >();
  const bucket = (name: string) => {
    let group = groups.get(name);
    if (!group) {
      group = { checkouts: [], worktrees: [] };
      groups.set(name, group);
    }
    return group;
  };
  for (const project of projects) {
    const names = named.get(project);
    if (names) {
      bucket(names.repo).worktrees.push({ name: names.worktree, project });
      continue;
    }
    const parent = worktreeParent(project, plain);
    if (parent)
      bucket(parent.project).worktrees.push({ name: project.project, project });
    else bucket(project.project).checkouts.push(project);
  }
  return [...groups]
    .sort(([a], [b]) => byText(a, b))
    .map(([name, group]) => ({
      name,
      checkouts: group.checkouts.sort((a, b) => byText(a.cwd, b.cwd)),
      worktrees: group.worktrees.sort(
        (a, b) =>
          byText(a.name, b.name) || byText(a.project.cwd, b.project.cwd),
      ),
    }));
}

/** Every project in the order the groups list them: each group's checkouts, then its worktrees. */
export function projectOrder(groups: readonly ProjectGroup[]): KnownProject[] {
  return groups.flatMap((group) => [
    ...group.checkouts,
    ...group.worktrees.map((entry) => entry.project),
  ]);
}

/**
 * The groups narrowed to the directories whose repo, name or path holds
 * every word of `query`, ignoring case. A blank query changes nothing.
 */
export function filterGroups(
  groups: readonly ProjectGroup[],
  query: string,
): readonly ProjectGroup[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return groups;
  const hit = (group: string, name: string, cwd: string): boolean => {
    const text = `${group} ${name} ${cwd}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const result: ProjectGroup[] = [];
  for (const group of groups) {
    const checkouts = group.checkouts.filter((project) =>
      hit(group.name, project.project, project.cwd),
    );
    const worktrees = group.worktrees.filter((entry) =>
      hit(group.name, entry.name, entry.project.cwd),
    );
    if (checkouts.length + worktrees.length > 0)
      result.push({ name: group.name, checkouts, worktrees });
  }
  return result;
}

/** The nearest remembered plain directory above `project` with a
 *  `worktrees` or `.worktrees` folder between them, if any. */
function worktreeParent(
  project: KnownProject,
  plain: readonly KnownProject[],
): KnownProject | undefined {
  const path = normalize(project.cwd);
  let best: KnownProject | undefined;
  let bestLength = 0;
  for (const candidate of plain) {
    const base = normalize(candidate.cwd);
    if (base.length <= bestLength || !path.startsWith(`${base}/`)) continue;
    const between = path
      .slice(base.length + 1)
      .split("/")
      .slice(0, -1);
    if (!between.some((part) => part === "worktrees" || part === ".worktrees"))
      continue;
    best = candidate;
    bestLength = base.length;
  }
  return best;
}

/** Forward slashes, no trailing one, lower case: Windows paths ignore case. */
function normalize(cwd: string): string {
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function byText(a: string, b: string): number {
  return (
    a.localeCompare(b, undefined, { sensitivity: "base" }) ||
    (a < b ? -1 : a > b ? 1 : 0)
  );
}
