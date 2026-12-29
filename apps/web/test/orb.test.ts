import { expect, test } from "bun:test";
import type {
  AgentRow,
  InteractionFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { sessionActivity, sessionOrb } from "../src/core/session-activity";
import { AppStore } from "../src/core/store";
import { buildTranscript } from "../src/core/transcript";

const state = (
  over: Partial<Extract<UplinkFrame, { t: "state" }>> = {},
): UplinkFrame => ({
  t: "state",
  sessionId: "x",
  model: "m",
  streaming: true,
  title: "T",
  ...over,
});
const TURN = state();
const REST = state({ streaming: false });

const tool = (
  name: string,
  over: Partial<Extract<UplinkFrame, { t: "tool" }>> = {},
): UplinkFrame => ({
  t: "tool",
  sessionId: "x",
  phase: "start",
  callId: `call-${name}`,
  name,
  status: "running",
  preview: "",
  ...over,
});
const msg = (
  role: string,
  over: Partial<Extract<UplinkFrame, { t: "msg" }>> = {},
): UplinkFrame => ({
  t: "msg",
  sessionId: "x",
  phase: "start",
  msgId: `msg-${role}`,
  role,
  text: "hi",
  ...over,
});
const jobs = (...types: string[]): UplinkFrame => ({
  t: "jobs",
  sessionId: "x",
  recent: 0,
  running: types.map((type) => ({
    id: type,
    type,
    label: type,
    status: "running",
    startMs: 0,
  })),
});
const agents = (status: string): UplinkFrame => {
  const row = (id: string, kind: "main" | "sub", of: string): AgentRow => ({
    id,
    name: id,
    kind,
    status: of,
    createdAt: 0,
    lastActivity: 0,
    hasTranscript: true,
  });
  return {
    t: "agents",
    sessionId: "x",
    agents: [row("Main", "main", "running"), row("Scout", "sub", status)],
  };
};
const APPROVAL: InteractionFrame = {
  t: "interaction",
  sessionId: "x",
  id: "a",
  payload: { kind: "approval", tool: "bash", choices: ["Approve", "Deny"] },
};
const QUESTION: InteractionFrame = {
  t: "interaction",
  sessionId: "x",
  id: "q",
  payload: { kind: "ask", questions: [{ question: "Which?", options: [] }] },
};

const doing = (frames: UplinkFrame[], pending: InteractionFrame[] = []) =>
  sessionActivity(buildTranscript(frames), pending);

test("what waits on the user outranks the turn, an approval first", () => {
  const working = [TURN, tool("bash")];
  expect(doing(working, [APPROVAL])).toBe("approval");
  expect(doing(working, [QUESTION])).toBe("question");
  expect(doing(working, [QUESTION, APPROVAL])).toBe("approval");
  expect(doing([state({ deskWait: "sign in" }), tool("bash")])).toBe(
    "question",
  );
  // A host that sends an open `ask` as a card.
  expect(doing([TURN, tool("ask")])).toBe("question");
});

test("a wait to retry is a pause until the new reply streams, its reasoning too", () => {
  const retrying = state({ busy: "retrying" });
  expect(doing([state({ busy: "retrying", streaming: false })])).toBe("paused");
  expect(doing([retrying])).toBe("paused");
  expect(doing([retrying, msg("thinking")])).toBe("thinking");
  expect(doing([retrying, msg("assistant")])).toBe("composing");
});

test("a compaction is work", () => {
  expect(doing([state({ busy: "compacting", streaming: false })])).toBe(
    "thinking",
  );
});

test("the newest call still open says what it does; `wait` waits", () => {
  expect(doing([TURN, tool("bash")])).toBe("running");
  expect(doing([TURN, tool("read")])).toBe("searching");
  expect(doing([TURN, tool("bash"), tool("edit")])).toBe("composing");
  expect(doing([TURN, tool("bash"), tool("edit", { phase: "end" })])).toBe(
    "running",
  );
  expect(doing([TURN, tool("wait"), jobs("task", "bash")])).toBe("waiting");
  // Its own work counts, not that of the subagents it started.
  expect(doing([TURN, tool("bash"), agents("running")])).toBe("running");
  expect(doing([TURN, agents("running"), jobs("task")])).toBe("thinking");
});

test("a call is over once it returned, though its background job runs on", () => {
  const left = tool("bash", { phase: "end", status: "running" });
  const late = tool("bash", { phase: "update", status: "running" });
  expect(doing([TURN, tool("bash"), left, jobs("bash")])).toBe("thinking");
  expect(doing([TURN, tool("bash"), left, late, jobs("bash")])).toBe(
    "thinking",
  );
});

test("reply text is writing, reasoning is not", () => {
  expect(doing([TURN])).toBe("thinking");
  expect(doing([TURN, msg("thinking")])).toBe("thinking");
  expect(doing([TURN, msg("assistant")])).toBe("composing");
  expect(doing([TURN, msg("assistant", { phase: "end" })])).toBe("thinking");
});

test("between turns a session waits for its subagents, and rests beside a background shell", () => {
  expect(doing([REST, jobs("task")])).toBe("waiting");
  expect(doing([REST, agents("running")])).toBe("waiting");
  expect(doing([REST, agents("idle"), jobs("bash", "eval")])).toBe("idle");
  // A call that never ended says nothing once the turn is over.
  expect(doing([tool("bash"), REST])).toBe("idle");
});

test("a session at rest, ended or unheard of shows no orb", () => {
  const orb = (frames: UplinkFrame[]) =>
    sessionOrb(buildTranscript(frames), []);
  expect(orb([REST, jobs("bash")])).toBeNull();
  expect(orb([TURN, jobs("task"), { t: "bye", sessionId: "x" }])).toBeNull();
  expect(sessionOrb(undefined, [])).toBeNull();
  expect(orb([TURN])).toBe("thinking");
});

test("the flag of a finished turn hides no new turn; the flag of an approval at the desk shows", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [
      {
        id: "x",
        cwd: "/w",
        project: "w",
        model: "m",
        title: "T",
        pid: 1,
        startedAt: 0,
      },
    ],
  });
  const orb = () =>
    sessionOrb(
      store.transcriptFor("x"),
      store.pendingInteractions("x"),
      store.needsDeskApproval("x"),
    );
  store.applyFrame("m1", TURN);
  // The flag lands while the session already works on.
  store.applyFrame("m1", { t: "attention", sessionId: "x", reason: "idle" });
  expect(store.needsAttention("x")).toBe(true);
  expect(orb()).toBe("thinking");

  store.applyFrame("m1", tool("bash"));
  store.applyFrame("m1", {
    t: "attention",
    sessionId: "x",
    reason: "approval",
  });
  expect(orb()).toBe("approval");
  store.applyFrame("m1", tool("bash", { phase: "end", status: "done" }));
  expect(orb()).toBe("thinking");
});
