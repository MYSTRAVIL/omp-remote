import { expect, test } from "bun:test";
import type {
  SealedFrame,
  SessionMeta,
  SessionsFrame,
} from "@omp-remote/protocol";
import { AppStore } from "../src/core/store";
import { hostRowKey, olderRows } from "../src/core/transcript";

const session: SessionMeta = {
  id: "s1",
  cwd: "/work/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 10,
  startedAt: 0,
};
const list = (...metas: SessionMeta[]): SessionsFrame => ({
  t: "sessions",
  sessions: metas,
});

const tool = (n: number, at = n * 60_000) => ({
  t: "tool" as const,
  sessionId: "s1",
  phase: "end" as const,
  callId: `r${n}`,
  name: "bash",
  status: "done",
  preview: `out ${n}`,
  at,
});
/** Row `n` of a session: every tenth is the user's, every third a tool call,
 *  the rest replies. */
function row(
  n: number,
  over: { at?: number; clientId?: string; text?: string } = {},
) {
  const at = over.at ?? n * 60_000;
  if (n % 10 !== 0 && n % 3 === 0) return tool(n, at);
  return {
    t: "msg" as const,
    sessionId: "s1",
    phase: "end" as const,
    msgId: `r${n}`,
    role: n % 10 === 0 ? "user" : "assistant",
    text: over.text ?? `row ${n}`,
    at,
    ...(over.clientId === undefined ? {} : { clientId: over.clientId }),
  };
}
const rows = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

/** `content` as one window, `older` rows from r0 on kept before it. */
function windowOf(
  content: SealedFrame[],
  { older = 0, settles = true } = {},
): SealedFrame[] {
  const bracket = { t: "transcriptWindow" as const, sessionId: "s1" };
  const trimmed: SealedFrame = {
    t: "transcriptTrimmed",
    sessionId: "s1",
    older,
    oldest: "m:r0",
  };
  return [
    { ...bracket, phase: "start" },
    ...(older > 0 ? [trimmed] : []),
    ...content,
    {
      ...bracket,
      phase: "end",
      ...(settles ? { settles: true as const } : {}),
    },
  ];
}
/** The window of a host that keeps r0 to r`to` and sends them from r`from`. */
const span = (from: number, to: number) =>
  windowOf(rows(from, to), { older: from });

function phone() {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  let syncs = 0;
  const send = (...frames: SealedFrame[]): void => {
    for (const frame of frames) store.applyFrame("m1", frame);
  };
  /** The link is new, and `live` comes before the host answers its sync. */
  const relink = (...live: SealedFrame[]): void => {
    store.awaitSnapshots();
    store.restartTransfers();
    syncs += 1;
    store.noteSync("m1", `sync-${syncs}`);
    send(...live);
  };
  /** The replay answering the last sync, with `content` in it. */
  const replay = (
    content: SealedFrame[],
    { queued = [] as string[], features = ["windows"] } = {},
  ): void =>
    send({ t: "replayStart", features }, list(session), ...content, {
      t: "replayEnd",
      syncId: `sync-${syncs}`,
      queued,
    });
  relink();
  return { store, send, relink, replay };
}

const ids = (store: AppStore): string[] =>
  (store.transcriptFor("s1")?.entries ?? []).map((e) =>
    e.kind === "message" ? e.msgId : e.callId,
  );
const range = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `r${from + i}`);
function transcript(store: AppStore) {
  const state = store.transcriptFor("s1");
  if (state === undefined) throw new Error("no transcript");
  return state;
}
/** What the bubble of prompt `clientId` says of it. */
function bubble(store: AppStore, clientId: string): string {
  const e = transcript(store).entries.find(
    (x) => x.kind === "message" && x.clientId === clientId,
  );
  if (e?.kind !== "message") return "gone";
  if (e.failed) return "not delivered";
  return e.pending ? "waiting" : "taken in";
}

/** Load earlier until the host has no more, as a reader would. */
function pageAll(store: AppStore): void {
  for (;;) {
    const before = store.claimTranscriptFetch("s1");
    if (before === undefined) return;
    const end = Number(before.replace(/^\D+/, ""));
    const start = Math.max(0, end - 100);
    store.applyFrame("m1", {
      t: "transcriptPage",
      sessionId: "s1",
      before,
      frames: rows(start, end - 1),
      older: start,
    });
  }
}

test("rows made while the phone was away are not a silent hole: Load earlier brings them", () => {
  const { store, relink, replay } = phone();
  replay(span(0, 59));
  relink();
  replay(span(160, 259));
  expect(ids(store)).toEqual(range(160, 259));
  expect(olderRows(transcript(store))).toBe("more");
  pageAll(store);
  expect(ids(store)).toEqual(range(0, 259));
});

test("a window that starts at a row held keeps the rows above it; one with nothing left out is all there is", () => {
  const { store, relink, replay } = phone();
  replay(span(0, 59));
  relink();
  replay(span(50, 149));
  expect(ids(store)).toEqual(range(0, 149));
  relink();
  replay(windowOf(rows(200, 210)));
  expect(ids(store)).toEqual(range(200, 210));
  expect(olderRows(transcript(store))).toBeUndefined();
});

test("a row that came live before the replay does not hide the hole behind it", () => {
  const { store, relink, replay } = phone();
  replay(span(0, 59));
  // Two links that gave out before their replay, each after a live row.
  relink(row(200));
  relink(row(220));
  relink();
  replay(span(200, 299));
  expect(ids(store)).toEqual(range(200, 299));
  pageAll(store);
  expect(ids(store)).toEqual(range(0, 299));
});

test("the order is the host's, whatever the times say, and a row it no longer has goes", () => {
  const { store, send, relink, replay } = phone();
  replay(windowOf([row(1), row(2), row(3), row(4), row(5)]));
  // Parallel calls carry their result's time, a prompt when it was queued.
  const kept = [
    row(1),
    row(10, { at: 1 }),
    row(3, { at: 900 * 60_000 }),
    row(6, { at: 800 * 60_000 }),
    row(2),
    row(5, { at: 2 }),
  ];
  relink();
  replay(windowOf(kept));
  expect(ids(store)).toEqual(["r1", "r10", "r3", "r6", "r2", "r5"]);
  // Read from the room again, outside a replay.
  send(...windowOf([...kept.slice(0, 4), row(7)]));
  expect(ids(store)).toEqual(["r1", "r10", "r3", "r6", "r7"]);
  // What comes after it is live again, last whatever its time.
  send(row(20, { at: 3 }));
  expect(ids(store).at(-1)).toBe("r20");
});

test("a window changes nothing before its end, and nothing at all when cut short or empty", () => {
  const { store, send, relink, replay } = phone();
  replay(span(0, 5));
  const cut = span(100, 199).slice(0, -1);
  send(...cut);
  expect(ids(store)).toEqual(range(0, 5));
  // The link went; the next replay is cut as well, and starts anew.
  relink();
  send({ t: "replayStart" }, list(session), ...cut);
  replay(span(3, 8));
  expect(ids(store)).toEqual(range(0, 8));
  send(...windowOf([]));
  expect(ids(store)).toEqual(range(0, 8));
  send(...cut, { t: "bye", sessionId: "s1" });
  expect(ids(store)).toEqual(range(0, 8));
});

test("a window takes nothing only this phone holds, and a page on its way cannot land in a hole", () => {
  const { store, send, replay } = phone();
  replay(span(20, 59));
  send({
    t: "controlError",
    sessionId: "s1",
    action: "compact",
    code: "control-failed",
    message: "Compaction failed.",
  });
  store.addPendingPrompt("s1", "lost", "followUp", "c1");
  store.failPrompt("c1");
  store.addPendingPrompt("s1", "still going", "followUp", "c2");
  expect(store.claimTranscriptFetch("s1")).toBe("m:r20");
  // The agent read its room again: no link was lost, the page is out.
  send(...span(160, 259), {
    t: "transcriptPage",
    sessionId: "s1",
    before: "m:r20",
    frames: [row(18), row(19)],
    older: 18,
  });
  const texts = transcript(store)
    .entries.slice(100)
    .map((e) => e.kind === "message" && e.text);
  expect(ids(store).slice(0, 100)).toEqual(range(160, 259));
  expect(texts).toEqual(["Compaction failed.", "lost", "still going"]);

  // Where the row it was below stays, so does it; what waits is last.
  send(...span(200, 299));
  send({
    t: "controlError",
    sessionId: "s1",
    action: "compact",
    code: "control-failed",
    message: "Again.",
  });
  send(...span(250, 310));
  const all = transcript(store).entries;
  expect(all.at(-1)).toMatchObject({ text: "still going" });
  const again = all.findIndex(
    (e) => e.kind === "message" && e.text === "Again.",
  );
  expect(all[again - 1]).toMatchObject({ msgId: "r299" });
  expect(all[again + 1]).toMatchObject({ msgId: "r300" });
});

test("a prompt omp took in while the phone was away lands where omp has it, and an older one with the same words is not it", () => {
  const { store, relink, replay } = phone();
  replay(span(50, 59));
  store.addPendingPrompt("s1", "continue", "followUp", "c1");
  relink();
  replay(
    windowOf([...rows(38, 39), row(40, { text: "continue" }), ...rows(41, 59)]),
    { queued: ["c1"] },
  );
  expect(bubble(store, "c1")).toBe("waiting");
  relink();
  replay(
    windowOf([...rows(55, 69), row(70, { clientId: "c1" }), ...rows(71, 80)], {
      older: 55,
    }),
  );
  expect(bubble(store, "c1")).toBe("taken in");
  expect(ids(store)).toEqual(range(38, 80));
});

test("a call that ran when the link went does not run on forever above the window", () => {
  const { store, send, relink, replay } = phone();
  replay(span(0, 8));
  send({ ...tool(9), phase: "start", status: "running" });
  send(...rows(10, 60));
  relink();
  replay(span(50, 149));
  expect(ids(store)).toEqual(range(10, 149));
  pageAll(store);
  expect(ids(store)).toEqual(range(0, 149));
  expect(transcript(store).entries[9]).toMatchObject({ done: true });
});

test("a reply that moved below a prompt while the phone was away does not hide that prompt", () => {
  const { store, send, relink, replay } = phone();
  replay(span(0, 7));
  send({ ...row(11), phase: "start", text: "row" } as SealedFrame);
  relink();
  // r8 to r10 came in while it streamed, and it went on below them.
  replay(span(11, 110));
  expect(ids(store)).toEqual(range(11, 110));
  pageAll(store);
  expect(ids(store)).toEqual(range(0, 110));
});

test("rows from before the last /clear stay gone when a restarted agent reads them again", () => {
  const { store, send, replay } = phone();
  replay(span(0, 9));
  send({ t: "transcriptCleared", sessionId: "s1", at: 9 * 60_000 }, row(11));
  // It hears of the clear only once the session's bridge is back.
  const image = {
    t: "mediaInit" as const,
    sessionId: "s1",
    mediaId: "i",
    anchor: { kind: "tool" as const, callId: "r9" },
    mimeType: "image/png",
    size: 1,
    totalChunks: 1,
    deferred: true as const,
  };
  send(...windowOf([...rows(5, 9), row(11), row(12), image], { older: 5 }));
  expect(ids(store)).toEqual(["r11", "r12"]);
  expect(olderRows(transcript(store))).toBeUndefined();
});

test("an old message in a window does not end the session's wait", () => {
  const { store, send, replay } = phone();
  replay(span(0, 20));
  send({
    t: "attention",
    sessionId: "s1",
    reason: "idle",
    at: 21 * 60_000,
  });
  expect(store.needsAttention("s1")).toBe(true);
  send(...span(5, 20));
  expect(store.needsAttention("s1")).toBe(true);
});

test("a prompt is not called undelivered by an agent that has not read its session yet", () => {
  const { store, send, relink, replay } = phone();
  replay(span(0, 9));
  for (const id of ["took", "queued", "lost"])
    store.addPendingPrompt("s1", id, "followUp", id);
  relink();
  replay([]);
  const said = () => ["took", "queued", "lost"].map((id) => bubble(store, id));
  expect(said()).toEqual(["waiting", "waiting", "waiting"]);
  // Read, but the session's bridge has not said yet what omp has queued.
  send(...windowOf(rows(0, 9), { settles: false }));
  expect(said()).toEqual(["waiting", "waiting", "waiting"]);
  send({ t: "promptsQueued", sessionId: "s1", clientIds: ["queued"] });
  send(...windowOf([...rows(0, 9), row(10, { clientId: "took" })]));
  expect(said()).toEqual(["taken in", "waiting", "not delivered"]);

  // Another phone's replay carries the window: its end settles, by its queue.
  const other = phone();
  other.replay([]);
  other.store.addPendingPrompt("s1", "a", "followUp", "a");
  other.store.addPendingPrompt("s1", "b", "followUp", "b");
  other.relink();
  other.replay([]);
  other.send(
    { t: "replayStart", features: ["windows"] },
    list(session),
    ...span(0, 9),
  );
  expect(bubble(other.store, "a")).toBe("waiting");
  other.send({ t: "replayEnd", queued: ["b"] });
  expect(bubble(other.store, "a")).toBe("not delivered");
  expect(bubble(other.store, "b")).toBe("waiting");
});

test("an agent that names no windows settles a prompt at the end of its replay", () => {
  const { store, relink, replay } = phone();
  replay(rows(0, 9), { features: [] });
  store.addPendingPrompt("s1", "lost", "followUp", "lost");
  relink();
  replay(rows(0, 9), { features: [] });
  expect(bubble(store, "lost")).toBe("not delivered");
});

test("a held prompt stops waiting when its session ends, and the next replay judges it when its agent went away", () => {
  const held = () => {
    const it = phone();
    it.replay(span(0, 9));
    it.store.addPendingPrompt("s1", "p", "followUp", "p");
    it.relink();
    it.replay([]);
    expect(bubble(it.store, "p")).toBe("waiting");
    return it;
  };
  const ended = held();
  ended.send({ t: "bye", sessionId: "s1" });
  expect(bubble(ended.store, "p")).toBe("not delivered");

  const away = held();
  away.store.setMachineList([]);
  away.store.setMachineList(["m1"]);
  // Not by what comes before it has answered this phone again.
  away.send(list(session), ...span(0, 9));
  expect(bubble(away.store, "p")).toBe("waiting");
  away.relink();
  away.replay(span(0, 9));
  expect(bubble(away.store, "p")).toBe("not delivered");
});

test("a session its agent has not read yet is not known to be empty", () => {
  const { store, send, replay } = phone();
  replay([]);
  expect(store.transcriptKnown("s1")).toBe(false);
  send(...windowOf([]));
  expect(store.transcriptKnown("s1")).toBe(true);
});

test("an image of a row that Load earlier brought back loads, and holds up no other", () => {
  const { store, send, replay } = phone();
  replay(span(160, 259));
  const image = (n: number, deferred: boolean) => ({
    t: "mediaInit" as const,
    sessionId: "s1",
    mediaId: `i${n}`,
    anchor: { kind: "message" as const, msgId: `r${n}` },
    mimeType: "image/png",
    size: 1,
    totalChunks: 1,
    ...(deferred ? { deferred: true as const } : {}),
  });
  const before = store.claimTranscriptFetch("s1");
  if (before === undefined) throw new Error("nothing older");
  send({
    t: "transcriptPage",
    sessionId: "s1",
    before,
    frames: [...rows(60, 159), image(61, true), image(62, true)],
    older: 60,
  });
  for (const n of [61, 62]) {
    expect(store.claimMediaFetch("s1", `i${n}`)).toBe(true);
    send(image(n, false), {
      t: "mediaChunk",
      sessionId: "s1",
      mediaId: `i${n}`,
      index: 0,
      data: "AA==",
    });
  }
  // A window that keeps them keeps what they loaded.
  send(...span(160, 260));
  const media = transcript(store).entries.flatMap((e) => e.media ?? []);
  expect(media.map((m) => m.status)).toEqual(["ready", "ready"]);
  expect(
    transcript(store).entries.filter((e) => hostRowKey(e) === undefined),
  ).toEqual([]);
});

test("a call older than the rows held that ends now draws no card at the bottom", () => {
  const { store, send, replay } = phone();
  replay(span(160, 259));
  const image = {
    t: "mediaInit" as const,
    sessionId: "s1",
    mediaId: "i",
    anchor: { kind: "tool" as const, callId: "r9" },
    mimeType: "image/png",
    size: 1,
    totalChunks: 1,
    deferred: true as const,
  };
  send({ ...tool(9), phase: "update", status: "running" }, tool(9), image);
  expect(ids(store)).toEqual(range(160, 259));
  // Asked for a page, the phone still does not hold it.
  expect(store.claimTranscriptFetch("s1")).toBe("m:r160");
  send(tool(9));
  expect(ids(store)).toEqual(range(160, 259));
  send({
    t: "transcriptPage",
    sessionId: "s1",
    before: "m:r160",
    frames: rows(60, 159),
    older: 60,
  });
  send(tool(9));
  expect(ids(store)).toEqual(range(60, 259));

  // New ones show: a call that starts, and an `ask`, whose card is its end.
  send({ ...tool(261), phase: "start", status: "running" }, tool(261));
  send({ ...tool(264), name: "ask" });
  expect(ids(store).slice(-3)).toEqual(["r259", "r261", "r264"]);
  // So does one a branch move took away and brings back by its end alone.
  send({ t: "transcriptRewound", sessionId: "s1", dropped: ["t:r261"] });
  send(tool(261));
  expect(ids(store).slice(-3)).toEqual(["r259", "r264", "r261"]);
});

test("a call whose end is all the phone hears of it shows when nothing older is kept, or the agent sends no windows", () => {
  const whole = phone();
  whole.replay(span(0, 9));
  whole.send(tool(12));
  expect(ids(whole.store).at(-1)).toBe("r12");

  const old = phone();
  old.replay(
    [
      { t: "transcriptTrimmed", sessionId: "s1", older: 160, oldest: "m:r0" },
      ...rows(160, 259),
    ],
    { features: [] },
  );
  expect(ids(old.store)).toEqual(range(160, 259));
});

test("a row held that turns out to be a prompt of this phone leaves no second copy of it", () => {
  for (const again of [
    [row(10, { clientId: "p" })],
    windowOf([...rows(0, 9), row(10, { clientId: "p" })]),
  ])
    for (const failed of [true, false]) {
      const { store, send, replay } = phone();
      replay(span(0, 9));
      store.addPendingPrompt("s1", "typed here", "followUp", "p");
      if (failed) store.failPrompt("p");
      // A restarted agent has the row before it knows whose it is.
      send(row(10), ...again);
      expect(ids(store)).toEqual(range(0, 10));
    }
});

test("what a window has from after a wait began ends it, by the rule live rows follow", () => {
  const after = (
    reason: "idle" | "approval",
    at: number | undefined,
    ...content: SealedFrame[]
  ) => {
    const { store, send, replay } = phone();
    replay(span(0, 20));
    send({ t: "attention", sessionId: "s1", reason, ...(at ? { at } : {}) });
    send(...windowOf([...rows(0, 20), ...content]));
    return store.needsAttention("s1");
  };
  const at = 25 * 60_000;
  // Answered at the desk while the agent was out of the room.
  expect(after("idle", at, row(30))).toBe(false);
  expect(after("approval", at, row(27))).toBe(false);
  // A reply is no answer, and neither is a row from before it or of no time.
  expect(after("idle", at, row(26))).toBe(true);
  expect(after("idle", at, row(30, { at }))).toBe(true);
  const { at: _, ...unstamped } = row(30);
  expect(after("idle", at, unstamped)).toBe(true);
  expect(after("idle", undefined, row(30))).toBe(true);
});
