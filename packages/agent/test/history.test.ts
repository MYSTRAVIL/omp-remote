import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findStoredSession, listStoredSessions } from "../src/history";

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
    }),
  );
  lines.push(JSON.stringify({ type: "model_change", id: "m1", model: "x/y" }));
  if (!s.empty)
    lines.push(
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "hi" }],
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
