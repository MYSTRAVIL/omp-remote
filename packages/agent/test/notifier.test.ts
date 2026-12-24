import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientMessage,
  NotifyEnvelope,
  type NotifyNotice,
  type Scheduler,
  type SessionMeta,
  type StateFrame,
  openNotice,
} from "@omp-remote/protocol";
import type { AgentDiagnostic } from "../src/diagnostics";
import { type NoticePush, Notifier } from "../src/notifier";
import { NotifyPolicy } from "../src/notify-policy";
import {
  GONE_KEEP_MS,
  type NotifierStateStore,
  NotifyState,
  type StoredNotice,
} from "../src/notify-state";

const key = crypto.getRandomValues(new Uint8Array(32));
/** The paired device most tests push to; its notices open under `key`. */
const PHONE = "phone-tag";

/** Timers fire only when the test says so; their delays are kept. */
class ManualScheduler implements Scheduler {
  readonly #timers = new Set<{ fn: () => void; ms: number }>();
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { fn, ms };
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  }
  setInterval(): () => void {
    throw new Error("the notifier sets no interval");
  }
  /** The delays of the timers still pending. */
  delays(): number[] {
    return [...this.#timers].map((timer) => timer.ms);
  }
  /** Fire every pending timer, as if its delay passed. */
  fire(): void {
    const due = [...this.#timers];
    this.#timers.clear();
    for (const timer of due) timer.fn();
  }
}

function meta(id: string, title: string): SessionMeta {
  return {
    id,
    cwd: `/work/${id}`,
    project: "web",
    model: "m",
    title,
    pid: 1,
    startedAt: 0,
  };
}

/** A notifier on a fake link. No clock: idle time and timers are the test's.
 *  It pushes to `devices` (default the one `PHONE`), each with its own key. */
function harness(
  opts: {
    idle?: number | null;
    awaySec?: number;
    state?: NotifierStateStore;
    sessions?: SessionMeta[];
    devices?: readonly string[];
  } = {},
) {
  let idle = opts.idle ?? null;
  let linkUp = true;
  /** Every device's key; `served` is the devices pushed to now. */
  const keys = new Map<string, Uint8Array>();
  for (const device of opts.devices ?? [PHONE])
    keys.set(
      device,
      device === PHONE ? key : crypto.getRandomValues(new Uint8Array(32)),
    );
  const served = new Set(keys.keys());
  const sent: NoticePush[] = [];
  const diagnostics: AgentDiagnostic[] = [];
  const scheduler = new ManualScheduler();
  const policy = new NotifyPolicy();
  if (opts.awaySec !== undefined) void policy.set(opts.awaySec);
  const notifier = new Notifier({
    machineId: "m1",
    targets: () =>
      [...served].map((device) => ({ device, key: keys.get(device) ?? key })),
    send: (pushes) => {
      if (linkUp) sent.push(...pushes);
      return linkUp;
    },
    policy,
    idleMs: () => idle,
    scheduler,
    diagnostic: (event) => diagnostics.push(event),
    state: opts.state,
  });
  notifier.start();
  notifier.observe({
    t: "sessions",
    sessions: opts.sessions ?? [
      meta("s1", "Fix login"),
      meta("s2", "Refactor"),
    ],
  });
  return {
    notifier,
    scheduler,
    diagnostics,
    policy,
    feed(...frames: ClientMessage[]): void {
      for (const frame of frames) notifier.observe(frame);
    },
    setIdle(ms: number | null): void {
      idle = ms;
    },
    setLink(up: boolean): void {
      linkUp = up;
    },
    /** Forget the device tagged `device`, as the pairing store did. */
    removeDevice(device: string): void {
      served.delete(device);
    },
    /** Every notice `device` was sent so far, opened as it opens them. */
    async notices(device = PHONE): Promise<NotifyNotice[]> {
      await notifier.settled();
      const deviceKey = keys.get(device) ?? key;
      return Promise.all(
        sent
          .filter((push) => push.device === device)
          .map((push) =>
            openNotice(
              deviceKey,
              NotifyEnvelope.parse(JSON.parse(push.notice)),
            ),
          ),
      );
    },
  };
}

const reply: ClientMessage = {
  t: "msg",
  sessionId: "s1",
  phase: "end",
  msgId: "a1",
  role: "assistant",
  text: "All tests pass.",
};
const settledIdle: ClientMessage = {
  t: "attention",
  sessionId: "s1",
  reason: "idle",
};
const running: StateFrame = {
  t: "state",
  sessionId: "s1",
  model: "m",
  streaming: true,
  title: "Fix login",
};
const question: ClientMessage = {
  t: "interaction",
  sessionId: "s1",
  id: "q1",
  payload: {
    kind: "ask",
    questions: [
      { question: "Deploy to production?" },
      { question: "Which region?" },
    ],
  },
};
const questionEnded: ClientMessage = {
  t: "interactionEnd",
  sessionId: "s1",
  id: "q1",
  reason: "cancelled",
};
const idleNotice: NotifyNotice = {
  kind: "attention",
  sessionId: "s1",
  reason: "idle",
  title: "Fix login",
  project: "web",
  detail: "All tests pass.",
};
const questionNotice: NotifyNotice = {
  kind: "attention",
  sessionId: "s1",
  reason: "question",
  title: "Fix login",
  project: "web",
  detail: "Deploy to production?",
};
const cleared: NotifyNotice = { kind: "clear", sessionId: "s1" };

test("a need raised while the user is at the machine waits, then pushes once they have been away long enough", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(reply, settledIdle);
  expect(await h.notices()).toEqual([]);
  expect(h.diagnostics).toEqual([
    {
      event: "notify_push_deferred",
      sessionId: "s1",
      reason: "idle",
      code: "user-present",
      awaySec: 120,
    },
  ]);
  // Idle time only grows while the user stays away: 90 s from now is the
  // soonest it can reach 120 s.
  expect(h.scheduler.delays()).toEqual([90_000]);

  // They touched the machine meanwhile: still present, so it looks again later.
  h.setIdle(5_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([]);
  expect(h.scheduler.delays()).toEqual([115_000]);

  h.setIdle(120_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([idleNotice]);
  expect(h.scheduler.delays()).toEqual([]);
  // The wait was reported once, the push once.
  expect(h.diagnostics.slice(1)).toEqual([
    {
      event: "notify_push_requested",
      sessionId: "s1",
      reason: "idle",
      devices: [PHONE],
    },
  ]);
});

test("a wait a snapshot restored from before this host-agent run is not pushed again", async () => {
  const h = harness();
  const startedAt = Date.now();
  // A restarted host-agent restores the wait with its turn's own time.
  h.feed(reply, { ...settledIdle, at: startedAt - 60_000, restored: true });
  expect(await h.notices()).toEqual([]);
  // A turn that ends during this run still pushes.
  h.feed(running, reply, { ...settledIdle, at: startedAt + 1 });
  expect(await h.notices()).toEqual([idleNotice]);
});

test("a turn whose reply began before this host-agent run but ends during it is pushed", async () => {
  const h = harness();
  // The reply started streaming before the restart; its end is a live edge.
  h.feed(reply, { ...settledIdle, at: Date.now() - 60_000 });
  expect(await h.notices()).toEqual([idleNotice]);
});

test("a Collab rejoin's snapshot neither clears nor pushes again the idle wait it re-states", async () => {
  const h = harness();
  const at = Date.now() + 1_000;
  const prompt: ClientMessage = {
    ...reply,
    msgId: "u1",
    role: "user",
    text: "Fix it",
    at: at - 500,
  };
  h.feed(prompt, { ...reply, at }, { ...settledIdle, at });
  expect(await h.notices()).toEqual([idleNotice]);
  const rejoin: ClientMessage[] = [
    { ...running, streaming: false },
    prompt,
    { ...reply, at },
    { ...settledIdle, at, restored: true },
  ];
  h.feed(...rejoin);
  expect(await h.notices()).toEqual([idleNotice]);
  // Read on the phone: a later rejoin does not bring it back.
  h.notifier.command(seenOnPhone, PHONE);
  h.feed(...rejoin);
  expect(await h.notices()).toEqual([idleNotice]);
  // The next turn's end is a new wait.
  h.feed(running, { ...reply, at: at + 1 }, { ...settledIdle, at: at + 1 });
  expect(await h.notices()).toEqual([idleNotice, idleNotice]);
});

test("a need answered at the machine before the user is away never pushes", async () => {
  const h = harness({ idle: 10_000, awaySec: 120 });
  // The question is answered at the desk; then, once idle, the user prompts
  // again and the loop runs.
  h.feed(question, questionEnded, reply, settledIdle, running);
  h.setIdle(600_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([]);
  expect(h.scheduler.delays()).toEqual([]);
});

const answers: [string, ClientMessage[], (notifier: Notifier) => void][] = [
  [
    "the user writes to the session",
    [reply, settledIdle],
    (n) =>
      n.observe({
        t: "msg",
        sessionId: "s1",
        phase: "end",
        msgId: "u1",
        role: "user",
        text: "yes",
      }),
  ],
  [
    "its agent loop runs again",
    [reply, settledIdle],
    (n) => n.observe(running),
  ],
  [
    "its question is answered at the desk",
    [question],
    (n) => n.observe(questionEnded),
  ],
  [
    "the phone answers its question",
    [question],
    (n) =>
      n.command(
        {
          t: "interactionReply",
          sessionId: "s1",
          id: "q1",
          response: { kind: "ask", answers: ["yes"] },
        },
        PHONE,
      ),
  ],
  [
    "the agent moves past its native approval",
    [{ t: "attention", sessionId: "s1", reason: "approval" }],
    (n) =>
      n.observe({
        t: "tool",
        sessionId: "s1",
        phase: "end",
        callId: "c1",
        name: "bash",
        status: "done",
        preview: "",
      }),
  ],
  [
    "the agent speaks again after its question",
    [question],
    (n) => n.observe({ ...reply, msgId: "a2", text: "Deployed." }),
  ],
  [
    "the session leaves the list",
    [reply, settledIdle],
    (n) => n.observe({ t: "sessions", sessions: [meta("s2", "Refactor")] }),
  ],
  [
    "the session says bye",
    [question],
    (n) => n.observe({ t: "bye", sessionId: "s1" }),
  ],
];

test.each(answers)(
  "a pushed notice is cleared when %s",
  async (_answer, need, answer) => {
    const h = harness();
    h.feed(...need);
    const [pushed] = await h.notices();
    if (pushed?.kind !== "attention") throw new Error("nothing was pushed");

    answer(h.notifier);
    expect(await h.notices()).toEqual([pushed, cleared]);
    expect(h.diagnostics.at(-1)).toEqual({
      event: "notify_push_clear_requested",
      sessionId: "s1",
      devices: [PHONE],
    });
  },
);

/** The phone had s1 on screen, which closed its notification there. */
const seenOnPhone = { t: "noticeSeen", sessionId: "s1" } as const;

test("a notice the phone closed itself gets no clear, before or after its need is answered; the next need is pushed and cleared as usual", async () => {
  for (const answeredFirst of [false, true]) {
    const h = harness();
    h.feed(question);
    expect(await h.notices()).toEqual([questionNotice]);
    // A clear would find nothing to close there: a push that shows nothing.
    if (answeredFirst) h.feed(questionEnded);
    h.notifier.command(seenOnPhone, PHONE);
    if (!answeredFirst) h.feed(questionEnded);
    expect(await h.notices()).toEqual([questionNotice]);
    expect(h.diagnostics.at(-1)).toEqual({
      event: "notify_push_seen",
      sessionId: "s1",
      device: PHONE,
    });

    h.feed({
      t: "interaction",
      sessionId: "s1",
      id: "ap1",
      payload: { kind: "approval", tool: "bash", choices: ["Approve", "Deny"] },
    });
    const approvalNotice = {
      ...questionNotice,
      reason: "approval" as const,
      detail: "bash",
    };
    expect(await h.notices()).toEqual([questionNotice, approvalNotice]);
    h.feed({
      t: "interactionEnd",
      sessionId: "s1",
      id: "ap1",
      reason: "resolved",
    });
    expect(await h.notices()).toEqual([
      questionNotice,
      approvalNotice,
      cleared,
    ]);
  }
});

test("a need still held when the phone has its session on screen is pushed once the user is away", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(question);
  h.notifier.command(seenOnPhone, PHONE);
  h.setIdle(120_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([questionNotice]);
});

test("an approval notice names the tool, with the reason when it has one", async () => {
  const h = harness();
  h.feed(
    {
      t: "interaction",
      sessionId: "s1",
      id: "ap1",
      payload: {
        kind: "approval",
        tool: "bash",
        reason: "deletes build/",
        choices: ["Approve", "Deny"],
      },
    },
    // A native approval names no tool: it holds the one running.
    {
      t: "tool",
      sessionId: "s2",
      phase: "start",
      callId: "c1",
      name: "edit",
      status: "running",
      preview: "",
    },
    { t: "attention", sessionId: "s2", reason: "approval" },
  );
  expect(await h.notices()).toEqual([
    {
      kind: "attention",
      sessionId: "s1",
      reason: "approval",
      title: "Fix login",
      project: "web",
      detail: "bash: deletes build/",
    },
    {
      kind: "attention",
      sessionId: "s2",
      reason: "approval",
      title: "Refactor",
      project: "web",
      detail: "edit",
    },
  ]);
});

const openGates: [string, number | null, number][] = [
  ["the user's presence is unknown", null, 120],
  ["the policy pushes always", 1_000, 0],
];

test.each(openGates)(
  "a need pushes at once when %s",
  async (_why, idle, awaySec) => {
    const h = harness({ idle, awaySec });
    h.feed(question);
    expect(await h.notices()).toEqual([questionNotice]);
    expect(h.scheduler.delays()).toEqual([]);
  },
);

test("the same need again pushes once; a newer need replaces it", async () => {
  const h = harness();
  h.feed(question);
  expect(await h.notices()).toEqual([questionNotice]);
  h.feed(question);
  expect(await h.notices()).toEqual([questionNotice]);

  h.feed({
    t: "interaction",
    sessionId: "s1",
    id: "ap1",
    payload: { kind: "approval", tool: "bash", choices: ["Approve", "Deny"] },
  });
  expect(await h.notices()).toEqual([
    questionNotice,
    { ...questionNotice, reason: "approval", detail: "bash" },
  ]);
});

test("a loop that ends while its question is open (a plan review) keeps the question as the need, until it is answered", async () => {
  const h = harness();
  h.feed(reply, running, question, settledIdle);
  expect(await h.notices()).toEqual([questionNotice]);
  h.feed(questionEnded);
  expect(await h.notices()).toEqual([questionNotice, cleared]);
});

test("lowering the away time releases a waiting need at once", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(reply, settledIdle);
  expect(await h.notices()).toEqual([]);
  await h.policy.set(20);
  expect(await h.notices()).toEqual([idleNotice]);
  expect(h.scheduler.delays()).toEqual([]);
});

test("what the link could not carry while down is sent once it is back", async () => {
  const h = harness();
  h.setLink(false);
  h.feed(question);
  expect(await h.notices()).toEqual([]);
  h.setLink(true);
  h.notifier.resume();
  expect(await h.notices()).toEqual([questionNotice]);

  // Answered while the link is down again: the clear waits for it too.
  h.setLink(false);
  h.feed(questionEnded);
  expect(await h.notices()).toEqual([questionNotice]);
  h.setLink(true);
  h.notifier.resume();
  expect(await h.notices()).toEqual([questionNotice, cleared]);
});

test("a notice's text is cut to what the phone accepts", async () => {
  const h = harness();
  h.feed(
    { t: "sessions", sessions: [meta("s1", "T".repeat(200))] },
    { ...reply, text: "word ".repeat(100) },
    settledIdle,
  );
  // The phone parsed each against the contract's limits: cut, not dropped.
  const [notice] = await h.notices();
  if (notice?.kind !== "attention") throw new Error("no attention notice");
  expect(notice.title).toHaveLength(80);
  expect(notice.title.endsWith("…")).toBe(true);
  expect(notice.detail.startsWith("word word")).toBe(true);
  expect(notice.detail.endsWith("…")).toBe(true);
});

const dirs: string[] = [];
/**
 * Every state a test loaded. Its saves land before the test's dir goes: a
 * save still in flight would recreate the dir under the cleanup.
 */
const states: NotifyState[] = [];
afterEach(async () => {
  for (const state of states.splice(0)) await state.settled();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true });
});

/** A notice-state file path in a fresh state dir. */
async function statePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-notify-state-"));
  dirs.push(dir);
  return join(dir, "notify-state.json");
}

/** The state the next host-agent run loads from `path`. */
async function loaded(path: string): Promise<NotifyState> {
  const state = new NotifyState({ path });
  states.push(state);
  await state.load();
  return state;
}

/** End a run the way a host-agent restart does: its saves land, then it stops. */
async function shutDown(
  h: { notifier: Notifier },
  state: NotifyState,
): Promise<void> {
  await h.notifier.settled();
  await state.settled();
  h.notifier.stop();
}

test("a restored desk approval outlasts its bridge's backfill, and ends when the tools move on", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first });
  const toolStart: ClientMessage = {
    t: "tool",
    sessionId: "s1",
    phase: "start",
    callId: "c1",
    name: "bash",
    status: "running",
    title: "rm -rf dist",
    preview: "",
  };
  before.feed(toolStart, {
    t: "attention",
    sessionId: "s1",
    reason: "approval",
  });
  const [approval] = await before.notices();
  expect(approval).toMatchObject({ kind: "attention", reason: "approval" });
  await shutDown(before, first);

  const after = harness({ state: await loaded(path) });
  // The backfill re-sends the card still running, then the bridge's state.
  after.feed(toolStart, running);
  expect(await after.notices()).toEqual([]);
  after.feed({ ...toolStart, phase: "end", status: "done" });
  expect(await after.notices()).toEqual([cleared]);
});

test("a notice pushed before a restart is cleared once the session is answered after it", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first });
  before.feed(reply, settledIdle);
  expect(await before.notices()).toEqual([idleNotice]);
  await shutDown(before, first);

  const second = await loaded(path);
  const after = harness({ state: second });
  // The bridge's backfill: the turn that ended the session's run, written
  // before this run began. History answers nothing.
  after.feed(
    { ...running, streaming: false },
    { ...reply, msgId: "u0", role: "user", text: "Fix it", at: 1 },
    { ...reply, at: 2 },
  );
  expect(await after.notices()).toEqual([]);
  // The user answers at the desk.
  after.feed({ ...reply, msgId: "u1", role: "user", text: "Ship it" });
  expect(await after.notices()).toEqual([cleared]);
  await shutDown(after, second);
  // Nothing is left for a third run.
  expect((await loaded(path)).restored).toEqual([]);
});

test("a notice pushed before a restart is cleared once its session moves on", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first });
  before.feed(reply, settledIdle);
  expect(await before.notices()).toEqual([idleNotice]);
  await shutDown(before, first);

  const after = harness({ state: await loaded(path) });
  // Answered while the agent was down: its first state shows it at work.
  after.feed(running);
  expect(await after.notices()).toEqual([cleared]);
});

test("a wait held back at a restart is pushed once, when the user has been away long enough", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first, idle: 30_000, awaySec: 120 });
  before.feed(question);
  expect(await before.notices()).toEqual([]);
  await shutDown(before, first);

  const after = harness({
    state: await loaded(path),
    idle: 30_000,
    awaySec: 120,
  });
  // The bridge re-sends the question still open: the same need.
  after.feed(question);
  expect(await after.notices()).toEqual([]);
  after.setIdle(120_000);
  after.scheduler.fire();
  expect(await after.notices()).toEqual([questionNotice]);
});

test("a question pushed before a restart that is not asked again within the grace was answered at the desk: its notice is cleared", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first });
  before.feed(question);
  expect(await before.notices()).toEqual([questionNotice]);
  await shutDown(before, first);

  const after = harness({ state: await loaded(path) });
  // The session is back, but its re-sent requests do not include the question.
  after.feed({ ...running, streaming: false });
  expect(await after.notices()).toEqual([]);
  after.scheduler.fire();
  expect(await after.notices()).toEqual([cleared]);
});

test("a question held back at a restart is pushed only once it is asked again", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first, idle: 30_000, awaySec: 120 });
  before.feed(question);
  await shutDown(before, first);

  // The user is away now: a re-sent question pushes at once...
  const resent = harness({ state: await loaded(path), idle: 600_000 });
  expect(await resent.notices()).toEqual([]);
  resent.feed(question);
  expect(await resent.notices()).toEqual([questionNotice]);
  resent.scheduler.fire();
  expect(await resent.notices()).toEqual([questionNotice]);
});

test("a question held back at a restart and answered at the desk meanwhile is never pushed", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first, idle: 30_000, awaySec: 120 });
  before.feed(question);
  await shutDown(before, first);

  const after = harness({ state: await loaded(path), idle: 600_000 });
  after.scheduler.fire();
  expect(await after.notices()).toEqual([]);
});

test("a session the last run left that is not listed again within the grace is cleared", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ state: first });
  before.feed(reply, settledIdle);
  await before.notices();
  await shutDown(before, first);

  // Only s2 has reconnected so far: s1 is not taken as gone yet.
  const after = harness({
    state: await loaded(path),
    sessions: [meta("s2", "Refactor")],
  });
  expect(await after.notices()).toEqual([]);
  after.scheduler.fire();
  expect(await after.notices()).toEqual([cleared]);
});

test("a gone session's record is dropped a day after it last changed", async () => {
  const path = await statePath();
  const notice: StoredNotice = {
    sessionId: "s1",
    title: "Fix login",
    project: "web",
    shown: {
      reason: "idle",
      detail: "All tests pass.",
      released: true,
      seen: false,
    },
    gone: true,
  };
  await writeFile(
    path,
    JSON.stringify({ notices: [{ ...notice, since: 1_000 }] }),
  );
  const fresh = new NotifyState({ path, now: () => 1_000 + GONE_KEEP_MS });
  await fresh.load();
  expect(fresh.restored).toEqual([notice]);
  const stale = new NotifyState({ path, now: () => 1_001 + GONE_KEEP_MS });
  await stale.load();
  expect(stale.restored).toEqual([]);
});

test("a notice carries the title without the icon glyphs a phone draws as boxes", async () => {
  const h = harness();
  h.feed(
    {
      t: "sessions",
      sessions: [
        meta("s1", "\u{F05D1} ALGROW: Assess Algrow MCP limits change"),
      ],
    },
    { ...reply, text: "\uE0A0 all done" },
    settledIdle,
  );
  const [notice] = await h.notices();
  if (notice?.kind !== "attention") throw new Error("no attention notice");
  expect(notice.title).toBe("ALGROW: Assess Algrow MCP limits change");
  expect(notice.detail).toBe("all done");
});

/** The user had s1's wait in front of them at the desk. */
const seenAtDesk: ClientMessage = { t: "deskSeen", sessionId: "s1" };

test("a need seen at the desk is never pushed, however long the user is then away; the next need is", async () => {
  const h = harness({ idle: 5_000, awaySec: 120 });
  h.feed(reply, settledIdle, seenAtDesk);
  h.setIdle(600_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([]);
  expect(h.diagnostics.at(-1)).toEqual({
    event: "notify_push_desk_seen",
    sessionId: "s1",
    reason: "idle",
  });

  h.feed(running, question);
  expect(await h.notices()).toEqual([questionNotice]);
});

test("a notice already pushed is cleared once its need is seen at the desk, and only once", async () => {
  const h = harness();
  h.feed(question);
  expect(await h.notices()).toEqual([questionNotice]);
  // The phone still shows it: unlike a notice it closed itself, this one
  // needs the clear.
  h.feed(seenAtDesk, seenAtDesk);
  h.feed(questionEnded);
  expect(await h.notices()).toEqual([questionNotice, cleared]);
});

test("a need seen at the desk stays unpushed across a host-agent restart", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const before = harness({ idle: 5_000, awaySec: 120, state: first });
  before.feed(reply, settledIdle, seenAtDesk);
  await shutDown(before, first);

  const after = harness({
    idle: 600_000,
    awaySec: 120,
    state: await loaded(path),
  });
  expect(await after.notices()).toEqual([]);
});

const promptFromPhone = {
  t: "prompt",
  sessionId: "s2",
  text: "go on",
  mode: "steer",
} as const;

test("a command from the phone while the desk is idle pushes the held needs at once, and later ones, until the desk is used again", async () => {
  const h = harness({ idle: 30_000, awaySec: 600 });
  h.feed(reply, settledIdle);
  expect(await h.notices()).toEqual([]);

  // On the phone: 30 s away from the desk is far short of the away time.
  h.notifier.command(promptFromPhone, PHONE);
  expect(await h.notices()).toEqual([idleNotice]);
  h.feed(running, question);
  expect(await h.notices()).toEqual([idleNotice, questionNotice]);

  // Back at the desk: the away time holds needs again.
  h.setIdle(0);
  h.feed(questionEnded, reply, settledIdle);
  expect(await h.notices()).toEqual([idleNotice, questionNotice, cleared]);
});

test("a command sent while the desk is in use says nothing of the phone, nor does the policy a phone sends on connect", async () => {
  // The app in a browser at the desk: the click that sent it is desk input.
  const atDesk = harness({ idle: 200, awaySec: 600 });
  atDesk.feed(reply, settledIdle);
  atDesk.notifier.command(promptFromPhone, PHONE);
  expect(await atDesk.notices()).toEqual([]);

  const connecting = harness({ idle: 30_000, awaySec: 600 });
  connecting.feed(reply, settledIdle);
  connecting.notifier.command({ t: "notifyPolicy", awaySec: 600 }, PHONE);
  expect(await connecting.notices()).toEqual([]);
});

/** A second paired device: a desktop browser. */
const DESK = "desk-tag";

test("every device is pushed its own copy of each notice, sealed so only it opens it", async () => {
  const h = harness({ devices: [PHONE, DESK] });
  h.feed(question);
  expect(await h.notices(PHONE)).toEqual([questionNotice]);
  expect(await h.notices(DESK)).toEqual([questionNotice]);
  expect(
    h.diagnostics.filter((e) => e.event === "notify_push_requested"),
  ).toEqual([
    {
      event: "notify_push_requested",
      sessionId: "s1",
      reason: "question",
      devices: [PHONE, DESK],
    },
  ]);

  h.feed(questionEnded);
  expect(await h.notices(PHONE)).toEqual([questionNotice, cleared]);
  expect(await h.notices(DESK)).toEqual([questionNotice, cleared]);
});

test("a device that closed its notice itself gets no clear, and every other device does", async () => {
  const h = harness({ devices: [PHONE, DESK] });
  h.feed(question);
  expect(await h.notices(DESK)).toEqual([questionNotice]);

  // The phone had s1 on screen: the desk still shows the notice.
  h.notifier.command(seenOnPhone, PHONE);
  expect(await h.notices(PHONE)).toEqual([questionNotice]);
  expect(await h.notices(DESK)).toEqual([questionNotice, cleared]);
  // The log names who closed it and who was sent the clear.
  expect(h.diagnostics.slice(-2)).toEqual([
    { event: "notify_push_seen", sessionId: "s1", device: PHONE },
    { event: "notify_push_clear_requested", sessionId: "s1", devices: [DESK] },
  ]);

  // Answering it later sends neither device anything more.
  h.feed(questionEnded);
  expect(await h.notices(PHONE)).toEqual([questionNotice]);
  expect(await h.notices(DESK)).toEqual([questionNotice, cleared]);
});

test("a notice every device closed itself is cleared nowhere", async () => {
  const h = harness({ devices: [PHONE, DESK] });
  h.feed(question);
  expect(await h.notices(DESK)).toEqual([questionNotice]);
  h.setLink(false);
  // The clear for the desk cannot go out yet; then the desk closes it too.
  h.notifier.command(seenOnPhone, PHONE);
  await h.notifier.settled();
  h.notifier.command(seenOnPhone, DESK);
  h.setLink(true);
  h.notifier.resume();
  h.feed(questionEnded);
  expect(await h.notices(PHONE)).toEqual([questionNotice]);
  expect(await h.notices(DESK)).toEqual([questionNotice]);
});

test("with no device to push to nothing is sent, and nothing is owed to a device paired later", async () => {
  const h = harness({ devices: [] });
  h.feed(question);
  await h.notifier.settled();
  expect(
    h.diagnostics.filter((e) => e.event.startsWith("notify_push_")),
  ).toEqual([]);
  h.feed(questionEnded);
  await h.notifier.settled();
  expect(
    h.diagnostics.filter((e) => e.event.startsWith("notify_push_")),
  ).toEqual([]);
});

test("a device removed from the store is pushed nothing more", async () => {
  const h = harness({ devices: [PHONE, DESK] });
  h.feed(question);
  expect(await h.notices(DESK)).toEqual([questionNotice]);
  h.removeDevice(DESK);
  h.feed(questionEnded);
  expect(await h.notices(PHONE)).toEqual([questionNotice, cleared]);
  expect(await h.notices(DESK)).toEqual([questionNotice]);
});

test("a turn that failed says so in its notice, and the next one that works does not", async () => {
  const h = harness();
  const failure: ClientMessage = {
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: "assistant-1:error",
    role: "system",
    kind: "turn-error",
    text: "429 usage limit reached",
  };
  h.feed(running, reply, failure, settledIdle);
  expect(await h.notices()).toEqual([
    { ...idleNotice, detail: "Usage limit reached (429)", failed: true },
  ]);
  h.feed(running, { ...reply, msgId: "a2" }, settledIdle);
  expect((await h.notices()).at(-1)).toEqual(idleNotice);
});

const HOUR = 60 * 60_000;

/** omp waits until `until` to send a failed request again. */
function retrying(
  until: number,
  streaming = false,
  busyReason: string | undefined = "Usage limit reached (429)",
): ClientMessage {
  return {
    ...running,
    streaming,
    busy: "retrying",
    ...(busyReason === undefined ? {} : { busyReason }),
    busyUntil: until,
  };
}
const waitNotice = (
  until: number,
  detail = "Usage limit reached (429)",
): NotifyNotice => ({
  ...idleNotice,
  detail,
  failed: true,
  until,
});

test("a long wait for a usage reset is pushed once, whatever the state frames say of streaming, and cleared when the run goes on", async () => {
  const h = harness();
  const until = Date.now() + 2 * HOUR;
  h.feed(running, retrying(until));
  expect(await h.notices()).toEqual([waitNotice(until)]);
  // The loop's flag flips during the wait, and omp restates the end.
  h.feed(retrying(until + 900, true), retrying(until - 900, false));
  expect(await h.notices()).toEqual([waitNotice(until)]);

  h.feed(running);
  expect(await h.notices()).toEqual([waitNotice(until), cleared]);
  // The next try fails on the same reset: no news.
  h.feed(retrying(until + 2_000));
  expect(await h.notices()).toEqual([waitNotice(until), cleared]);
  // Another reset is.
  h.feed(retrying(until + 5 * HOUR));
  expect((await h.notices()).at(-1)).toEqual(waitNotice(until + 5 * HOUR));
});

test("a short wait to retry is not pushed, and one with no reason says what it is", async () => {
  const h = harness();
  h.feed(running, retrying(Date.now() + 10 * 60_000));
  expect(await h.notices()).toEqual([]);
  const until = Date.now() + HOUR;
  h.feed({ ...running, busy: "retrying", busyUntil: until });
  expect(await h.notices()).toEqual([waitNotice(until, "Waiting to retry")]);
});

test("a retry given up replaces its wait with how the run ended", async () => {
  const h = harness();
  const until = Date.now() + HOUR;
  h.feed(running, retrying(until));
  expect(await h.notices()).toEqual([waitNotice(until)]);
  h.feed(
    { ...running, streaming: false },
    {
      ...reply,
      msgId: "a1:error",
      role: "system",
      kind: "turn-error",
      text: "429 usage limit reached",
    },
    settledIdle,
  );
  expect(await h.notices()).toEqual([
    waitNotice(until),
    { ...idleNotice, detail: "Usage limit reached (429)", failed: true },
  ]);
});

test("a prompt sent after a long wait makes the next one news again", async () => {
  const h = harness();
  const until = Date.now() + HOUR;
  const prompt: ClientMessage = { ...reply, msgId: "u1", role: "user" };
  h.feed(running, retrying(until), { ...running, streaming: false });
  h.feed(prompt, running, retrying(until));
  expect(await h.notices()).toEqual([waitNotice(until)]);
  // The wait outlives a prompt queued behind it: still the same news.
  h.feed(prompt, retrying(until));
  expect(await h.notices()).toEqual([waitNotice(until), cleared]);
});

test("a long wait keeps to the away gate and to what was seen at the desk", async () => {
  const until = Date.now() + HOUR;
  const held = harness({ idle: 30_000, awaySec: 120 });
  held.feed(running, retrying(until));
  expect(await held.notices()).toEqual([]);
  held.setIdle(120_000);
  held.scheduler.fire();
  expect(await held.notices()).toEqual([waitNotice(until)]);

  const seen = harness({ idle: 5_000, awaySec: 120 });
  seen.feed(running, retrying(until), seenAtDesk);
  seen.setIdle(600_000);
  seen.scheduler.fire();
  expect(await seen.notices()).toEqual([]);
});

test("a long wait pushed before a restart is not pushed again by the room that states it anew, and is cleared once over", async () => {
  const path = await statePath();
  const first = await loaded(path);
  const until = Date.now() + HOUR;
  const before = harness({ state: first });
  before.feed(running, retrying(until));
  expect(await before.notices()).toEqual([waitNotice(until)]);
  await shutDown(before, first);

  const after = harness({ state: await loaded(path) });
  // A room joined mid-wait says that omp retries, not until when.
  after.feed({ ...running, busy: "retrying" }, retrying(until + 1_000, true));
  expect(await after.notices()).toEqual([]);
  after.feed(running);
  expect(await after.notices()).toEqual([cleared]);
});

const crash: ClientMessage = { t: "bye", sessionId: "s1", unexpected: true };
const crashNotice: NotifyNotice = {
  ...idleNotice,
  detail: "omp stopped unexpectedly",
  failed: true,
  cause: "crash",
};
/** The session list without the session that died. */
const without: ClientMessage = {
  t: "sessions",
  sessions: [meta("s2", "Refactor")],
};

test("a crash is pushed and outlives the lists without its session, until the session is listed again", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(running, crash, without);
  expect(await h.notices()).toEqual([]);
  h.setIdle(120_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([crashNotice]);
  h.feed(without, { t: "bye", sessionId: "s1" }, without);
  expect(await h.notices()).toEqual([crashNotice]);

  h.feed({
    t: "sessions",
    sessions: [meta("s1", "Fix login"), meta("s2", "Refactor")],
  });
  expect(await h.notices()).toEqual([crashNotice, cleared]);
});

test("a session closed or killed at the desk is never pushed as a crash, however long the user is then away", async () => {
  const h = harness({ idle: 4_000, awaySec: 600 });
  h.feed(running, crash, without);
  h.setIdle(600_000);
  h.scheduler.fire();
  h.feed(without);
  expect(await h.notices()).toEqual([]);
});

test("a crash while the desk has been idle for minutes is pushed once the user has been away long enough", async () => {
  const h = harness({ idle: 300_000, awaySec: 600 });
  h.feed(running, crash, without);
  expect(await h.notices()).toEqual([]);
  h.setIdle(600_000);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([crashNotice]);
});

test("a crash while the user is on the phone is pushed at once, though the desk was used moments ago", async () => {
  const h = harness({ idle: 15_000, awaySec: 600 });
  h.notifier.command(promptFromPhone, PHONE);
  h.feed(running, crash, without);
  expect(await h.notices()).toEqual([crashNotice]);
});

test("a list still naming the session that just died does not end its crash", async () => {
  const h = harness();
  h.feed(running, crash, {
    t: "sessions",
    sessions: [meta("s1", "Fix login"), meta("s2", "Refactor")],
  });
  expect(await h.notices()).toEqual([crashNotice]);
});

test("a crash one device saw is cleared on the others, and forgotten by the next run", async () => {
  const path = await statePath();
  const state = await loaded(path);
  const h = harness({ devices: [PHONE, DESK], state });
  h.feed(running, crash, without);
  expect(await h.notices(DESK)).toEqual([crashNotice]);
  h.notifier.command(seenOnPhone, PHONE);
  expect(await h.notices(PHONE)).toEqual([crashNotice]);
  expect(await h.notices(DESK)).toEqual([crashNotice, cleared]);
  await shutDown(h, state);
  expect((await loaded(path)).restored).toEqual([]);
});

test("a host-agent restart neither repeats a crash nor loses one still held back", async () => {
  for (const pushed of [true, false]) {
    const path = await statePath();
    const first = await loaded(path);
    const before = harness({
      state: first,
      idle: pushed ? null : 30_000,
      awaySec: 120,
    });
    before.feed(running, crash, without);
    expect(await before.notices()).toEqual(pushed ? [crashNotice] : []);
    await shutDown(before, first);

    const after = harness({
      state: await loaded(path),
      idle: 30_000,
      awaySec: 120,
      sessions: [meta("s2", "Refactor")],
    });
    after.setIdle(120_000);
    // The restore grace passes too: the session never comes back.
    after.scheduler.fire();
    after.feed(without);
    expect(await after.notices()).toEqual(pushed ? [] : [crashNotice]);
  }
});

test("a crash nobody was away for is forgotten after a day", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(running, crash, without);
  try {
    setSystemTime(new Date(Date.now() + 25 * HOUR));
    h.feed(without);
    h.setIdle(120_000);
    h.scheduler.fire();
    expect(await h.notices()).toEqual([]);
  } finally {
    setSystemTime();
  }
});

const system = (kind: string, text: string): ClientMessage => ({
  ...reply,
  msgId: `${kind}-1`,
  role: "system",
  kind,
  text,
});

test("what omp says stopped the session names its idle notice, also with a job result after it; a warning does not", async () => {
  const stopped = harness();
  stopped.feed(
    running,
    reply,
    system("omp-error", "Cost cap of $5 reached"),
    system("async-result", "Background job completed"),
    // omp writes the finished reply's row again.
    reply,
    settledIdle,
  );
  expect(await stopped.notices()).toEqual([
    {
      ...idleNotice,
      detail: "Cost cap of $5 reached",
      failed: true,
      cause: "omp",
    },
  ]);
  // Answered like any other idle wait.
  stopped.feed(running);
  expect((await stopped.notices()).at(-1)).toEqual(cleared);

  const warned = harness();
  warned.feed(
    running,
    reply,
    system("omp-warning", "Low disk space"),
    settledIdle,
  );
  expect(await warned.notices()).toEqual([idleNotice]);
});

test("a reply cut off at the output limit says so without calling the turn failed, and the next reply does not", async () => {
  const h = harness();
  h.feed(running, reply, system("reply-cut", "Output limit"), settledIdle);
  const cut = { ...idleNotice, detail: "Reply cut off: All tests pass." };
  expect(await h.notices()).toEqual([cut]);
  h.feed(running, { ...reply, msgId: "a2" }, settledIdle);
  expect(await h.notices()).toEqual([cut, idleNotice]);
});

const deskNotice: NotifyNotice = {
  ...questionNotice,
  detail: "At the desk: Sign in to GitHub",
  cause: "desk",
};
const deskWaiting = (streaming: boolean): ClientMessage => ({
  ...running,
  streaming,
  deskWait: "Sign in to GitHub",
});

test("a dialog only the desk shows is pushed once and cleared when it closes, not by the frames that carry it nor by the run around it", async () => {
  const h = harness();
  h.feed(
    deskWaiting(false),
    deskWaiting(true),
    { ...reply, msgId: "a2" },
    settledIdle,
  );
  expect(await h.notices()).toEqual([deskNotice]);
  h.feed({ ...running, streaming: false });
  h.scheduler.fire();
  expect(await h.notices()).toEqual([deskNotice, cleared]);
});

test("a desk dialog that a bridge reconnect drops for a moment is neither cleared nor pushed again", async () => {
  const h = harness();
  h.feed(deskWaiting(true));
  expect(await h.notices()).toEqual([deskNotice]);
  // The state is sent without it, more than once, until the bridge is back.
  h.feed(running, running);
  expect(h.scheduler.delays()).toEqual([10_000]);
  expect(await h.notices()).toEqual([deskNotice]);
  h.feed(deskWaiting(true));
  expect(h.scheduler.delays()).toEqual([]);
  expect(await h.notices()).toEqual([deskNotice]);

  // Another dialog in its place is news at once, and outlives the first's grace.
  h.feed(running, { ...running, deskWait: "Confirm the delete" });
  h.scheduler.fire();
  expect(await h.notices()).toEqual([
    deskNotice,
    { ...deskNotice, detail: "At the desk: Confirm the delete" },
  ]);
});

test("a desk dialog closed before the user was away is not pushed in its grace, and the run ending then is", async () => {
  const h = harness({ idle: 30_000, awaySec: 120 });
  h.feed(deskWaiting(true), running);
  await h.policy.set(20);
  expect(await h.notices()).toEqual([]);
  h.feed(reply, settledIdle);
  h.scheduler.fire();
  expect(await h.notices()).toEqual([idleNotice]);
});

test("a desk dialog waits behind an open question, and takes its place once that is answered", async () => {
  const h = harness();
  h.feed(running, question, deskWaiting(true));
  expect(await h.notices()).toEqual([questionNotice]);
  h.feed(questionEnded);
  expect(await h.notices()).toEqual([questionNotice, deskNotice]);
});

test("a desk dialog pushed before a restart is not pushed again when stated anew, and is cleared if it never is", async () => {
  for (const open of [true, false]) {
    const path = await statePath();
    const first = await loaded(path);
    const before = harness({ state: first });
    before.feed(deskWaiting(true));
    expect(await before.notices()).toEqual([deskNotice]);
    await shutDown(before, first);

    const after = harness({ state: await loaded(path) });
    after.feed(running);
    if (open) after.feed(deskWaiting(true));
    after.scheduler.fire();
    expect(await after.notices()).toEqual(open ? [] : [cleared]);
  }
});

/** One host-agent run fed `frames`, then the state the next one loads. */
async function previousRun(
  path: string,
  frames: ClientMessage[],
): Promise<NotifyNotice[]> {
  const state = await loaded(path);
  const run = harness({ state });
  run.feed(...frames);
  const notices = await run.notices();
  await shutDown(run, state);
  return notices;
}

test("a run that ends while the host-agent restarts is pushed by the next one, once", async () => {
  const path = await statePath();
  expect(await previousRun(path, [running])).toEqual([]);

  const at = Date.now() - 1_000;
  const snapshot: ClientMessage[] = [
    { ...running, streaming: false },
    { ...reply, at },
    { ...settledIdle, at, restored: true },
  ];
  expect(await previousRun(path, [...snapshot, ...snapshot])).toEqual([
    idleNotice,
  ]);
  // A third run is told of the same wait, which the second one pushed.
  expect(await previousRun(path, snapshot)).toEqual([]);
});

test("a wait the previous run saw is not pushed again, also when the run after it ended with no reply", async () => {
  const at = Date.now() - 1_000;
  const restated: ClientMessage[] = [
    { ...running, streaming: false },
    { ...reply, at },
    { ...settledIdle, at, restored: true },
  ];
  for (const later of [[], [running]]) {
    const path = await statePath();
    expect(
      await previousRun(path, [running, reply, { ...settledIdle, at }]),
    ).toEqual([idleNotice]);
    const next = later.length === 0 ? [] : [cleared];
    expect(await previousRun(path, later)).toEqual(next);
    expect(await previousRun(path, restated)).toEqual([]);
  }
});
