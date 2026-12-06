import { expect, test } from "bun:test";
import {
  type AgentRow,
  MAX_FILE_BYTES,
  MAX_RESOURCE_BYTES,
  type ModesFrame,
  type SessionCommand,
  type UplinkFrame,
} from "@omp-remote/protocol";
import { AGENT_REFETCH_MS, fetchDelay } from "../src/core/agent-transcripts";
import {
  commandQuery,
  commandToken,
  filterCommands,
  sendRoute,
} from "../src/core/commands";
import { AppStore } from "../src/core/store";
import { emptyTranscript, reduceTranscript } from "../src/core/transcript";
import {
  appCommands,
  attachmentKind,
  attachmentRefusal,
} from "../src/ui/conversation/composer";
import {
  DONE_FADE_MS,
  DONE_LINGER_MS,
  WorkTiles,
  agentTree,
  runningWork,
  tilePhase,
  todoProgress,
} from "../src/ui/conversation/running-work";

const SESSION = {
  id: "s1",
  cwd: "/home/me/proj",
  project: "proj",
  model: "m",
  title: "Old title",
  pid: 1,
  startedAt: 0,
};

function storeWithSession(now = () => 1_000): AppStore {
  const store = new AppStore(now);
  store.applyFrame("m1", { t: "sessions", sessions: [SESSION] });
  return store;
}

function modes(over: Partial<ModesFrame> = {}): ModesFrame {
  return {
    t: "modes",
    sessionId: "s1",
    plan: { status: "inactive" },
    goal: { status: "inactive" },
    controllable: true,
    ...over,
  };
}

function state(title: string): Extract<UplinkFrame, { t: "state" }> {
  return { t: "state", sessionId: "s1", model: "m", streaming: false, title };
}

function agent(over: Partial<AgentRow> & { id: string }): AgentRow {
  return {
    name: over.id,
    kind: "sub",
    status: "running",
    createdAt: 0,
    lastActivity: 0,
    hasTranscript: true,
    ...over,
  };
}

// ---- The store routes every new frame -----------------------------------------

test("the store routes modes, commands, agents and todos into the session", () => {
  const store = storeWithSession();
  const commands: SessionCommand[] = [{ name: "review", source: "skill" }];
  store.applyFrame("m1", modes({ plan: { status: "active" } }));
  store.applyFrame("m1", { t: "commands", sessionId: "s1", commands });
  store.applyFrame("m1", {
    t: "agents",
    sessionId: "s1",
    agents: [agent({ id: "a1" })],
  });
  store.applyFrame("m1", {
    t: "todos",
    sessionId: "s1",
    phases: [{ name: "Build", tasks: [{ content: "x", status: "pending" }] }],
  });
  const transcript = store.transcriptFor("s1");
  expect(transcript?.modes?.plan.status).toBe("active");
  expect(transcript?.commands).toEqual(commands);
  expect(transcript?.agents?.map((a) => a.id)).toEqual(["a1"]);
  expect(transcript?.todos?.[0]?.name).toBe("Build");
});

test("the store takes the answer to its own subagent fetch and ignores another phone's", () => {
  const store = storeWithSession();
  expect(store.claimAgentTranscriptFetch("s1", "a1", "r1", 5)).toBe(true);
  // One fetch out at a time.
  expect(store.claimAgentTranscriptFetch("s1", "a1", "r2", 5)).toBe(false);
  expect(store.agentTranscript("s1", "a1")?.status).toBe("loading");
  const answer = {
    t: "agentTranscript" as const,
    sessionId: "s1",
    agentId: "a1",
    frames: [
      {
        t: "msg" as const,
        sessionId: "s1",
        phase: "end" as const,
        msgId: "m1",
        role: "assistant",
        text: "hi",
      },
    ],
    older: true,
  };
  store.applyFrame("m1", { ...answer, reqId: "other" });
  expect(store.agentTranscript("s1", "a1")?.status).toBe("loading");
  store.applyFrame("m1", { ...answer, reqId: "r1" });
  const view = store.agentTranscript("s1", "a1");
  expect(view?.status).toBe("ready");
  expect(view?.older).toBe(true);
  expect(view?.asked).toBeUndefined();
  expect(view?.transcript?.entries).toHaveLength(1);
});

test("a subagent fetch the host could not read shows its error; a new link lets it ask again", () => {
  const store = storeWithSession();
  store.claimAgentTranscriptFetch("s1", "a1", "r1", 5);
  store.applyFrame("m1", {
    t: "agentTranscript",
    sessionId: "s1",
    agentId: "a1",
    reqId: "r1",
    frames: [],
    older: false,
    error: "The transcript could not be read.",
  });
  expect(store.agentTranscript("s1", "a1")).toMatchObject({
    status: "error",
    error: "The transcript could not be read.",
  });
  store.claimAgentTranscriptFetch("s1", "a1", "r2", 5);
  store.restartTransfers();
  expect(store.agentTranscript("s1", "a1")?.asked).toBeUndefined();
  expect(store.claimAgentTranscriptFetch("s1", "a1", "r3", 5)).toBe(true);
});

test("replayStart features reach the machine node; an agent naming none has none", () => {
  const store = storeWithSession();
  store.applyFrame("m1", { t: "replayStart", features: ["spawnStart"] });
  expect(store.machineFeatures("m1").has("spawnStart")).toBe(true);
  expect(store.tree()[0]?.features?.has("spawnStart")).toBe(true);
  store.applyFrame("m1", { t: "replayStart" });
  expect(store.machineFeatures("m1").size).toBe(0);
  expect(store.tree()[0]?.features).toBeUndefined();
});

// ---- Modes: pending and refusal ---------------------------------------------

test("a mode switch waits for the next modes frame, whatever it shows", () => {
  const store = storeWithSession();
  store.applyFrame("m1", modes());
  store.beginModeChange("s1", { mode: "plan", action: "enter" });
  const waiting = store.transcriptFor("s1");
  expect(waiting?.modeChange?.request).toEqual({
    mode: "plan",
    action: "enter",
  });
  // Never an optimistic final state: plan stays as the session last said.
  expect(waiting?.modes?.plan.status).toBe("inactive");
  store.applyFrame("m1", modes());
  expect(store.transcriptFor("s1")?.modeChange).toBeUndefined();
});

test("a refused mode switch stops waiting and shows omp's message", () => {
  const store = storeWithSession();
  store.applyFrame("m1", modes({ plan: { status: "active" } }));
  store.beginModeChange("s1", { mode: "plan", action: "exit" });
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "setMode",
    code: "control-failed",
    message: "Plan mode cannot change while a turn runs.",
  });
  const transcript = store.transcriptFor("s1");
  expect(transcript?.modeChange).toBeUndefined();
  expect(transcript?.modes?.plan.status).toBe("active");
  const last = transcript?.entries.at(-1);
  expect(last?.kind === "message" && last.text).toBe(
    "Plan mode cannot change while a turn runs.",
  );
});

test("a mode switch the link could not take stops waiting; another action's error leaves it", () => {
  const store = storeWithSession();
  store.beginModeChange("s1", { mode: "goal", action: "pause" });
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "compact",
    code: "control-failed",
    message: "no",
  });
  expect(store.transcriptFor("s1")?.modeChange).toBeDefined();
  store.failModeChange("s1");
  expect(store.transcriptFor("s1")?.modeChange).toBeUndefined();
});

test("a mode omp's settings turn off: the refusal shows once, the session keeps it unavailable, and the command list drops its entry", () => {
  const store = storeWithSession();
  store.applyFrame("m1", modes());
  store.beginModeChange("s1", { mode: "plan", action: "enter" });
  const refusal = "Plan mode is disabled in settings (plan.enabled).";
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "setMode",
    code: "control-failed",
    message: refusal,
    clientId: "c1",
  });
  // The bridge sends the modes again at once, plan marked off.
  store.applyFrame(
    "m1",
    modes({ plan: { status: "inactive", available: false } }),
  );
  store.applyFrame(
    "m1",
    modes({ plan: { status: "inactive", available: false } }),
  );
  const transcript = store.transcriptFor("s1");
  expect(transcript?.modes?.plan.available).toBe(false);
  expect(transcript?.modes?.goal.available).toBeUndefined();
  expect(
    transcript?.entries.filter(
      (entry) => entry.kind === "message" && entry.text === refusal,
    ),
  ).toHaveLength(1);

  const names = (plan: boolean, goal: boolean) =>
    appCommands({
      active: false,
      plan,
      goal,
      planOn: false,
      goalOn: false,
      rename: false,
      end: false,
    }).map((command) => command.name);
  expect(names(false, true)).toContain("goal");
  expect(names(false, true)).not.toContain("plan");
  expect(names(true, false)).toContain("plan");
  expect(names(true, false)).not.toContain("goal");
});

// ---- Rename: pending and fallback ------------------------------------------

test("a host rename waits until the session's title moves", () => {
  const store = storeWithSession();
  store.applyFrame("m1", state("Old title"));
  store.beginRename("s1", "New name");
  expect(store.transcriptFor("s1")?.rename).toMatchObject({
    name: "New name",
    before: "Old title",
  });
  // The same title again answers nothing.
  store.applyFrame("m1", state("Old title"));
  expect(store.transcriptFor("s1")?.rename).toBeDefined();
  store.applyFrame("m1", state("New name"));
  const transcript = store.transcriptFor("s1");
  expect(transcript?.rename).toBeUndefined();
  // The header labels the session by its new name, not the first title seen.
  expect(transcript?.title).toBe("New name");
});

test("a host rename also settles when the session list shows the name", () => {
  const store = storeWithSession();
  store.beginRename("s1", "Listed");
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [{ ...SESSION, title: "Listed" }],
  });
  expect(store.transcriptFor("s1")?.rename).toBeUndefined();
});

test("a refused or unsent host rename stops waiting and keeps the old title", () => {
  const store = storeWithSession();
  store.applyFrame("m1", state("Old title"));
  store.beginRename("s1", "Nope");
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "renameSession",
    code: "unsupported",
    message: "This session's bridge cannot rename it. Update omp-remote.",
  });
  expect(store.transcriptFor("s1")?.rename).toBeUndefined();
  expect(store.transcriptFor("s1")?.title).toBe("Old title");
  store.beginRename("s1", "Again");
  store.failRename("s1");
  expect(store.transcriptFor("s1")?.rename).toBeUndefined();
});

test("bye ends a waiting switch and rename", () => {
  const transcript = emptyTranscript();
  transcript.modeChange = { request: { mode: "plan", action: "enter" }, at: 0 };
  transcript.rename = { name: "x", before: "", at: 0 };
  reduceTranscript(transcript, { t: "bye", sessionId: "s1" });
  expect(transcript.modeChange).toBeUndefined();
  expect(transcript.rename).toBeUndefined();
});

// ---- Commands ---------------------------------------------------------------

const APPS = appCommands({
  active: false,
  plan: true,
  goal: true,
  planOn: false,
  goalOn: false,
  rename: true,
  end: true,
});
const COMMANDS: SessionCommand[] = [
  { name: "review", description: "Review the diff", source: "skill" },
  { name: "release-notes", source: "prompt" },
];

test("a listed command's first token is its name; args keep inner spaces and newlines", () => {
  expect(
    sendRoute("/review  the parser\nand then\n  the lexer", APPS, COMMANDS),
  ).toEqual({
    kind: "command",
    name: "review",
    args: "the parser\nand then\n  the lexer",
  });
  expect(sendRoute("/review", APPS, COMMANDS)).toEqual({
    kind: "command",
    name: "review",
    args: "",
  });
});

test("an unlisted /word, a lone slash and text are sent as plain text", () => {
  expect(sendRoute("/handoff now", APPS, COMMANDS)).toEqual({ kind: "text" });
  expect(sendRoute("/", APPS, COMMANDS)).toEqual({ kind: "text" });
  expect(sendRoute("see /review", APPS, COMMANDS)).toEqual({ kind: "text" });
  // A name is the whole token: a prefix of a listed one is not it.
  expect(sendRoute("/rev x", APPS, COMMANDS)).toEqual({ kind: "text" });
});

test("the app's own actions run before a session command of the same name", () => {
  expect(
    sendRoute("/goal ship the parser", APPS, [
      { name: "goal", source: "prompt" },
    ]),
  ).toEqual({
    kind: "app",
    name: "goal",
    args: "ship the parser",
  });
});

test("the list opens on a leading slash, filters by the token, and stays for /goal's objective", () => {
  expect(commandQuery("/", APPS)).toEqual({ query: "", exact: false });
  expect(commandQuery("/re", APPS)).toEqual({ query: "re", exact: false });
  expect(commandQuery("/goal fix it", APPS)).toEqual({
    query: "goal",
    exact: true,
  });
  // A session command's arguments are typed with the list closed.
  expect(commandQuery("/review the", APPS)).toBeUndefined();
  expect(commandQuery("hello /re", APPS)).toBeUndefined();
  expect(commandToken("/review")).toEqual({
    name: "review",
    args: "",
    complete: false,
  });
});

test("filtering puts name prefixes first, then names or descriptions that hold the text", () => {
  const items = [
    ...APPS,
    ...COMMANDS.map((c) => ({ kind: "session" as const, ...c })),
  ];
  expect(filterCommands(items, "re").map((i) => i.name)).toEqual([
    "rename",
    "review",
    "release-notes",
  ]);
  expect(filterCommands(items, "conv").map((i) => i.name)).toEqual(["search"]);
  expect(filterCommands(items, "DIFF").map((i) => i.name)).toEqual(["review"]);
  expect(filterCommands(items, "goal", true).map((i) => i.name)).toEqual([
    "goal",
  ]);
});

// ---- Agents and the strip ---------------------------------------------------

test("the agent tree nests by parent, by start time, and survives a loop", () => {
  const rows = agentTree([
    agent({ id: "b", parentId: "main", createdAt: 2 }),
    agent({ id: "main", kind: "main", createdAt: 0 }),
    agent({ id: "a", parentId: "main", createdAt: 1 }),
    agent({ id: "a1", parentId: "a", createdAt: 3 }),
    agent({ id: "orphan", parentId: "gone", createdAt: 4 }),
    agent({ id: "x", parentId: "y", createdAt: 5 }),
    agent({ id: "y", parentId: "x", createdAt: 6 }),
  ]);
  expect(rows.map(({ agent: a, depth }) => `${a.id}:${depth}`)).toEqual([
    "main:0",
    "a:1",
    "a1:2",
    "b:1",
    "orphan:0",
    "x:0",
    "y:1",
  ]);
});

test("the strip shows a subagent once: its task call and task job fold into it", () => {
  const entries = [
    {
      kind: "tool" as const,
      callId: "c1",
      name: "task",
      status: "running",
      preview: "",
      title: "Scout",
      done: false,
    },
  ];
  const jobs = [
    { id: "j1", type: "task", label: "Scout", status: "running", startMs: 0 },
    {
      id: "j2",
      type: "bash",
      label: "bun test",
      status: "running",
      startMs: 0,
    },
  ];
  // An older host lists no agents: the call and the job stand for the work.
  expect(
    runningWork(jobs, entries, undefined, false).map((w) => w.key),
  ).toEqual(["job:j1", "job:j2", "tool:c1"]);
  const agents = [
    agent({ id: "main", kind: "main" }),
    agent({ id: "a1", name: "Scout", activity: "read: src/parser.ts" }),
    agent({ id: "a2", status: "idle" }),
  ];
  const work = runningWork(jobs, entries, agents, false);
  expect(work.map((w) => w.key)).toEqual(["agent:a1", "job:j2"]);
  expect(work[0]?.activity).toBe("read: src/parser.ts");
  expect(runningWork(jobs, entries, agents, true)).toEqual([]);
});

test("finished work stays marked done, then fades and goes", () => {
  const tiles = new WorkTiles();
  const job = { key: "job:j1", label: "bun test", type: "bash", startMs: 0 };
  tiles.update([job], 0);
  const [done] = tiles.update([], 100, () => "stopped");
  expect(done?.finished).toEqual({ outcome: "stopped", at: 100 });
  expect(done && tilePhase(done, 100)).toBe("done");
  expect(tiles.nextChange(100)).toBe(DONE_LINGER_MS);
  const [fading] = tiles.update([], 100 + DONE_LINGER_MS);
  expect(fading && tilePhase(fading, 100 + DONE_LINGER_MS)).toBe("fading");
  expect(tiles.update([], 100 + DONE_LINGER_MS + DONE_FADE_MS)).toEqual([]);
  expect(tiles.nextChange(0)).toBeUndefined();
});

test("a subagent view fetches first at once, then only as the subagent moves, at most every 3 s", () => {
  expect(fetchDelay(undefined, 5, 0)).toBe(0);
  const ready = {
    status: "ready" as const,
    older: false,
    askedAt: 1_000,
    askedActivity: 5,
  };
  expect(fetchDelay(ready, 5, 2_000)).toBeUndefined();
  expect(fetchDelay(ready, 6, 2_000)).toBe(AGENT_REFETCH_MS - 1_000);
  expect(fetchDelay(ready, 6, 9_000)).toBe(0);
  expect(fetchDelay({ ...ready, asked: "r" }, 6, 9_000)).toBeUndefined();
  expect(fetchDelay({ ...ready, status: "error" }, 6, 9_000)).toBeUndefined();
});

// ---- Todos ------------------------------------------------------------------

test("todo progress counts done of the tasks still meant, and names the one in progress", () => {
  expect(todoProgress([])).toBeUndefined();
  expect(
    todoProgress([
      {
        name: "Build",
        tasks: [
          { content: "parse", status: "completed" },
          { content: "lex", status: "in_progress" },
          { content: "old idea", status: "abandoned" },
        ],
      },
      {
        name: "Ship",
        tasks: [
          { content: "release", status: "pending" },
          { content: "docs", status: "in_progress" },
        ],
      },
    ]),
  ).toEqual({ done: 1, total: 4, current: "lex" });
  expect(
    todoProgress([
      { name: "A", tasks: [{ content: "x", status: "completed" }] },
    ]),
  ).toEqual({ done: 1, total: 1 });
});

// ---- Files ------------------------------------------------------------------

test("any file attaches only where the session takes files", () => {
  const pdf = new File([new Uint8Array(4)], "spec.pdf", {
    type: "application/pdf",
  });
  expect(attachmentKind(pdf, false)).toBeUndefined();
  expect(attachmentKind(pdf, true)).toBe("file");
  const photo = new File([new Uint8Array(4)], "a.png", { type: "image/png" });
  expect(attachmentKind(photo, false)).toBe("image");
});

test("a file over its type's limit is refused, with the limit in words", () => {
  const big = new File([new Uint8Array(MAX_FILE_BYTES + 1)], "dump.zip", {
    type: "application/zip",
  });
  expect(attachmentRefusal(big, "file")).toBe(
    "Too large. Files can be up to 32 MB.",
  );
  const fits = new File([new Uint8Array(MAX_RESOURCE_BYTES + 1)], "dump.zip", {
    type: "application/zip",
  });
  expect(attachmentRefusal(fits, "file")).toBeUndefined();
  const photo = new File([new Uint8Array(MAX_RESOURCE_BYTES + 1)], "a.png", {
    type: "image/png",
  });
  expect(attachmentRefusal(photo, "image")).toBe(
    "Too large. Photos can be up to 8 MB.",
  );
});
