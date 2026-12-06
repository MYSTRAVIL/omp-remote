/** A git worktree's repo and worktree folder names. */
export interface WorktreeNames {
  /** The main checkout's folder name. */
  repo: string;
  /** The worktree's folder name. */
  worktree: string;
}

/**
 * The repo and worktree a working directory names by convention, `<repo>/.worktrees/<name>`
 * (either separator), or undefined. For a host that cannot read the checkout
 * (an agent that predates `SessionMeta.repo`).
 */
export function worktreeFromPath(cwd: string): WorktreeNames | undefined {
  const parts = cwd.split(/[\\/]+/);
  const at = parts.indexOf(".worktrees");
  if (at < 1) return undefined;
  const repo = parts[at - 1];
  const worktree = parts[at + 1];
  if (!repo || !worktree) return undefined;
  return { repo, worktree };
}
