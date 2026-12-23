import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { TerminalCommand } from "./spawn";

/**
 * Phone spawns into VS Code: the requester half of omp-manager's launch
 * requests. Every local VS Code window running the omp-manager extension
 * writes `<agentDir>/vscode-launch-handler.json` and watches
 * `<agentDir>/vscode-launch/`; the window whose workspace folder is the
 * request's `cwd` claims a request (an exclusive create of `<id>.claim`) and
 * opens omp in a terminal. Nothing here starts omp: the handler runs its own.
 */

/** How long an open window has to claim a request before a new window opens. */
export const EXISTING_WINDOW_MS = 1500;
/** How long a new window has to start and claim its request before the
 *  terminal takes the launch. The phone gives up on a spawn after 60 s. */
export const NEW_WINDOW_MS = 40_000;
/** How often the requester looks for a claim. */
const POLL_MS = 100;
/** Tries at a rename or delete Windows refuses while a reader has the file
 *  open, and the pause between them. */
const BUSY_TRIES = 5;
const BUSY_RETRY_MS = 20;

const HANDLER_FILE = "vscode-launch-handler.json";
const REQUEST_DIR = "vscode-launch";
const REQUESTER = "omp-remote";

/** `<agentDir>/vscode-launch-handler.json`, which omp-manager writes in every
 *  local window when it activates. */
export const LaunchHandler = z.object({
  v: z.literal(1),
  extension: z.string(),
  version: z.string(),
  /** Run directly, with no shell, as `<launcher> --new-window <cwd>`. */
  launcher: z.string(),
  updatedAt: z.number(),
});
export type LaunchHandler = z.infer<typeof LaunchHandler>;

/** `<agentDir>/vscode-launch/<id>.json`: one launch request. */
export interface LaunchRequest {
  v: 1;
  /** A fresh UUID, also the file name; never a phone-supplied value. */
  id: string;
  requester: string;
  cwd: string;
  /** omp's arguments, without the executable: the handler runs its own omp. */
  args: string[];
  /** Added to the terminal's environment. */
  env: Record<string, string>;
  /** True only for the request made after opening a new window for it. */
  newWindow: boolean;
  createdAt: number;
  expiresAt: number;
}

/** Why there is no launch handler to ask: no file, or one that does not
 *  parse, is another version, or names no existing absolute launcher. */
export type HandlerProblem = "handler-missing" | "handler-invalid";

export function launchHandlerPath(agentDir: string): string {
  return join(agentDir, HANDLER_FILE);
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

/** The launch handler omp-manager registered in `agentDir`, or why there is
 *  none. Synchronous: the file is under 1 KB, and every replay reads it. */
export function readLaunchHandler(
  agentDir: string,
): { handler: LaunchHandler } | { problem: HandlerProblem } {
  let text: string;
  try {
    text = readFileSync(launchHandlerPath(agentDir), "utf8");
  } catch (err) {
    return {
      problem:
        errorCode(err) === "ENOENT" ? "handler-missing" : "handler-invalid",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: "handler-invalid" };
  }
  const handler = LaunchHandler.safeParse(parsed);
  if (!handler.success || !isAbsolute(handler.data.launcher))
    return { problem: "handler-invalid" };
  try {
    if (!statSync(handler.data.launcher).isFile())
      return { problem: "handler-invalid" };
  } catch {
    return { problem: "handler-invalid" };
  }
  return { handler: handler.data };
}

/** What a requester run ended in. A window took the launch from the request
 *  an open window could claim (`existing-window`) or from the one made for a
 *  new window (`new-window`). Otherwise the terminal must take it: no handler
 *  (no request was written), nobody claimed the new window's request, or the
 *  launcher did not start. */
export type VsCodeLaunchOutcome =
  | "existing-window"
  | "new-window"
  | HandlerProblem
  | "unclaimed"
  | "launcher-failed";

export interface VsCodeLaunchOptions {
  /** omp's agent directory: the handler file and the request directory. */
  agentDir: string;
  /** The project: the request's `cwd`, the new window's folder and the
   *  launcher's working directory. */
  cwd: string;
  /** omp's arguments, as the terminal launch would pass them. */
  args: readonly string[];
  /** The host-agent's environment. Its `OMP_REMOTE_*` variables go into the
   *  request; the launcher runs in it without `ELECTRON_RUN_AS_NODE`. */
  env: NodeJS.ProcessEnv;
  /** The phone's nonce, the request's `OMP_REMOTE_SPAWN_ID`. */
  spawnId?: string;
  /** Starts the launcher detached (`launchDetached`); rejects when it cannot. */
  launch: (
    command: TerminalCommand,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<unknown>;
  /** Clock and wait; tests pass a fake pair. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Set, cmd.exe does not look for a program in the working directory. */
export const NO_CWD_LOOKUP = "NoDefaultCurrentDirectoryInExePath";

/** The request's environment: every `OMP_REMOTE_*` variable of the
 *  host-agent's, {@link NO_CWD_LOOKUP} when it is set, and the spawn's nonce.
 *  VS Code's own environment lacks the supervisor's `OMP_REMOTE_MODE`, without
 *  which the session runs outside Collab and nothing reports it. */
function requestEnv(
  env: NodeJS.ProcessEnv,
  spawnId: string | undefined,
): Record<string, string> {
  const own = Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        (entry[0].startsWith("OMP_REMOTE_") || entry[0] === NO_CWD_LOOKUP) &&
        entry[1] !== undefined,
    ),
  );
  return spawnId ? { ...own, OMP_REMOTE_SPAWN_ID: spawnId } : own;
}

/** The launcher's environment: the host-agent's, without
 *  `ELECTRON_RUN_AS_NODE` (which would start Code.exe as plain Node). Never
 *  the spawn's nonce: a VS Code this starts hands its environment to every
 *  terminal it opens. */
function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => key.toUpperCase() !== "ELECTRON_RUN_AS_NODE",
    ),
  );
}

/** `op`, tried again while Windows reports the file busy (a reader has it
 *  open); any other failure, or the last try's, rejects. */
async function retryBusy(
  op: () => Promise<void>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await op();
      return;
    } catch (err) {
      const code = errorCode(err);
      const busy = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (process.platform !== "win32" || attempt >= BUSY_TRIES || !busy)
        throw err;
      await sleep(BUSY_RETRY_MS);
    }
  }
}

/**
 * Ask a VS Code window to open omp in `cwd`, following the launch request
 * contract step by step:
 *
 * 1. Read the handler file. No valid handler: stop, writing nothing.
 * 2. Write request A (`newWindow: false`), expiring after
 *    {@link EXISTING_WINDOW_MS}.
 * 3. Wait for A's claim until A expires. Claimed: an open window took it.
 * 4. Claim A yourself (exclusive). EEXIST: a window won the race and took it.
 *    Otherwise delete A, write request B (`newWindow: true`, expiring after
 *    {@link NEW_WINDOW_MS}) and run `<launcher> --new-window <cwd>`.
 * 5. Wait for B's claim until B expires. Claimed: the new window took it.
 *    Otherwise claim B yourself: EEXIST means a window won; created means
 *    nobody took the launch (`unclaimed`). A launcher that does not start
 *    skips the wait.
 *
 * Every request and claim file of the run is deleted before it returns or
 * rejects. It rejects when the request directory or a request file cannot be
 * written, or a claim fails other than EEXIST.
 */
export async function requestVsCodeLaunch(
  opts: VsCodeLaunchOptions,
): Promise<VsCodeLaunchOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? Bun.sleep;
  const read = readLaunchHandler(opts.agentDir);
  if ("problem" in read) return read.problem;
  const dir = join(opts.agentDir, REQUEST_DIR);
  const env = requestEnv(opts.env, opts.spawnId);
  const requestPath = (id: string) => join(dir, `${id}.json`);
  const claimPath = (id: string) => join(dir, `${id}.claim`);
  // The requests of this run whose files are still to delete.
  const pending = new Set<string>();

  const remove = (path: string) =>
    retryBusy(() => rm(path, { force: true }), sleep).catch(() => {});
  const cleanUp = async (id: string) => {
    await remove(requestPath(id));
    await remove(claimPath(id));
    pending.delete(id);
  };
  const write = async (newWindow: boolean, ttlMs: number) => {
    const id = randomUUID();
    pending.add(id);
    const createdAt = now();
    const request: LaunchRequest = {
      v: 1,
      id,
      requester: REQUESTER,
      cwd: opts.cwd,
      args: [...opts.args],
      env,
      newWindow,
      createdAt,
      expiresAt: createdAt + ttlMs,
    };
    // Atomic: a window never reads half a request. The temp name ends in
    // neither `.json` nor `.claim`, so readers ignore it.
    const target = requestPath(id);
    const temp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(request));
      await retryBusy(() => rename(temp, target), sleep);
    } catch (err) {
      await remove(temp);
      throw err;
    }
    return request;
  };
  /** Whether a claim on `request` appears before it expires. At expiry the
   *  self-claim decides: its exclusive create sees a claim made since. */
  const claimedBefore = async (request: LaunchRequest) => {
    const claim = claimPath(request.id);
    while (now() < request.expiresAt) {
      const claimed = await access(claim).then(
        () => true,
        () => false,
      );
      if (claimed) return true;
      await sleep(Math.min(POLL_MS, request.expiresAt - now()));
    }
    return false;
  };
  /** Exclusive-create the request's claim: true when this run got it, false
   *  when a window holds it. */
  const claimSelf = async (request: LaunchRequest) => {
    try {
      await writeFile(
        claimPath(request.id),
        JSON.stringify({ by: REQUESTER, pid: process.pid, at: now() }),
        { flag: "wx" },
      );
      return true;
    } catch (err) {
      if (errorCode(err) === "EEXIST") return false;
      throw err;
    }
  };

  try {
    await mkdir(dir, { recursive: true });
    const existing = await write(false, EXISTING_WINDOW_MS);
    if (await claimedBefore(existing)) return "existing-window";
    if (!(await claimSelf(existing))) return "existing-window";
    await cleanUp(existing.id);
    const fresh = await write(true, NEW_WINDOW_MS);
    let launched = true;
    try {
      await opts.launch(
        { command: read.handler.launcher, args: ["--new-window", opts.cwd] },
        opts.cwd,
        launcherEnv(opts.env),
      );
    } catch {
      // No window is coming: B is settled at once below.
      launched = false;
    }
    if (launched && (await claimedBefore(fresh))) return "new-window";
    if (!(await claimSelf(fresh))) return "new-window";
    return launched ? "unclaimed" : "launcher-failed";
  } finally {
    for (const id of pending) await cleanUp(id);
  }
}
