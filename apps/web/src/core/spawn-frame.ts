import type {
  ApprovalMode,
  SpawnFrame,
  SpawnTarget,
  SpawnThinkingLevel,
} from "@omp-remote/protocol";

/** What New session starts: a fresh session, or with `resume` a stored one of `cwd`. */
export interface SpawnOptions {
  cwd: string;
  model?: string;
  thinkingLevel?: SpawnThinkingLevel;
  approvalMode: ApprovalMode;
  /** A stored session of `cwd` to reopen (`omp --resume`); see `SpawnFrame`. */
  resume?: string;
  /** With `resume`: open it even though another omp on the host holds it,
   *  which forks it to a new id (Open a fork anyway); see `SpawnFrame`. */
  fork?: true;
  /** Where the host opens it. Set only for a machine whose agent listed
   *  `spawnTargets`; absent leaves it to the machine's default. */
  openIn?: SpawnTarget;
  /** Plan mode, or a goal, for a new session to start in. Set only for a
   *  machine whose agent lists the `spawnStart` feature; never with `resume`. */
  start?: SpawnStart;
}

/** How a new session starts (`SpawnFrame.start`). */
export type SpawnStart = NonNullable<SpawnFrame["start"]>;

/**
 * The `spawn` frame for New session. A resume sends no model: omp restores the
 * stored session's own, and the host ignores one anyway.
 */
export function spawnFrame(
  machineId: string,
  opts: SpawnOptions,
  spawnId: string,
): SpawnFrame {
  const { cwd, thinkingLevel, approvalMode, resume, fork, openIn } = opts;
  const frame: SpawnFrame = {
    t: "spawn",
    machineId,
    cwd,
    approvalMode,
    spawnId,
  };
  if (thinkingLevel !== undefined) frame.thinkingLevel = thinkingLevel;
  if (openIn !== undefined) frame.openIn = openIn;
  if (resume !== undefined) {
    frame.resume = resume;
    if (fork) frame.fork = fork;
  } else {
    if (opts.model !== undefined) frame.model = opts.model;
    if (opts.start !== undefined) frame.start = opts.start;
  }
  return frame;
}
