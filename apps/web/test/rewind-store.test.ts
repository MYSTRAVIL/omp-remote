import { expect, test } from "bun:test";
import type { ControlFrame, DownlinkFrame } from "@omp-remote/protocol";
import {
  REWIND_ANSWER_MS,
  REWIND_NOT_SENT,
  REWIND_NO_ANSWER,
  SUMMARY_ANSWER_MS,
  TREE_NOT_SENT,
  TREE_NO_ANSWER,
  rewindHandlers,
  stopsText,
} from "../src/core/rewind";
import { AppStore } from "../src/core/store";
import type { TranscriptState } from "../src/core/transcript";
import { ManualClock } from "./fixtures/manual-clock";

/** A store with one session and the app's rewind handlers over a link that
 *  takes what `link` says; `sent` is what went out. */
function setup(link: { control?: boolean; read?: boolean } = {}) {
  const store = new AppStore(() => 1_000);
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [
      {
        id: "s1",
        cwd: "/p",
        project: "p",
        model: "m",
        title: "T",
        pid: 1,
        startedAt: 0,
      },
    ],
  });
  const clock = new ManualClock();
  const sent: (ControlFrame | DownlinkFrame)[] = [];
  const handlers = rewindHandlers({
    store,
    control: (_sessionId, frame) => {
      sent.push(frame);
      return Promise.resolve(link.control ?? true);
    },
    read: (_sessionId, frame) => {
      sent.push(frame);
      return link.read ?? true;
    },
    schedule: clock.schedule,
  });
  const transcript = (): TranscriptState => {
    const found = store.transcriptFor("s1");
    if (!found) throw new Error("no transcript");
    return found;
  };
  /** The `clientId` of the last frame of type `t` that went out. */
  const idOf = (t: "rewindTo" | "treeFetch"): string => {
    const frame = sent.findLast((each) => each.t === t);
    if (frame?.t !== t || frame.clientId === undefined)
      throw new Error(`no ${t} sent`);
    return frame.clientId;
  };
  return { store, clock, sent, handlers, transcript, idOf };
}

const MOVE = { stop: false, summarize: false };

function rows(state: TranscriptState): string[] {
  return state.entries.flatMap((e) => (e.kind === "message" ? [e.text] : []));
}

test("a rewind waits for the rewound that names it and hands its text over once", async () => {
  const { store, sent, handlers, transcript, idOf } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  expect(sent).toEqual([
    {
      t: "rewindTo",
      sessionId: "s1",
      target: { row: "m:u1" },
      clientId: idOf("rewindTo"),
    },
  ]);
  expect(transcript().rewind?.status).toBe("moving");
  expect(store.hasOpenRewind()).toBe(true);
  // Another phone's move, and one that names nobody, fill no composer here.
  for (const clientId of ["other", undefined])
    store.applyFrame("m1", {
      t: "rewound",
      sessionId: "s1",
      clientId,
      draft: "theirs",
    });
  expect(transcript().rewind?.status).toBe("moving");
  expect(transcript().rewound).toBeUndefined();

  store.applyFrame("m1", {
    t: "rewound",
    sessionId: "s1",
    clientId: idOf("rewindTo"),
    draft: "Fix it",
  });
  expect(transcript().rewind).toBeUndefined();
  expect(transcript().rewound?.draft).toBe("Fix it");
  // A reload now would lose the text.
  expect(store.hasOpenRewind()).toBe(true);
  handlers.onRewoundTaken("s1");
  expect(transcript().rewound).toBeUndefined();
  expect(store.hasOpenRewind()).toBe(false);
});

test("a second tap while a move waits sends nothing", async () => {
  const { sent, handlers } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  await handlers.onRewind(
    "s1",
    { entry: "e1" },
    { stop: true, summarize: true },
  );
  expect(sent).toHaveLength(1);
});

test("a refused move says why as a row and can be tried again", async () => {
  const { store, sent, handlers, transcript, idOf } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "rewindTo",
    code: "control-failed",
    message: "The session works.",
    clientId: idOf("rewindTo"),
  });
  expect(transcript().rewind).toMatchObject({
    status: "failed",
    error: "The session works.",
  });
  expect(rows(transcript())).toEqual(["The session works."]);
  await handlers.onRewind(
    "s1",
    { row: "m:u1" },
    { stop: true, summarize: false },
  );
  expect(sent.at(-1)).toMatchObject({ t: "rewindTo", stop: true });
});

test("a move the link gives up on, or that is never answered, stops waiting", async () => {
  const lost = setup({ control: false });
  await lost.handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  expect(lost.transcript().rewind?.error).toBe(REWIND_NOT_SENT);

  const { store, clock, handlers, transcript, idOf } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  clock.advance(REWIND_ANSWER_MS - 1);
  expect(transcript().rewind?.status).toBe("moving");
  clock.advance(1);
  expect(transcript().rewind?.status).toBe("failed");
  expect(rows(transcript())).toEqual([REWIND_NO_ANSWER]);
  // The answer that comes after all still brings the text.
  store.applyFrame("m1", {
    t: "rewound",
    sessionId: "s1",
    clientId: idOf("rewindTo"),
    draft: "late",
  });
  expect(transcript().rewound?.draft).toBe("late");
});

test("an answered move's deadline does not fail the next one", async () => {
  const { store, clock, handlers, transcript, idOf } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  store.applyFrame("m1", {
    t: "rewound",
    sessionId: "s1",
    clientId: idOf("rewindTo"),
  });
  clock.advance(REWIND_ANSWER_MS - 1);
  await handlers.onRewind("s1", { row: "m:u0" }, MOVE);
  clock.advance(1);
  expect(transcript().rewind?.status).toBe("moving");
});

test("a cancelled summary leaves no error row; its refusal names the move", async () => {
  const { store, clock, sent, handlers, transcript, idOf } = setup();
  await handlers.onRewind(
    "s1",
    { entry: "e1" },
    { stop: false, summarize: true },
  );
  expect(sent.at(-1)).toMatchObject({ t: "rewindTo", summarize: true });
  // A model call takes longer than a plain move.
  clock.advance(REWIND_ANSWER_MS);
  expect(transcript().rewind?.status).toBe("moving");
  await handlers.onRewindCancel("s1");
  expect(sent.at(-1)?.t).toBe("rewindCancel");
  expect(transcript().rewind?.status).toBe("cancelling");
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "s1",
    action: "rewindTo",
    code: "control-failed",
    message: "Cancelled.",
    clientId: idOf("rewindTo"),
  });
  expect(transcript().rewind?.status).toBe("cancelled");
  expect(rows(transcript())).toEqual([]);
  clock.advance(SUMMARY_ANSWER_MS);
  expect(rows(transcript())).toEqual([]);
});

test("a cancel the link could not take lets the move go on", async () => {
  const link = { control: true };
  const { handlers, transcript } = setup(link);
  await handlers.onRewind(
    "s1",
    { entry: "e1" },
    { stop: false, summarize: true },
  );
  link.control = false;
  await handlers.onRewindCancel("s1");
  expect(transcript().rewind?.status).toBe("moving");
});

const NODE = { id: "e1", parentId: null, kind: "user" as const, text: "hi" };

test("the tree is the answer to this phone's own fetch", () => {
  const { store, sent, handlers, transcript, idOf } = setup();
  handlers.onTreeFetch("s1");
  // One fetch out at a time.
  handlers.onTreeFetch("s1");
  expect(sent).toHaveLength(1);
  const answer = {
    t: "sessionTree" as const,
    sessionId: "s1",
    nodes: [NODE],
    leaf: "e1",
  };
  store.applyFrame("m1", { ...answer, clientId: "other" });
  store.applyFrame("m1", answer);
  expect(transcript().tree?.state).toBe("pending");
  store.applyFrame("m1", {
    ...answer,
    truncated: true,
    clientId: idOf("treeFetch"),
  });
  expect(transcript().tree).toEqual({
    state: "ready",
    nodes: [NODE],
    leaf: "e1",
    truncated: true,
  });
  // The session moved, here or at the desk: the tree says where it was.
  store.applyFrame("m1", {
    t: "transcriptRewound",
    sessionId: "s1",
    dropped: ["m:x"],
  });
  expect(transcript().tree).toBeUndefined();
});

test("a tree that cannot be read says why in the tree, never as a row", () => {
  const { store, clock, handlers, transcript, idOf } = setup();
  handlers.onTreeFetch("s1");
  const refusal = {
    t: "controlError" as const,
    sessionId: "s1",
    action: "treeFetch" as const,
    code: "control-failed" as const,
    message: "No file.",
  };
  store.applyFrame("m1", { ...refusal, clientId: "other" });
  expect(transcript().tree?.state).toBe("pending");
  store.applyFrame("m1", { ...refusal, clientId: idOf("treeFetch") });
  expect(transcript().tree).toEqual({ state: "error", error: "No file." });
  expect(rows(transcript())).toEqual([]);

  handlers.onTreeFetch("s1");
  clock.advance(REWIND_ANSWER_MS);
  expect(transcript().tree).toEqual({ state: "error", error: TREE_NO_ANSWER });

  const offline = setup({ read: false });
  offline.handlers.onTreeFetch("s1");
  expect(offline.transcript().tree).toEqual({
    state: "error",
    error: TREE_NOT_SENT,
  });
});

test("a new link and a host-agent restart let a tree fetch go again", () => {
  const { store, sent, handlers } = setup();
  handlers.onTreeFetch("s1");
  store.restartTransfers();
  handlers.onTreeFetch("s1");
  store.applyFrame("m1", { t: "replayStart" });
  handlers.onTreeFetch("s1");
  expect(sent).toHaveLength(3);
});

test("a session that ends waits for no move", async () => {
  const { store, handlers, transcript } = setup();
  await handlers.onRewind("s1", { row: "m:u1" }, MOVE);
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  expect(transcript().rewind).toBeUndefined();
});

test("what a move stops is named, and only what there is", () => {
  const idle = { turn: false, compacting: false, jobs: 0, queued: 0 };
  expect(stopsText(idle)).toBe("");
  expect(stopsText({ ...idle, turn: true, jobs: 2, queued: 1 })).toBe(
    "This stops the running turn and 2 background jobs, and drops 1 queued message.",
  );
  expect(stopsText({ ...idle, jobs: 1 })).toBe("This stops 1 background job.");
  expect(stopsText({ ...idle, queued: 2 })).toBe(
    "This drops 2 queued messages.",
  );
});
