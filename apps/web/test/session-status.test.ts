import { expect, test } from "bun:test";
import {
  type AgentRow,
  OMP_ERROR_KIND,
  type SessionMeta,
  type UplinkFrame,
} from "@omp-remote/protocol";
import { RECENT_ENDED_KEY, RecentlyEnded } from "../src/core/recent-ended";
import { sessionOrb, sessionPulseFor } from "../src/core/session-activity";
import { AppStore } from "../src/core/store";
import { buildTranscript } from "../src/core/transcript";
import {
  CHANGE_EXPIRES_MS,
  PendingChanges,
} from "../src/ui/conversation/pending-changes";
import {
  WorkTiles,
  agentStatusText,
  workOutcome,
} from "../src/ui/conversation/running-work";
import {
  agentActivityText,
  retryText,
  sessionRowText,
  sessionStatusText,
} from "../src/ui/session-status";
import { type RowView, railView } from "../src/ui/shell/tree-view";
import { ManualClock } from "./fixtures/manual-clock";

const NOW = new Date(2026, 11, 24, 14, 0).getTime();
const HALF_PAST = new Date(2026, 11, 24, 14, 30).getTime();

const state = (
  extra: Partial<Extract<UplinkFrame, { t: "state" }>>,
): UplinkFrame => ({
  t: "state",
  sessionId: "s1",
  model: "m",
  streaming: true,
  title: "T",
  ...extra,
});
const meta = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: "s1",
  cwd: "/work/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 10,
  startedAt: 0,
  ...over,
});

test("a wait to retry says on what and until when, with the day once it is not today, and only Retrying… when it is short or unknown", () => {
  const text = (
    until?: number,
    reason: string | undefined = "Usage limit reached",
  ) => retryText(reason, until, "iso", NOW);
  expect(text(HALF_PAST)).toBe("Usage limit reached, retries 14:30");
  expect(text(new Date(2026, 11, 26, 9, 5).getTime())).toBe(
    "Usage limit reached, retries 2026-12-26 09:05",
  );
  expect(text(HALF_PAST, "")).toBe("Retries 14:30");
  expect(text(NOW + 59_000)).toBe("Retrying…");
  expect(text(undefined)).toBe("Retrying…");
});

test("a session's line and row: dialled again first, then the desk's dialog, then what omp does", () => {
  const retrying = {
    busy: "retrying" as const,
    busyReason: "Usage limit reached",
    busyUntil: HALF_PAST,
  };
  const transcript = buildTranscript([
    state({ ...retrying, deskWait: "sign in to GitHub" }),
  ]);
  const line = (session: Partial<SessionMeta>, of = transcript) =>
    sessionStatusText(meta(session), of, "iso", NOW);
  expect(line({ relinking: true })).toBe("Reconnecting to the session…");
  expect(line({})).toBe("Waiting at the desk: sign in to GitHub");
  const waiting = buildTranscript([state(retrying)]);
  expect(line({}, waiting)).toBe("Usage limit reached, retries 14:30");
  expect(sessionRowText(meta(), waiting, "iso", NOW)).toBe("Retries 14:30");
  expect(line({}, buildTranscript([state({})]))).toBeUndefined();
});

/** The rail's one live row, or its one ended row, as the store has them. */
function railRow(store: AppStore, now = NOW): RowView {
  const [machine] = railView(
    {
      tree: store.tree(),
      connecting: false,
      selectedId: undefined,
      sessionPulse: (id) =>
        sessionPulseFor(store.transcriptFor(id), false, false),
      orbState: (id) => sessionOrb(store.transcriptFor(id), []),
      sessionNote: (session) =>
        sessionRowText(session, store.transcriptFor(session.id), "iso", now),
    },
    "",
    new Set(),
    now,
  ).machines;
  const row = machine?.projects[0]?.rows[0] ?? machine?.ended[0];
  if (row === undefined) throw new Error("no row");
  return row;
}

test("a row waits in amber with a question while only the desk can answer, and shows nothing old while its session is dialled again or its machine is off", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", { t: "sessions", sessions: [meta()] });
  store.applyFrame("m1", state({}));
  expect(railRow(store)).toMatchObject({
    pulse: null,
    orb: "thinking",
    orbSaid: false,
  });
  store.applyFrame("m1", state({ deskWait: "sign in" }));
  expect(railRow(store)).toMatchObject({
    pulse: "desk",
    orb: "question",
    orbSaid: true,
    status: "Waiting at the desk",
    statusInline: true,
  });
  store.applyFrame("m1", state({}));
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [meta({ relinking: true })],
  });
  expect(railRow(store)).toMatchObject({
    pulse: null,
    orb: null,
    status: "Reconnecting…",
  });
  store.applyFrame("m1", { t: "sessions", sessions: [meta()] });
  expect(railRow(store).orb).toBe("thinking");
  store.setMachineList([]);
  expect(railRow(store)).toMatchObject({ orb: null, status: "Offline" });
});

test("an error of omp's own is what a session rests on; a session whose omp died reads as cut off, after a reload too", () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  const open = () => {
    const store = new AppStore(
      () => NOW,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new RecentlyEnded(storage, () => NOW),
    );
    store.setMachineList(["m1"]);
    return store;
  };
  const store = open();
  store.applyFrame("m1", { t: "sessions", sessions: [meta()] });
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: "e1",
    role: "system",
    kind: OMP_ERROR_KIND,
    text: "Cost cap reached.",
  });
  store.applyFrame("m1", state({ streaming: false }));
  expect(railRow(store).pulse).toBe("error");

  store.applyFrame("m1", { t: "bye", sessionId: "s1", unexpected: true });
  store.applyFrame("m1", { t: "sessions", sessions: [] });
  expect(railRow(store)).toMatchObject({ status: "Cut off", unexpected: true });
  expect(items.has(RECENT_ENDED_KEY)).toBe(true);

  const reloaded = open();
  reloaded.applyFrame("m1", { t: "sessions", sessions: [] });
  expect(railRow(reloaded)).toMatchObject({ status: "Cut off" });
  reloaded.select("s1");
  expect(reloaded.transcriptFor("s1")?.unexpected).toBe(true);
});

const agent = (over: Partial<AgentRow>): AgentRow => ({
  id: "a1",
  name: "Scout",
  kind: "sub",
  status: "running",
  createdAt: 0,
  lastActivity: 0,
  hasTranscript: true,
  ...over,
});

test("a subagent whose last run failed or was stopped says so, idle or parked, and one that waits says until when", () => {
  expect(agentStatusText(agent({ status: "idle" }))).toBe("Done");
  expect(agentStatusText(agent({ status: "idle", outcome: "failed" }))).toBe(
    "Failed",
  );
  expect(agentStatusText(agent({ status: "parked", outcome: "aborted" }))).toBe(
    "Stopped",
  );
  const waits = agent({
    activity: "read: a.ts",
    retryReason: "Usage limit reached",
    retryUntil: HALF_PAST,
  });
  expect(agentActivityText(waits, "iso", NOW)).toBe(
    "Usage limit reached, retries 14:30",
  );
  expect(agentActivityText({ ...waits, status: "idle" }, "iso", NOW)).toBe(
    undefined,
  );
});

test("a finished tile ends as its host says, also when that comes a frame later", () => {
  const jobs = (
    ended: { id: string; status: string }[],
    agents: AgentRow[] = [],
  ) =>
    buildTranscript([
      { t: "jobs", sessionId: "s1", running: [], recent: 1, ended },
      { t: "agents", sessionId: "s1", agents },
    ]);
  const outcome = (key: string, of: ReturnType<typeof jobs>) =>
    workOutcome(key, of, new Set(["asked", "b2"]));
  const ended = jobs(
    [
      { id: "b1", status: "failed" },
      { id: "b2", status: "completed" },
      { id: "b3", status: "cancelled" },
    ],
    [
      agent({ id: "x", status: "idle", outcome: "failed" }),
      agent({ id: "y", status: "parked", outcome: "aborted" }),
    ],
  );
  expect(
    [
      "job:b1",
      "job:b2",
      "job:b3",
      "job:asked",
      "job:b9",
      "agent:x",
      "agent:y",
    ].map((key) => outcome(key, ended)),
  ).toEqual([
    "failed",
    "done",
    "stopped",
    "stopped",
    "done",
    "failed",
    "stopped",
  ]);

  const tiles = new WorkTiles();
  const job = { key: "job:b1", label: "bun test", type: "bash", startMs: 0 };
  tiles.update([job], 0);
  expect(
    tiles.update([], 100, (key) => outcome(key, jobs([])))[0]?.finished,
  ).toEqual({ outcome: "done", at: 100 });
  expect(
    tiles.update([], 300, (key) => outcome(key, ended))[0]?.finished,
  ).toEqual({ outcome: "failed", at: 100 });
});

test("a compaction the session is still at never reads as lost, however long it takes; one it never began does", () => {
  const clock = new ManualClock();
  const expired: string[] = [];
  const changes = new PendingChanges(
    () => {},
    (_kind, label) => expired.push(label),
    clock.schedule,
  );
  let compacting = true;
  changes.start(
    "compact",
    "Compacting context…",
    () => !compacting,
    () => compacting,
  );
  clock.advance(5 * CHANGE_EXPIRES_MS);
  expect(changes.label("compact")).toBe("Compacting context…");
  compacting = false;
  changes.check();
  expect(changes.label("compact")).toBeUndefined();
  clock.advance(5 * CHANGE_EXPIRES_MS);
  expect(expired).toEqual([]);

  changes.start("compact", "Compacting context…", () => false);
  clock.advance(CHANGE_EXPIRES_MS);
  expect(expired).toEqual(["Compacting context…"]);
});
