import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import pkg from "../package.json";
import { AGENT_BUILD_PATHS } from "./build-paths";

/** The checkout or release this file runs from (`packages/agent/src` → its root). */
const root = fileURLToPath(new URL("../../../", import.meta.url));

/** How long `git` may take before the build is reported without a commit: on a
 *  fully loaded PC one start takes seconds. */
const GIT_TIMEOUT_MS = 15_000;

/** The file `omp-remote install` writes at the root of a release it built. */
export const RELEASE_RECORD = "release.json";

/**
 * What `omp-remote install` records about a release
 * (`<stateDir>/releases/<short commit>`): the commit it was checked out at, and
 * the agent build of that commit, computed when the release was built.
 */
export const ReleaseRecord = z.object({
  /** The full commit the release holds. */
  commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** {@link checkoutAgentBuild} of that commit. */
  build: z.string().regex(/^[0-9a-f]{4,64}$/),
  createdAt: z.iso.datetime(),
});
export type ReleaseRecord = z.infer<typeof ReleaseRecord>;

/** What the host-agent tells the phone about the code it runs. */
export interface AgentBuild {
  /** The last commit that touched the agent's code ({@link AGENT_BUILD_PATHS}); absent outside git. */
  build?: string;
  /** The agent package's version. */
  version: string;
}

/** The release record at `dir`, or undefined when there is none to trust. */
export async function readReleaseRecord(
  dir: string,
): Promise<ReleaseRecord | undefined> {
  try {
    const parsed = ReleaseRecord.safeParse(
      JSON.parse(await readFile(join(dir, RELEASE_RECORD), "utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The agent build of `rev` in the git checkout at `dir`: the short commit of
 * the last change to {@link AGENT_BUILD_PATHS}. Undefined when git has no
 * answer (no git, not a checkout, or it took longer than {@link GIT_TIMEOUT_MS}).
 */
export async function checkoutAgentBuild(
  dir: string,
  rev = "HEAD",
): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(
      [
        "git",
        "-C",
        dir,
        "log",
        "-1",
        "--format=%h",
        rev,
        "--",
        ...AGENT_BUILD_PATHS,
      ],
      { stdout: "pipe", stderr: "ignore", timeout: GIT_TIMEOUT_MS },
    );
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return code === 0 && out.trim() !== "" ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The running agent's build. A release `omp-remote install` built carries it
 * in its {@link RELEASE_RECORD}; a checkout (`omp-remote run` from source)
 * asks git. The package version always stands in when neither has an answer.
 * Never throws and ends within {@link GIT_TIMEOUT_MS}, so startup can wait on it.
 */
export async function resolveAgentBuild(dir = root): Promise<AgentBuild> {
  const build =
    (await readReleaseRecord(dir))?.build ?? (await checkoutAgentBuild(dir));
  return build === undefined
    ? { version: pkg.version }
    : { build, version: pkg.version };
}
