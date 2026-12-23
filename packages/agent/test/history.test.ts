import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findStoredSession,
  hidePromptPatterns,
  listStoredSessions,
} from "../src/history";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function agentDir(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-history-"));
  roots.push(root);
  return root;
}

interface Stored {
  id: string;
  cwd: string;
  /** The live title record (line 1); omitted = no title record. */
  title?: string;
  /** The header's own title. */
  headerTitle?: string;
  startedAt?: number;
  /** File mtime, epoch ms. */
  lastActiveAt: number;
  /** Encoded project directory; omp's encoding is lossy, so any name works. */
  dir?: string;
  /** Header-only stub: skip the default message record (an empty session). */
  empty?: boolean;
  /** The header's `origin`: the client that started the session. */
  origin?: string;
  /** The first prompt's text; "hi" by default. */
  prompt?: string;
  /** What made it from another session (omp 19.4.5+ headers). */
  parentSession?: string;
  forkTrigger?: string;
  branchOf?: string;
}

/** Write one session file in omp's store layout. */
function store(root: string, s: Stored): string {
  const dir = join(root, "sessions", s.dir ?? "-proj");
  mkdirSync(dir, { recursive: true });
  const started = new Date(s.startedAt ?? 1_000);
  const lines: string[] = [];
  if (s.title !== undefined)
    lines.push(
      JSON.stringify({
        type: "title",
        v: 1,
        title: s.title,
        source: "auto",
        updatedAt: started.toISOString(),
        pad: " ".repeat(130),
      }),
    );
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: s.id,
      timestamp: started.toISOString(),
      cwd: s.cwd,
      ...(s.headerTitle === undefined ? {} : { title: s.headerTitle }),
      ...(s.origin === undefined ? {} : { origin: s.origin }),
      ...(s.parentSession === undefined
        ? {}
        : { parentSession: s.parentSession }),
      ...(s.forkTrigger === undefined ? {} : { forkTrigger: s.forkTrigger }),
      ...(s.branchOf === undefined ? {} : { branchOf: s.branchOf }),
    }),
  );
  lines.push(JSON.stringify({ type: "model_change", id: "m1", model: "x/y" }));
  if (!s.empty)
    lines.push(
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: s.prompt ?? "hi" }],
        },
      }),
    );
  const file = join(
    dir,
    `${started.toISOString().replace(/[:.]/g, "-")}_${s.id}.jsonl`,
  );
  writeFileSync(file, `${lines.join("\n")}\n`);
  const at = new Date(s.lastActiveAt);
  utimesSync(file, at, at);
  return file;
}

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";

test("lists only the sessions whose header cwd is the requested one, across store dirs", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/home/me/proj", title: "A", lastActiveAt: 5_000 });
  // Same project, a differently encoded directory: the header decides.
  store(root, {
    id: B,
    cwd: "/home/me/proj",
    title: "B",
    lastActiveAt: 6_000,
    dir: "-other",
  });
  // The lossy encoding collides for another project; it is filtered out.
  store(root, { id: C, cwd: "/home/me-proj", title: "C", lastActiveAt: 7_000 });

  const entries = await listStoredSessions("/home/me/proj", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries).toEqual([
    { sessionId: B, title: "B", startedAt: 1_000, lastActiveAt: 6_000 },
    { sessionId: A, title: "A", startedAt: 1_000, lastActiveAt: 5_000 },
  ]);
});

test("a conversation split by rewinds lists once, as its newest session, as omp's picker folds it", async () => {
  const root = agentDir();
  const D = "dddddddd-0000-4000-8000-000000000004";
  const E = "eeeeeeee-0000-4000-8000-000000000005";
  const F = "ffffffff-0000-4000-8000-000000000006";
  const first = store(root, {
    id: A,
    cwd: "/p",
    prompt: "fix the flaky test",
    lastActiveAt: 1_000,
  });
  // A rewind of it (omp 19.4.5+ records the trigger), then an edit of that.
  store(root, {
    id: B,
    cwd: "/p",
    prompt: "fix the flaky test",
    parentSession: first,
    forkTrigger: "rewind",
    branchOf: A,
    lastActiveAt: 2_000,
  });
  store(root, {
    id: C,
    cwd: "/p",
    prompt: "fix the flaky test",
    parentSession: B,
    forkTrigger: "edit",
    lastActiveAt: 3_000,
  });
  // A deliberate fork stands on its own.
  store(root, {
    id: D,
    cwd: "/p",
    prompt: "fix the flaky test",
    parentSession: first,
    forkTrigger: "fork",
    lastActiveAt: 4_000,
  });
  // Before triggers were recorded: folds while it keeps its parent's name.
  const other = store(root, {
    id: E,
    cwd: "/p",
    prompt: "write the docs",
    lastActiveAt: 5_000,
  });
  store(root, {
    id: F,
    cwd: "/p",
    prompt: "write the docs",
    parentSession: other,
    lastActiveAt: 6_000,
  });
  const list = (exclude: string[]) =>
    listStoredSessions("/p", {
      agentDir: root,
      exclude: new Set(exclude),
      platform: "linux",
    }).then((entries) => entries.map((e) => e.sessionId));
  expect(await list([])).toEqual([F, D, C]);
  // Its newest session runs: the conversation shows only as running.
  expect(await list([C])).toEqual([F, D]);
});

test("POSIX cwd matching is exact", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/home/me/Proj", lastActiveAt: 5_000 });
  const opts = {
    agentDir: root,
    exclude: new Set<string>(),
    platform: "linux",
  } as const;
  expect(await listStoredSessions("/home/me/proj", opts)).toEqual([]);
  expect(await listStoredSessions("/home/me/Proj/", opts)).toEqual([]);
  expect(await listStoredSessions("/home/me/Proj", opts)).toHaveLength(1);
});

test("win32 cwd matching ignores case, slash direction and trailing separators", async () => {
  const root = agentDir();
  store(root, {
    id: A,
    cwd: "C:\\Users\\Me\\Proj",
    lastActiveAt: 5_000,
  });
  for (const cwd of [
    "c:/users/me/proj",
    "C:\\USERS\\ME\\PROJ\\",
    "C:/Users/Me/Proj//",
  ])
    expect(
      await listStoredSessions(cwd, {
        agentDir: root,
        exclude: new Set(),
        platform: "win32",
      }),
    ).toHaveLength(1);
  expect(
    await listStoredSessions("C:\\Users\\Me\\Proj2", {
      agentDir: root,
      exclude: new Set(),
      platform: "win32",
    }),
  ).toEqual([]);
});

test("the title record wins, the header title is the fallback, and an empty title is omitted", async () => {
  const root = agentDir();
  store(root, {
    id: A,
    cwd: "/p",
    title: "Renamed",
    headerTitle: "First",
    lastActiveAt: 3_000,
  });
  store(root, {
    id: B,
    cwd: "/p",
    headerTitle: "Header only",
    lastActiveAt: 2_000,
  });
  store(root, {
    id: C,
    cwd: "/p",
    title: "",
    headerTitle: "",
    lastActiveAt: 1_000,
  });

  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries.map((e) => [e.sessionId, e.title])).toEqual([
    [A, "Renamed"],
    [B, "Header only"],
    [C, undefined],
  ]);
  expect("title" in (entries[2] ?? {})).toBe(false);
});

test("running sessions are excluded and ids outside StoredSessionId are dropped", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", lastActiveAt: 3_000 });
  store(root, { id: B, cwd: "/p", lastActiveAt: 2_000 });
  store(root, { id: "NOT-A-VALID-ID&calc", cwd: "/p", lastActiveAt: 1_000 });

  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set([A]),
    platform: "linux",
  });
  expect(entries.map((e) => e.sessionId)).toEqual([B]);
});

test("entries sort by last activity, newest first, capped at the limit", async () => {
  const root = agentDir();
  const ids = Array.from(
    { length: 6 },
    (_, i) => `${i}0000000-0000-4000-8000-00000000000${i}`,
  );
  ids.forEach((id, i) =>
    store(root, {
      id,
      cwd: "/p",
      lastActiveAt: ([4, 1, 6, 3, 5, 2][i] ?? 0) * 1_000,
    }),
  );
  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    limit: 3,
    platform: "linux",
  });
  expect(entries.map((e) => e.lastActiveAt)).toEqual([6_000, 5_000, 4_000]);
});

test("without a cwd every project's sessions list, each naming its folder, newest first", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/home/me/one", title: "A", lastActiveAt: 5_000 });
  store(root, {
    id: B,
    cwd: "/home/me/two",
    title: "B",
    lastActiveAt: 6_000,
    dir: "-two",
  });
  store(root, {
    id: C,
    cwd: "/home/me/one",
    lastActiveAt: 4_000,
    dir: "-three",
  });
  const entries = await listStoredSessions(undefined, {
    agentDir: root,
    exclude: new Set([C]),
    platform: "linux",
  });
  expect(entries).toEqual([
    {
      sessionId: B,
      title: "B",
      cwd: "/home/me/two",
      startedAt: 1_000,
      lastActiveAt: 6_000,
    },
    {
      sessionId: A,
      title: "A",
      cwd: "/home/me/one",
      startedAt: 1_000,
      lastActiveAt: 5_000,
    },
  ]);
});

test("the all-projects list is capped at 200 by default", async () => {
  const root = agentDir();
  for (let i = 0; i < 205; i++)
    store(root, {
      id: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
      cwd: `/p/${i}`,
      lastActiveAt: (i + 1) * 1_000,
    });
  const entries = await listStoredSessions(undefined, {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries).toHaveLength(200);
  expect(entries[0]?.lastActiveAt).toBe(205_000);
  expect(entries[199]?.lastActiveAt).toBe(6_000);
});

test("malformed, truncated and unrelated files are skipped without failing the list", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", title: "good", lastActiveAt: 3_000 });
  const dir = join(root, "sessions", "-proj");
  writeFileSync(join(dir, "garbage.jsonl"), "not json at all\n{");
  writeFileSync(join(dir, "empty.jsonl"), "");
  writeFileSync(
    join(dir, "no-header.jsonl"),
    `${JSON.stringify({ type: "title", v: 1, title: "orphan" })}\n`,
  );
  writeFileSync(
    join(dir, "bad-time.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: B, timestamp: "never", cwd: "/p" })}\n`,
  );
  writeFileSync(join(dir, "notes.txt"), "ignored");
  // A stray file where a project directory is expected.
  writeFileSync(join(root, "sessions", "stray.jsonl"), "x");

  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries.map((e) => e.sessionId)).toEqual([A]);
});

test("a header past the read head is not read, so a huge transcript costs only its head", async () => {
  const root = agentDir();
  const dir = join(root, "sessions", "-proj");
  mkdirSync(dir, { recursive: true });
  // A first line longer than the head: the header cannot be found in it.
  writeFileSync(
    join(dir, "huge.jsonl"),
    `${JSON.stringify({ type: "title", v: 1, title: "x", pad: " ".repeat(64 * 1024) })}\n${JSON.stringify({ type: "session", version: 3, id: A, timestamp: new Date(0).toISOString(), cwd: "/p" })}\n`,
  );
  expect(
    await listStoredSessions("/p", {
      agentDir: root,
      exclude: new Set(),
      platform: "linux",
    }),
  ).toEqual([]);
});

test("a missing session store lists nothing", async () => {
  expect(
    await listStoredSessions("/p", {
      agentDir: join(agentDir(), "absent"),
      exclude: new Set(),
    }),
  ).toEqual([]);
});

test("findStoredSession finds an id only under its own cwd", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", title: "A", lastActiveAt: 3_000 });
  store(root, { id: B, cwd: "/other", lastActiveAt: 2_000 });
  const opts = { agentDir: root, platform: "linux" } as const;
  expect(await findStoredSession("/p", A, opts)).toEqual({
    sessionId: A,
    title: "A",
    startedAt: 1_000,
    lastActiveAt: 3_000,
  });
  expect(await findStoredSession("/p", B, opts)).toBeUndefined();
  expect(await findStoredSession("/p", C, opts)).toBeUndefined();
});

/** Give `file` other content of the same length and its old mtime: only a
 *  reader that opens it can tell. */
function swapTitle(file: string, from: string, to: string): void {
  if (from.length !== to.length) throw new Error("titles must be as long");
  const { mtime } = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
  utimesSync(file, mtime, mtime);
}

test("a session file is read once until its size or mtime changes, and forgotten when it is gone", async () => {
  const root = agentDir();
  const at = 5_000;
  const file = store(root, {
    id: A,
    cwd: "/p",
    title: "one",
    lastActiveAt: at,
  });
  store(root, { id: B, cwd: "/p", title: "other", lastActiveAt: 1_000 });
  const titles = async (cwd?: string) =>
    (
      await listStoredSessions(cwd, {
        agentDir: root,
        exclude: new Set(),
        platform: "linux",
      })
    ).map((e) => e.title);
  expect(await titles("/p")).toEqual(["one", "other"]);
  swapTitle(file, "one", "two");
  // Unchanged as far as the store tells: not read again, whatever is asked.
  expect(await titles("/p")).toEqual(["one", "other"]);
  expect(await titles()).toEqual(["one", "other"]);
  expect(await titles("/elsewhere")).toEqual([]);
  utimesSync(file, new Date(6_000), new Date(6_000));
  expect(await titles("/p")).toEqual(["two", "other"]);
  // Grown with its old mtime.
  appendFileSync(file, "{}\n");
  swapTitle(file, "two", "six");
  utimesSync(file, new Date(6_000), new Date(6_000));
  expect(await titles("/p")).toEqual(["six", "other"]);

  const content = readFileSync(file, "utf8");
  rmSync(file);
  expect(await titles("/p")).toEqual(["other"]);
  // Back under its old name, size and mtime: nothing of the old one is left.
  writeFileSync(file, content.replace("six", "ten"));
  utimesSync(file, new Date(6_000), new Date(6_000));
  expect(await titles("/p")).toEqual(["ten", "other"]);
});

test("findStoredSession opens the file named after the id, and searches the rest only when none is", async () => {
  const root = agentDir();
  const opts = { agentDir: root, platform: "linux" } as const;
  store(root, { id: A, cwd: "/p", title: "A", lastActiveAt: 3_000 });
  const other = store(root, {
    id: B,
    cwd: "/p",
    title: "old",
    lastActiveAt: 2_000,
    dir: "-other",
  });
  expect(await findStoredSession("/p", A, opts)).toMatchObject({ title: "A" });
  // The other file was not opened, so its first read is the list's.
  swapTitle(other, "old", "new");
  expect(
    (
      await listStoredSessions("/p", { ...opts, exclude: new Set<string>() })
    ).map((e) => e.title),
  ).toEqual(["A", "new"]);
  // A file whose name lost the id, and one that names an id it does not hold.
  renameSync(other, join(root, "sessions", "-other", "renamed.jsonl"));
  writeFileSync(
    join(root, "sessions", "-proj", `copy_${B}.jsonl`),
    readFileSync(join(root, "sessions", "-other", "renamed.jsonl"), "utf8")
      .replace(B, C)
      .replace("new", "bad"),
  );
  expect(await findStoredSession("/p", B, opts)).toMatchObject({
    sessionId: B,
    title: "new",
  });
});

test("a session the Chrome side panel started is not listed, as in omp's picker, but still resumes by id", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", title: "A", lastActiveAt: 3_000 });
  store(root, {
    id: B,
    cwd: "/p",
    title: "B",
    lastActiveAt: 2_000,
    origin: "chrome",
  });
  // An origin omp does not know is the terminal's, as omp reads it.
  store(root, {
    id: C,
    cwd: "/p",
    title: "C",
    lastActiveAt: 1_000,
    origin: "vscode",
  });
  const opts = { agentDir: root, platform: "linux" } as const;
  const listed = await listStoredSessions("/p", {
    exclude: new Set(),
    ...opts,
  });
  expect(listed.map((e) => e.sessionId)).toEqual([A, C]);
  const all = await listStoredSessions(undefined, {
    exclude: new Set(),
    ...opts,
  });
  expect(all.map((e) => e.sessionId)).toEqual([A, C]);
  expect(await findStoredSession("/p", B, opts)).toMatchObject({
    sessionId: B,
  });
});

test("untitled header-only stubs are dropped, but titled or non-empty ones stay", async () => {
  const root = agentDir();
  // Untitled with a persisted message: a first prompt worth resuming — kept.
  store(root, { id: A, cwd: "/p", lastActiveAt: 4_000 });
  // Untitled header-only stub (no message): omp's picker hides it — dropped.
  store(root, { id: B, cwd: "/p", lastActiveAt: 3_000, empty: true });
  // Header-only but titled: a name is user intent worth resuming — kept.
  store(root, {
    id: C,
    cwd: "/p",
    headerTitle: "named stub",
    lastActiveAt: 2_000,
    empty: true,
  });

  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries.map((e) => e.sessionId)).toEqual([A, C]);
});

test("an untitled session whose first prompt follows a leading entry past the head is listed; one with no prompt anywhere is not", async () => {
  const root = agentDir();
  const dir = join(root, "sessions", "-proj");
  mkdirSync(dir, { recursive: true });
  const started = new Date(1_000).toISOString();
  const header = (id: string) =>
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: started,
      cwd: "/p",
    });
  // A memory-recall-sized entry (> 8 KiB head) between the header and the prompt.
  const big = JSON.stringify({
    type: "custom_message",
    content: "x".repeat(64 * 1024),
  });
  const prompt = JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "late prompt" }] },
  });
  const late = join(dir, `late_${A}.jsonl`);
  writeFileSync(late, `${[header(A), big, prompt].join("\n")}\n`);
  utimesSync(late, new Date(2_000), new Date(2_000));
  // The same large entry, but no prompt or assistant turn follows: a stub.
  const stub = join(dir, `stub_${B}.jsonl`);
  writeFileSync(stub, `${[header(B), big].join("\n")}\n`);
  utimesSync(stub, new Date(3_000), new Date(3_000));

  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
  });
  expect(entries).toEqual([
    { sessionId: A, startedAt: 1_000, lastActiveAt: 2_000 },
  ]);
});

// A prompt a script starts each of its sessions with.
const SCRIPTED = "BATCH RUN: you are step 7, started 10:00. Read the queue.";
const HIDE_SCRIPTED = hidePromptPatterns(["^BATCH RUN: you are step \\d+"]);

test("hidePrompts leaves out a session by its first prompt, also a titled one, before the limit", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", prompt: SCRIPTED, lastActiveAt: 4_000 });
  // A generated title or a rename does not bring it back.
  store(root, {
    id: B,
    cwd: "/p",
    title: "Fix the parser",
    prompt: SCRIPTED,
    lastActiveAt: 3_000,
  });
  // The pattern is anchored: the same words later in a prompt do not match.
  store(root, {
    id: C,
    cwd: "/p",
    prompt: `Look at this: ${SCRIPTED}`,
    lastActiveAt: 2_000,
  });
  const opts = {
    agentDir: root,
    exclude: new Set<string>(),
    platform: "linux",
  } as const;

  const ids = async (o: Parameters<typeof listStoredSessions>[1]) =>
    (await listStoredSessions("/p", o)).map((e) => e.sessionId);
  expect(await ids(opts)).toEqual([A, B, C]);
  expect(await ids({ ...opts, hidePrompts: [] })).toEqual([A, B, C]);
  expect(await ids({ ...opts, hidePrompts: HIDE_SCRIPTED })).toEqual([C]);
  // Hidden sessions do not use up the limit.
  expect(await ids({ ...opts, hidePrompts: HIDE_SCRIPTED, limit: 1 })).toEqual([
    C,
  ]);
  expect(
    (
      await listStoredSessions(undefined, {
        ...opts,
        hidePrompts: HIDE_SCRIPTED,
      })
    ).map((e) => e.sessionId),
  ).toEqual([C]);
  // A hidden session still resumes by its id.
  expect(await findStoredSession("/p", A, opts)).toMatchObject({
    sessionId: A,
  });
});

test("a pattern that is not a regular expression is skipped, and the rest still hide", async () => {
  const root = agentDir();
  store(root, { id: A, cwd: "/p", prompt: SCRIPTED, lastActiveAt: 2_000 });
  store(root, { id: B, cwd: "/p", prompt: "hi (", lastActiveAt: 1_000 });
  const patterns = hidePromptPatterns(["(", "[a-", "^BATCH RUN"]);
  expect(patterns.map(String)).toEqual(["/^BATCH RUN/"]);
  const entries = await listStoredSessions("/p", {
    agentDir: root,
    exclude: new Set(),
    platform: "linux",
    hidePrompts: patterns,
  });
  expect(entries.map((e) => e.sessionId)).toEqual([B]);
});

test("the prompt is matched on one line, at most 120 characters with an ellipsis", async () => {
  const root = agentDir();
  store(root, {
    id: A,
    cwd: "/p",
    prompt: "  BATCH\n\n  RUN\tnow ",
    lastActiveAt: 3_000,
  });
  const long = `${"x".repeat(200)} tail`;
  store(root, { id: B, cwd: "/p", prompt: long, lastActiveAt: 2_000 });
  const list = async (patterns: string[]) =>
    (
      await listStoredSessions("/p", {
        agentDir: root,
        exclude: new Set(),
        platform: "linux",
        hidePrompts: hidePromptPatterns(patterns),
      })
    ).map((e) => e.sessionId);
  expect(await list(["^BATCH RUN now$"])).toEqual([B]);
  // Past the 120th character the prompt is not seen.
  expect(await list(["tail"])).toEqual([A, B]);
  expect(await list(["^x{119}…$"])).toEqual([A]);
});

test("a first prompt longer than the head, cut by it, or past it is still matched", async () => {
  const root = agentDir();
  const dir = join(root, "sessions", "-proj");
  mkdirSync(dir, { recursive: true });
  const header = (id: string) =>
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: new Date(1_000).toISOString(),
      cwd: "/p",
    });
  const message = (text: string) =>
    JSON.stringify({
      type: "message",
      message: { role: "user", content: [{ type: "text", text }] },
    });
  const write = (id: string, at: number, lines: string[]) => {
    const file = join(dir, `${at}_${id}.jsonl`);
    writeFileSync(file, `${lines.join("\n")}\n`);
    utimesSync(file, new Date(at), new Date(at));
  };
  // A prompt longer than the head: its message line is cut, but the head
  // already holds more than the 120 characters the patterns see.
  write(A, 4_000, [header(A), message(`${SCRIPTED} ${"y".repeat(20_000)}`)]);
  // A leading entry longer than the head pushes the prompt past it.
  const big = JSON.stringify({
    type: "custom_message",
    content: "x".repeat(64 * 1024),
  });
  write(B, 3_000, [header(B), big, message(SCRIPTED)]);
  // The head ends eight characters into the prompt: too little to tell.
  const tail = message(`${SCRIPTED} ${"z".repeat(20_000)}`);
  const cutAt = tail.indexOf(SCRIPTED) + "BATCH RU".length;
  const filler = (n: number) =>
    JSON.stringify({ type: "custom", data: "f".repeat(n) });
  const fill = 8 * 1024 - header(C).length - 2 - cutAt - filler(0).length;
  write(C, 2_000, [header(C), filler(fill), tail]);
  // The same cut, on a prompt the pattern does not match.
  const other = tail.replace("BATCH RUN:", "BATCH RUN;");
  const D = "dddddddd-0000-4000-8000-000000000004";
  write(D, 1_000, [header(D), filler(fill), other]);

  const opts = {
    agentDir: root,
    exclude: new Set<string>(),
    platform: "linux",
  } as const;
  expect(
    (await listStoredSessions("/p", opts)).map((e) => e.sessionId),
  ).toEqual([A, B, C, D]);
  expect(
    (
      await listStoredSessions("/p", { ...opts, hidePrompts: HIDE_SCRIPTED })
    ).map((e) => e.sessionId),
  ).toEqual([D]);
});
