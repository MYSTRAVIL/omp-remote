import { createReadStream } from "node:fs";
import { type FileHandle, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type HistoryEntry, StoredSessionId } from "@omp-remote/protocol";
import { z } from "zod";

/** omp's agent directory: `PI_CODING_AGENT_DIR` when set, else `~/.omp/agent`
 *  (as omp itself and omp-manager resolve it). Holds the session store and
 *  omp-manager's VS Code launch handler and requests. */
export function ompAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

/** Where omp keeps its session store, and how cwds compare on this host. */
export interface SessionStoreOptions {
  /** omp's agent directory; defaults to {@link ompAgentDir}. */
  agentDir?: string;
  /** Override platform detection (tests only): win32 compares cwds loosely. */
  platform?: NodeJS.Platform;
}

export interface ListStoredSessionsOptions extends SessionStoreOptions {
  /** Session ids to leave out: the sessions running on the machine now. */
  exclude: ReadonlySet<string>;
  /** Most entries returned, newest activity first. */
  limit?: number;
}

/** Most entries a history answer holds by default: one project, or all. */
const PROJECT_LIMIT = 50;
const ALL_PROJECTS_LIMIT = 200;

/** Bytes read from the start of each session file. The title record and the
 *  session header open the file; the transcript after them is never read. */
const HEAD_BYTES = 8 * 1024;

/** omp's live title record: line 1 when present, rewritten in place. */
const TitleRecord = z.object({ type: z.literal("title"), title: z.string() });
/** omp's session header: line 1, or line 2 after a title record. `origin`
 *  names the client that started it when that is not the terminal (`chrome`
 *  for the Chrome side panel, omp 19.1+). */
const SessionHeader = z.object({
  type: z.literal("session"),
  id: z.string(),
  timestamp: z.string(),
  cwd: z.string(),
  title: z.string().optional(),
  origin: z.unknown().optional(),
});
/** Any persisted transcript entry that is a message (user/assistant/toolResult).
 *  Its presence in the head means the session is not a header-only stub. */
const MessageEntry = z.object({ type: z.literal("message") });

/** The comparable form of a cwd. omp's store-directory encoding is lossy, so
 *  the header `cwd` is matched instead: exactly on POSIX; on win32 without case,
 *  with `/` read as `\` and trailing separators dropped (a drive root keeps its). */
function cwdKey(platform: NodeJS.Platform, cwd: string): string {
  if (platform !== "win32") return cwd;
  const unified = cwd.replace(/\//g, "\\").toLowerCase();
  const trimmed = unified.replace(/\\+$/, "");
  return /^[a-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

function parseLine<T>(schema: z.ZodType<T>, line: string): T | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** Whether any line of `file` after its first `skip` lines is a message
 *  record, read line by line and stopping at the first hit. The fallback for
 *  an untitled session whose head holds none: a leading entry longer than the
 *  head (a memory recall, an image-only message) pushes the first prompt past
 *  it. Mirrors omp's `scanSessionFile` fallback in its resume picker. */
async function hasMessageBeyondHead(
  file: string,
  skip: number,
): Promise<boolean> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    let index = 0;
    for await (const line of lines) {
      if (index++ < skip) continue;
      if (parseLine(MessageEntry, line) !== undefined) return true;
    }
    return false;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** One session file's entry, when its head names a session of `key`'s cwd (of
 *  any cwd when `key` is undefined, which also names the folder on the entry).
 *  With `foreign` false, a session another client started is left out, as
 *  omp's own resume picker does (`isForeignSession`). An unreadable or
 *  malformed file yields nothing. */
async function readEntry(
  file: string,
  key: string | undefined,
  platform: NodeJS.Platform,
  foreign: boolean,
): Promise<HistoryEntry | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, "r");
    const { mtimeMs } = await handle.stat();
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    // A full head may end mid-line; that last piece is not a record.
    if (bytesRead === HEAD_BYTES) lines.pop();
    const first = lines[0] ?? "";
    const title = parseLine(TitleRecord, first);
    const header = parseLine(SessionHeader, title ? (lines[1] ?? "") : first);
    if (!header || (key !== undefined && cwdKey(platform, header.cwd) !== key))
      return undefined;
    if (!StoredSessionId.safeParse(header.id).success) return undefined;
    if (!foreign && header.origin === "chrome") return undefined;
    const startedAt = Date.parse(header.timestamp);
    if (Number.isNaN(startedAt)) return undefined;
    const name = title ? title.title : header.title;
    // Match omp's resume picker (`isEmptySession`): an untitled, header-only
    // session with no persisted message is a `newSession()`/`ensureOnDisk()`
    // stub — drop it. A title, or any message (a first prompt worth resuming or
    // an assistant turn), keeps it. The first message normally follows the
    // header inside the head. When a full head shows none, a longer leading
    // entry may hide it: one streamed pass decides before the session is dropped.
    if (!name) {
      const skip = title ? 2 : 1;
      const hasMessage =
        lines
          .slice(skip)
          .some((line) => parseLine(MessageEntry, line) !== undefined) ||
        (bytesRead === HEAD_BYTES && (await hasMessageBeyondHead(file, skip)));
      if (!hasMessage) return undefined;
    }
    return {
      sessionId: header.id,
      ...(name ? { title: name } : {}),
      ...(key === undefined ? { cwd: header.cwd } : {}),
      startedAt,
      lastActiveAt: Math.floor(mtimeMs),
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Every stored session of `cwd` (of every project when undefined), in no
 *  particular order, those another client started only with `foreign`. Scans
 *  every project directory of the store: the directory names cannot be
 *  decoded reliably. A missing store is empty; any other failure to list it
 *  rejects. */
async function scan(
  cwd: string | undefined,
  opts: SessionStoreOptions,
  foreign: boolean,
): Promise<HistoryEntry[]> {
  const platform = opts.platform ?? process.platform;
  const root = join(opts.agentDir ?? ompAgentDir(), "sessions");
  const projects = await readdir(root, { withFileTypes: true }).catch(
    (err: unknown) => {
      if (err instanceof Error && "code" in err && err.code === "ENOENT")
        return [];
      throw err;
    },
  );
  const key = cwd === undefined ? undefined : cwdKey(platform, cwd);
  const perProject = await Promise.all(
    projects
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const dir = join(root, d.name);
        const files = await readdir(dir, { withFileTypes: true }).catch(
          () => [],
        );
        return Promise.all(
          files
            .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
            .map((f) => readEntry(join(dir, f.name), key, platform, foreign)),
        );
      }),
  );
  const entries: HistoryEntry[] = [];
  for (const project of perProject)
    for (const entry of project) if (entry) entries.push(entry);
  return entries;
}

/**
 * The stored omp sessions of `cwd` for a phone's history request: newest
 * `lastActiveAt` first, at most `limit` (50 for one project, 200 across all),
 * without the `exclude`d (running) ids or a session another client (the
 * Chrome side panel) started, as omp's resume picker. `cwd` undefined lists
 * every project, each entry naming its folder. Only the head of each session
 * file is read.
 */
export async function listStoredSessions(
  cwd: string | undefined,
  {
    exclude,
    limit = cwd === undefined ? ALL_PROJECTS_LIMIT : PROJECT_LIMIT,
    ...opts
  }: ListStoredSessionsOptions,
): Promise<HistoryEntry[]> {
  const entries = (await scan(cwd, opts, false)).filter(
    (e) => !exclude.has(e.sessionId),
  );
  entries.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  return entries.slice(0, limit);
}

/** The stored session `id` of `cwd`, or undefined when that project has none
 *  by that id: a resume spawn is refused unless the store holds it. A session
 *  another client started counts: omp resumes one by its id. */
export async function findStoredSession(
  cwd: string,
  id: string,
  opts: SessionStoreOptions = {},
): Promise<HistoryEntry | undefined> {
  return (await scan(cwd, opts, true)).find((e) => e.sessionId === id);
}
