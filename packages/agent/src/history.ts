import { createReadStream } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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
  /** Leave out a session whose first prompt one of these matches
   *  (`agent.hidePrompts`, compiled by {@link hidePromptPatterns}); none by
   *  default. */
  hidePrompts?: readonly RegExp[];
}

/** What a scan leaves out besides other projects' sessions. */
interface ScanFilter {
  /** Keep a session another client started (resume by id does). */
  foreign: boolean;
  /** Leave out a session whose first prompt one of these matches. */
  hide: readonly RegExp[];
}

/** Most entries a history answer holds by default: one project, or all. */
const PROJECT_LIMIT = 50;
const ALL_PROJECTS_LIMIT = 200;

/** Bytes read from the start of each session file. The title record and the
 *  session header open the file; the transcript after them is never read. */
const HEAD_BYTES = 8 * 1024;

/** Characters of a first prompt the hide patterns see, as omp-manager
 *  (VS Code) shows a prompt in its session list. */
const PROMPT_CHARS = 120;

/** The first user message in session JSONL as omp writes it. Group 1 is the
 *  raw JSON string body of its opening text part, up to the closing quote, the
 *  end of the text read or 4096 characters or escapes (an unbounded group
 *  gives up on a long prompt and matches without it). It is absent when the
 *  message opens with another part, such as an image. Quotes inside a JSON
 *  string are escaped, so only a record's own keys match. */
const FIRST_PROMPT =
  /"role":"user","content":(?:\[\{"type":"text","text":"((?:[^"\\]|\\.){0,4096}))?/;

/** `patterns` as regular expressions, leaving out each that is not one: a
 *  typo in `agent.hidePrompts` hides nothing and never stops the agent. */
export function hidePromptPatterns(patterns: readonly string[]): RegExp[] {
  return patterns.flatMap((pattern) => {
    try {
      return [new RegExp(pattern)];
    } catch {
      return [];
    }
  });
}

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
  // A session made from another (omp 19.4.5+ records how): `parentSession`
  // the other's file path (or id), `forkTrigger` what made it, `branchOf` the
  // id of the session a rewind, edit or retry branches off.
  parentSession: z.string().optional(),
  forkTrigger: z.unknown().optional(),
  branchOf: z.string().optional(),
});
/** omp's `isAutomaticForkTrigger`: a session made by going back in a
 *  conversation (omp 19.4.5 to 19.4.8 moved a desk rewind to a new session). */
const AUTOMATIC_FORK_TRIGGERS: ReadonlySet<unknown> = new Set([
  "rewind",
  "edit",
  "retry",
]);

/** A listed session, with what tells which conversation it belongs to. */
interface StoredEntry {
  entry: HistoryEntry;
  /** Its file, as a parent link names it (compared as {@link cwdKey}). */
  path: string;
  parentSession?: string;
  forkTrigger?: unknown;
  branchOf?: string;
  /** Its name in omp's picker: its title, else its first prompt. */
  name?: string;
}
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

/** A raw JSON string body as text on one line, whitespace runs collapsed. */
function oneLine(raw: string): string {
  // A head can end inside a `\uXXXX` escape; a body JSON cannot read stays raw.
  const json = `"${raw.replace(/\\u[0-9a-fA-F]{0,3}$/, "")}"`;
  const text = parseLine(z.string(), json) ?? raw;
  return text.replace(/\s+/g, " ").trim();
}

/** A one-line prompt as the hide patterns see it: at most 120 characters,
 *  the last an ellipsis when it is cut. */
function clip(prompt: string): string {
  return prompt.length > PROMPT_CHARS
    ? `${prompt.slice(0, PROMPT_CHARS - 1)}…`
    : prompt;
}

/** The first value `pick` takes from a line of `file` after its first `skip`
 *  lines, read line by line and stopping there. The fallback when a full head
 *  does not tell: a leading entry longer than the head (a memory recall, an
 *  image-only message, an older omp's system prompt record) pushes the first
 *  prompt past it. Mirrors omp's `scanSessionFile` fallback in its resume
 *  picker. */
async function pickBeyondHead<T>(
  file: string,
  skip: number,
  pick: (line: string) => T | undefined,
): Promise<T | undefined> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    let index = 0;
    for await (const line of lines) {
      if (index++ < skip) continue;
      const picked = pick(line);
      if (picked !== undefined) return picked;
    }
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** The first prompt of a session file as the hide patterns see it, or
 *  undefined when it has no user message or that opens with no text. The head
 *  tells it unless the head is full and ends before or inside that message
 *  with too little of the prompt read; one streamed pass then decides. */
async function firstPrompt(
  file: string,
  head: string,
  full: boolean,
  skip: number,
): Promise<string | undefined> {
  const inHead = FIRST_PROMPT.exec(head);
  const raw = inHead?.[1];
  const prompt = raw === undefined ? undefined : oneLine(raw);
  // A full head's last line is cut: a message there may go on past the head.
  const whole = !full || (inHead !== null && head.includes("\n", inHead.index));
  if (whole || (prompt !== undefined && prompt.length > PROMPT_CHARS))
    return prompt === undefined ? undefined : clip(prompt);
  const found = await pickBeyondHead(
    file,
    skip,
    (line) => FIRST_PROMPT.exec(line) ?? undefined,
  );
  return found?.[1] === undefined ? undefined : clip(oneLine(found[1]));
}

/** What the store tells of one session file, kept instead of its content. */
interface Summary {
  id: string;
  cwd: string;
  startedAt: number;
  /** Its title, empty or absent when it has none. */
  title?: string;
  /** Started by another client, the Chrome side panel. */
  foreign: boolean;
  parentSession?: string;
  forkTrigger?: unknown;
  branchOf?: string;
  /** Its name in omp's picker: its title, else its first prompt. */
  name?: string;
  /** Its first prompt as the hide patterns see it, when `Parsed.prompted`. */
  prompt?: string;
}

/** The last read of a session file, good while its size and mtime stay. */
interface Parsed {
  size: number;
  mtimeMs: number;
  /** The read looked for the first prompt, which only hide patterns need. */
  prompted: boolean;
  /** Undefined for a file that is no session worth listing. */
  summary: Summary | undefined;
}

/** By store directory, then by file: what each session file told when last
 *  read. A scan of the whole store drops the files that are gone. */
const parsedFiles = new Map<string, Map<string, Parsed>>();

/** Session files read at the same time. */
const READERS = 16;

/** Read the session file open as `handle`: its {@link Summary}, or undefined
 *  for a malformed one or an empty stub. `buf` holds the head meanwhile. */
async function summarize(
  file: string,
  handle: FileHandle,
  buf: Buffer,
  prompted: boolean,
): Promise<Summary | undefined> {
  const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
  const head = buf.toString("utf8", 0, bytesRead);
  const full = bytesRead === HEAD_BYTES;
  const lines = head.split("\n");
  // A full head may end mid-line; that last piece is not a record.
  if (full) lines.pop();
  const first = lines[0] ?? "";
  const title = parseLine(TitleRecord, first);
  const header = parseLine(SessionHeader, title ? (lines[1] ?? "") : first);
  if (!header || !StoredSessionId.safeParse(header.id).success)
    return undefined;
  const startedAt = Date.parse(header.timestamp);
  if (Number.isNaN(startedAt)) return undefined;
  const name = title ? title.title : header.title;
  const skip = title ? 2 : 1;
  // Match omp's resume picker (`isEmptySession`): an untitled, header-only
  // session with no persisted message is a `newSession()`/`ensureOnDisk()`
  // stub — drop it. A title, or any message (a first prompt worth resuming or
  // an assistant turn), keeps it. The first message normally follows the
  // header inside the head. When a full head shows none, a longer leading
  // entry may hide it: one streamed pass decides before the session is dropped.
  if (!name) {
    const hasMessage =
      lines
        .slice(skip)
        .some((line) => parseLine(MessageEntry, line) !== undefined) ||
      (full &&
        (await pickBeyondHead(file, skip, (line) =>
          parseLine(MessageEntry, line),
        )) !== undefined);
    if (!hasMessage) return undefined;
  }
  // The first prompt in the head names an untitled session in omp's
  // picker, which folds a fork that kept its parent's name.
  const opening = name ? undefined : FIRST_PROMPT.exec(head)?.[1];
  return {
    id: header.id,
    cwd: header.cwd,
    startedAt,
    title: name,
    foreign: header.origin === "chrome",
    parentSession: header.parentSession,
    forkTrigger: header.forkTrigger,
    branchOf: header.branchOf,
    name: name || (opening === undefined ? undefined : oneLine(opening)),
    prompt: prompted ? await firstPrompt(file, head, full, skip) : undefined,
  };
}

/** `file` as last read, from `known` unless its size or mtime changed since
 *  or `prompted` asks for more than that read looked for. An unreadable file
 *  yields nothing. */
async function parsed(
  file: string,
  known: Map<string, Parsed>,
  prompted: boolean,
  buf: Buffer,
): Promise<Parsed | undefined> {
  let handle: FileHandle | undefined;
  try {
    const now = await stat(file);
    const last = known.get(file);
    if (
      last !== undefined &&
      last.size === now.size &&
      last.mtimeMs === now.mtimeMs &&
      (last.prompted || !prompted)
    )
      return last;
    handle = await open(file, "r");
    // Taken before the read: a write during it shows in the next stat.
    const { size, mtimeMs } = await handle.stat();
    const summary = await summarize(file, handle, buf, prompted);
    const read: Parsed = { size, mtimeMs, prompted, summary };
    known.set(file, read);
    return read;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Every session file of the store at `root`. Lists every project directory:
 *  the directory names cannot be decoded reliably. A missing store is empty;
 *  any other failure to list it rejects. */
async function sessionFiles(root: string): Promise<string[]> {
  const projects = await readdir(root, { withFileTypes: true }).catch(
    (err: unknown) => {
      if (err instanceof Error && "code" in err && err.code === "ENOENT")
        return [];
      throw err;
    },
  );
  const perProject = await Promise.all(
    projects
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const dir = join(root, d.name);
        const files = await readdir(dir, { withFileTypes: true }).catch(
          () => [],
        );
        return files
          .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
          .map((f) => join(dir, f.name));
      }),
  );
  return perProject.flat();
}

/** The sessions in `files` of `cwd` (of every project when undefined, which
 *  also names the folder on each entry) that `filter` keeps, in no particular
 *  order. With `filter.foreign` false, a session another client started is
 *  left out, as omp's own resume picker does (`isForeignSession`). Only files
 *  that changed since they were last read are opened, a few at a time. */
async function scan(
  files: readonly string[],
  known: Map<string, Parsed>,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  { foreign, hide }: ScanFilter,
): Promise<StoredEntry[]> {
  const key = cwd === undefined ? undefined : cwdKey(platform, cwd);
  const entries: StoredEntry[] = [];
  // One iterator for all readers: each takes the next file.
  const queue = files.values();
  const reader = async (): Promise<void> => {
    const buf = Buffer.alloc(HEAD_BYTES);
    for (const file of queue) {
      const read = await parsed(file, known, hide.length > 0, buf);
      const summary = read?.summary;
      if (read === undefined || summary === undefined) continue;
      if (key !== undefined && cwdKey(platform, summary.cwd) !== key) continue;
      if (!foreign && summary.foreign) continue;
      // Matched even on a titled session: a generated title or a rename does
      // not bring a hidden one back.
      const { prompt } = summary;
      if (prompt !== undefined && hide.some((re) => re.test(prompt))) continue;
      entries.push({
        entry: {
          sessionId: summary.id,
          ...(summary.title ? { title: summary.title } : {}),
          ...(key === undefined ? { cwd: summary.cwd } : {}),
          startedAt: summary.startedAt,
          lastActiveAt: Math.floor(read.mtimeMs),
        },
        path: cwdKey(platform, file),
        parentSession: summary.parentSession,
        forkTrigger: summary.forkTrigger,
        branchOf: summary.branchOf,
        name: summary.name,
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READERS, files.length) }, reader),
  );
  return entries;
}

/** The store directory `opts` names, and what its files told so far. */
function storeOf(opts: SessionStoreOptions): {
  root: string;
  known: Map<string, Parsed>;
} {
  const root = join(opts.agentDir ?? ompAgentDir(), "sessions");
  let known = parsedFiles.get(root);
  if (known === undefined) {
    known = new Map();
    parsedFiles.set(root, known);
  }
  return { root, known };
}

/**
 * `sessions` (newest first) with each conversation's rewinds, edits and
 * retries folded into one row in its newest member's place, as omp's resume
 * picker folds them (`foldSessionFamilies`, omp 19.4.5+): a session joins the
 * one it branches off (`branchOf`, else its `parentSession` as a path or an
 * id) when an automatic trigger made it, or when it recorded none (made
 * before omp recorded them) and still goes by its parent's name. Since omp
 * 19.4.9 a rewind stays in its session, so only older rewinds make families.
 */
function foldFamilies(
  sessions: readonly StoredEntry[],
  platform: NodeJS.Platform,
): StoredEntry[] {
  const byPath = new Map<string, StoredEntry>();
  const byId = new Map<string, StoredEntry>();
  for (const session of sessions) {
    byPath.set(session.path, session);
    byId.set(session.entry.sessionId, session);
  }
  const parentOf = new Map<StoredEntry, StoredEntry>();
  const parents = new Set<StoredEntry>();
  for (const session of sessions) {
    const link = session.parentSession;
    if (!link) continue;
    const recorded = session.forkTrigger !== undefined;
    if (recorded && !AUTOMATIC_FORK_TRIGGERS.has(session.forkTrigger)) continue;
    const parent =
      (session.branchOf === undefined
        ? undefined
        : byId.get(session.branchOf)) ??
      byPath.get(cwdKey(platform, link)) ??
      byId.get(link);
    if (!parent || parent === session) continue;
    if (
      !recorded &&
      (session.name === undefined || session.name !== parent.name)
    )
      continue;
    parentOf.set(session, parent);
    parents.add(parent);
  }
  const shown = new Set<StoredEntry>();
  const rows: StoredEntry[] = [];
  for (const session of sessions) {
    if (!parentOf.has(session) && !parents.has(session)) {
      rows.push(session);
      continue;
    }
    let root = session;
    const seen = new Set<StoredEntry>([root]);
    for (
      let up = parentOf.get(root);
      up && !seen.has(up);
      up = parentOf.get(up)
    ) {
      root = up;
      seen.add(up);
    }
    // Newest first: the first member met stands for its family.
    if (shown.has(root)) continue;
    shown.add(root);
    rows.push(session);
  }
  return rows;
}

/**
 * The stored omp sessions of `cwd` for a phone's history request: newest
 * `lastActiveAt` first, at most `limit` (50 for one project, 200 across all),
 * without the `exclude`d (running) ids, a session another client (the Chrome
 * side panel) started, as omp's resume picker, or one whose first prompt a
 * `hidePrompts` pattern matches. A conversation split by rewinds, edits and
 * retries shows once, as its newest session ({@link foldFamilies}); when that
 * one runs, the conversation shows only in the running list. `cwd` undefined
 * lists every project, each entry naming its folder. Only the head of a
 * session file is read, unless it does not tell, and only when the file
 * changed since the last look.
 */
export async function listStoredSessions(
  cwd: string | undefined,
  {
    exclude,
    limit = cwd === undefined ? ALL_PROJECTS_LIMIT : PROJECT_LIMIT,
    hidePrompts = [],
    ...opts
  }: ListStoredSessionsOptions,
): Promise<HistoryEntry[]> {
  const platform = opts.platform ?? process.platform;
  const { root, known } = storeOf(opts);
  const files = await sessionFiles(root);
  const present = new Set(files);
  for (const file of known.keys()) if (!present.has(file)) known.delete(file);
  const entries = await scan(files, known, cwd, platform, {
    foreign: false,
    hide: hidePrompts,
  });
  entries.sort((a, b) => b.entry.lastActiveAt - a.entry.lastActiveAt);
  return foldFamilies(entries, platform)
    .map((stored) => stored.entry)
    .filter((e) => !exclude.has(e.sessionId))
    .slice(0, limit);
}

/** The stored session `id` of `cwd`, or undefined when that project has none
 *  by that id: a resume spawn is refused unless the store holds it. A session
 *  another client started or a hidden one counts: omp resumes one by its id.
 *  omp names a session's file after its id, so that one is read first, and the
 *  rest of the store only when it does not hold the session. */
export async function findStoredSession(
  cwd: string,
  id: string,
  opts: SessionStoreOptions = {},
): Promise<HistoryEntry | undefined> {
  const platform = opts.platform ?? process.platform;
  const { root, known } = storeOf(opts);
  const files = await sessionFiles(root);
  const named = files.filter((file) => basename(file).includes(id));
  for (const among of [named, files]) {
    const entries = await scan(among, known, cwd, platform, {
      foreign: true,
      hide: [],
    });
    const found = entries.find((e) => e.entry.sessionId === id);
    if (found !== undefined) return found.entry;
  }
  return undefined;
}
