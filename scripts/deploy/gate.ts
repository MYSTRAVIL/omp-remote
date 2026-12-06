/**
 * Pre-deploy gate shared by `deploy:web` and `deploy:aggregator`. The decisions
 * are pure so they are testable; the drivers gather the inputs and print.
 */
export interface GateInput {
  /** Output of `git status --porcelain`. */
  porcelain: string;
  /** Output of `git rev-parse --abbrev-ref HEAD` (`HEAD` when detached). */
  branch: string;
  /** `--force` was passed: report problems but allow the deploy. */
  force: boolean;
  /** A phone-review build: it may ship from any branch. */
  preview?: boolean;
  /** Body of the live `sw.js`, when the driver checks it (live web deploys). */
  liveSw?: string;
  /** The build id (git short sha) this deploy would ship. */
  sha?: string;
}

export interface GateResult {
  /** False when the deploy must stop. */
  allowed: boolean;
  /** Why the gate objected, one line each. Non-empty with `force` too. */
  problems: string[];
}

export const RELEASE_BRANCH = "master";

export function evaluateGate(input: GateInput): GateResult {
  const problems: string[] = [];
  if (input.porcelain.trim().length > 0)
    problems.push(
      "the working tree is dirty; commit first, or the build id names a different commit than the code shipped",
    );
  if (!input.preview && input.branch.trim() !== RELEASE_BRANCH)
    problems.push(
      `HEAD is on '${input.branch.trim()}', not '${RELEASE_BRANCH}'; deploy from ${RELEASE_BRANCH}`,
    );
  if (
    input.liveSw !== undefined &&
    input.sha !== undefined &&
    input.sha.length > 0 &&
    input.liveSw.includes(input.sha)
  )
    problems.push(
      `this build is already live (sw.js contains ${input.sha}); commit first`,
    );
  return { allowed: input.force || problems.length === 0, problems };
}
