import { expect, test } from "bun:test";
import type { Loadable } from "@mystravil/hardpoint";
import type {
  ModelCatalogFrame,
  SessionMeta,
  SessionsFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import { MachineCatalogs } from "../src/core/machine-catalogs";
import { resendPrompt } from "../src/core/resend";
import { orbStateFor, sessionBusyFor } from "../src/core/session-activity";
import type { SpawnTargets } from "../src/core/session-tree";
import { AppStore, namedModel } from "../src/core/store";
import { emptyTranscript, olderRows } from "../src/core/transcript";

/** In-memory storage standing in for `localStorage`. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
}

/** The value of a known `loadable`; fails the test while it is not known. */
function known<T>(loadable: Loadable<T> | undefined): T {
  if (loadable?.state !== "ready")
    throw new Error(`not known: ${loadable?.state ?? "absent"}`);
  return loadable.value;
}

function meta(over: Partial<SessionMeta>): SessionMeta {
  return {
    id: "s",
    cwd: "/home/me/proj",
    project: "proj",
    model: "m",
    title: "T",
    pid: 1,
    startedAt: 0,
    ...over,
  };
}
const sessions = (list: SessionMeta[]): SessionsFrame => ({
  t: "sessions",
  sessions: list,
});

function interaction(
  sessionId: string,
  id: string,
  kind: "ask" | "approval" = "ask",
) {
  return {
    t: "interaction" as const,
    sessionId,
    id,
    payload:
      kind === "ask"
        ? { kind: "ask" as const, questions: [{ question: "test?" }] }
        : {
            kind: "approval" as const,
            tool: "bash",
            choices: ["allow", "deny"],
          },
  };
}
function interactionEnd(sessionId: string, id: string) {
  return {
    t: "interactionEnd" as const,
    sessionId,
    id,
    reason: "resolved" as const,
  };
}

test("a machine list creates an entry per connected machine (empty until its snapshot)", () => {
  const store = new AppStore();
  store.setMachineList(["m2", "m1"]);
  expect(store.tree().map((m) => m.machineId)).toEqual(["m1", "m2"]);
  expect(store.tree()[0]?.projects).toEqual([]);
});

test("a sessions snapshot replaces that machine's list and does not touch others", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "a", project: "p" })]));
  store.applyFrame("m2", sessions([meta({ id: "b", project: "q" })]));
  // A second snapshot for m1 REPLACES, never accumulates.
  store.applyFrame("m1", sessions([meta({ id: "c", project: "p" })]));

  const m1 = store.tree().find((m) => m.machineId === "m1");
  const m2 = store.tree().find((m) => m.machineId === "m2");
  expect(m1?.projects[0]?.sessions.map((s) => s.id)).toEqual(["c"]);
  expect(m2?.projects[0]?.sessions.map((s) => s.id)).toEqual(["b"]);
});

test("a machine that leaves the list stays in the tree offline, with its sessions and the selection", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.select("a");
  store.setMachineList(["m2"]);
  expect(store.tree().map((m) => [m.machineId, m.offline === true])).toEqual([
    ["m1", true],
    ["m2", false],
  ]);
  expect(store.tree()[0]?.projects[0]?.sessions.map((s) => s.id)).toEqual([
    "a",
  ]);
  expect(store.selectedSession()?.id).toBe("a");
  expect(store.selectedMachineId()).toBe("m1");
});

test("an offline machine is back online on the next list that carries it, or on any frame from it", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.setMachineList([]);
  expect(store.tree()[0]?.offline).toBe(true);
  store.setMachineList(["m1"]);
  expect(store.tree()[0]?.offline).toBeUndefined();

  // A relay that never pushes the list again: the agent's replay shows it back.
  store.setMachineList([]);
  store.applyFrame("m1", sessions([meta({ id: "b" })]));
  const [machine] = store.tree();
  expect(machine?.offline).toBeUndefined();
  expect(machine?.projects[0]?.sessions.map((s) => s.id)).toEqual(["b"]);
});

test("a machine back online syncs until its next snapshot, which a resume probe's pong cannot stand in for", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.setMachineList([]);
  // The app resumes while the machine is away, and the machine comes back.
  store.doubtLists();
  store.setMachineList(["m1"]);
  expect(store.tree()[0]?.syncing).toBe(true);
  expect(store.waitingCount()).toBeUndefined();
  store.confirmLists();
  expect(store.tree()[0]?.syncing).toBe(true);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  expect(store.tree()[0]?.syncing).toBeUndefined();

  // Back by a frame of its own: the same, until its snapshot.
  store.setMachineList([]);
  store.applyFrame("m1", { t: "replayStart" });
  expect(store.tree()[0]?.syncing).toBe(true);
  store.applyFrame("m1", sessions([]));
  expect(store.tree()[0]?.syncing).toBeUndefined();
});

test("selectedMachineId resolves the machine owning the selected session", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m2", sessions([meta({ id: "b" })]));
  expect(store.selectedMachineId()).toBeUndefined();
  store.select("b");
  expect(store.selectedMachineId()).toBe("m2");
  store.select("nope");
  expect(store.selectedMachineId()).toBeUndefined();
});

test("selection routes to a session and resolves its metadata; unknown ids resolve to undefined", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a", title: "Alpha" })]));
  expect(store.getState().selectedSessionId).toBeUndefined();

  store.select("a");
  expect(store.getState().selectedSessionId).toBe("a");
  expect(store.selectedSession()?.title).toBe("Alpha");

  store.select("ghost");
  expect(store.selectedSession()).toBeUndefined();

  store.select(undefined);
  expect(store.getState().selectedSessionId).toBeUndefined();
});

test("subscribers are notified on every mutation and can unsubscribe", () => {
  const store = new AppStore();
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.select("a");
  expect(calls).toBe(3);
  unsub();
  store.select(undefined);
  expect(calls).toBe(3);
});

test("transcript frames build the session transcript without touching the tree", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a", project: "p" })]));
  const before = store.tree();
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "start",
    msgId: "x",
    role: "assistant",
    text: "hi",
  });
  store.applyFrame("m1", {
    t: "state",
    sessionId: "a",
    model: "m",
    contextPct: 3,
    streaming: true,
    title: "T",
  });
  store.applyFrame("m1", {
    t: "controlError",
    sessionId: "a",
    action: "prompt",
    code: "prompt-control-unavailable",
    message: "Restart OMP to restore Queue and Steer.",
  });
  // The machine tree is untouched by non-snapshot frames...
  expect(store.tree()).toEqual(before);
  // ...but the session transcript now reflects them.
  const t = store.transcriptFor("a");
  expect(t?.entries[0]).toMatchObject({ kind: "message", text: "hi" });
  expect(t?.entries[1]).toMatchObject({
    kind: "message",
    role: "system",
    text: "Restart OMP to restore Queue and Steer.",
  });
  expect(t?.footer?.model).toBe("m");
  expect(store.transcriptFor("unknown")).toBeUndefined();
});

test("a jobs frame reaches the session transcript", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", {
    t: "jobs",
    sessionId: "a",
    recent: 0,
    running: [
      { id: "j1", type: "task", label: "scout", status: "running", startMs: 0 },
    ],
  });
  expect(store.transcriptFor("a")?.jobs?.running).toHaveLength(1);
  expect(store.transcriptFor("a")?.jobs?.running[0]?.label).toBe("scout");
});

test("a system message keeps the notice kind its frame carries", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  const text =
    "<system-notice>\nBackground job bg_5 has completed.\nEXIT=0\n</system-notice>";
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "n1",
    role: "system",
    text,
    kind: "async-result",
  });
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "m1",
    role: "system",
    text: "Restart OMP to restore Queue and Steer.",
  });
  const entries = store.transcriptFor("a")?.entries ?? [];
  expect(entries[0]).toMatchObject({
    kind: "message",
    role: "system",
    msgKind: "async-result",
    text,
  });
  expect(entries[1]).toMatchObject({ kind: "message", role: "system" });
  expect(entries[1]).not.toHaveProperty("msgKind");
});

test("an optimistic prompt echo lands in the session transcript", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "steer now", "steer");
  const entries = store.transcriptFor("a")?.entries ?? [];
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    role: "user",
    text: "steer now",
    pending: "steer",
  });
});

test("the agent's echo reconciles the optimistic prompt in place", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "steer now", "steer");
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "steer now",
  });
  const entries = store.transcriptFor("a")?.entries ?? [];
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ msgId: "u1", text: "steer now" });
});

test("the replay answering this phone's sync marks prompts the host never got as not delivered; queued ones keep waiting", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "lost on the dead link", "steer", "c1");
  store.addPendingPrompt("a", "still queued in omp", "steer", "c2");
  store.addPendingPrompt("a", "taken in", "steer", "c3");
  const shown = () =>
    (store.transcriptFor("a")?.entries ?? []).map((e) =>
      e.kind === "message"
        ? `${e.text}${e.pending ? " ?" : e.failed ? " !" : ""}`
        : e.callId,
    );
  // Another phone's replay says nothing about this phone's sends.
  store.noteSync("m1", "mine");
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", { t: "replayEnd", syncId: "theirs" });
  expect(shown()).toEqual([
    "lost on the dead link ?",
    "still queued in omp ?",
    "taken in ?",
  ]);
  // Sent after the sync: the replay cannot know it yet.
  store.addPendingPrompt("a", "sent during the replay", "steer", "c4");
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "u3",
    role: "user",
    text: "taken in",
    clientId: "c3",
  });
  store.applyFrame("m1", { t: "replayEnd", syncId: "mine", queued: ["c2"] });
  expect(shown()).toEqual([
    "taken in",
    "lost on the dead link !",
    "still queued in omp ?",
    "sent during the replay ?",
  ]);
});

/** Each entry of session `a` as its bubble or row reads. */
function rowsOf(store: AppStore, sessionId: string): string[] {
  return (store.transcriptFor(sessionId)?.entries ?? []).map((e) =>
    e.kind === "message"
      ? `${e.text}${e.pending ? " ?" : e.failed ? " !" : ""}`
      : e.callId,
  );
}

test("prompts the host still holds after its restart wait again, as sent, whether its replay lists them or it says so later", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  for (const id of ["c1", "c2", "c3"])
    store.addPendingPrompt("a", id, "followUp", id);
  store.noteSync("m1", "first");
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", { t: "replayEnd", syncId: "first" });
  expect(rowsOf(store, "a")).toEqual(["c1 !", "c2 !", "c3 !"]);
  // The bridge is back after the replay: its omp still holds two of them,
  // named by the id omp moved the session to since.
  store.applyFrame("m1", {
    t: "promptsQueued",
    sessionId: "a-moved",
    clientIds: ["c1", "c3", "another phone's"],
  });
  expect(rowsOf(store, "a")).toEqual(["c2 !", "c1 ?", "c3 ?"]);
  // They count as sent again: the next replay decides about them.
  store.noteSync("m1", "second");
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", {
    t: "replayEnd",
    syncId: "second",
    queued: ["c3"],
  });
  expect(rowsOf(store, "a")).toEqual(["c2 !", "c1 !", "c3 ?"]);
  // A replay another phone asked for says it as well.
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", {
    t: "replayEnd",
    syncId: "theirs",
    queued: ["c1", "c3"],
  });
  expect(rowsOf(store, "a")).toEqual(["c2 !", "c3 ?", "c1 ?"]);
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "c1",
    clientId: "c1",
  });
  expect(rowsOf(store, "a")).toEqual(["c2 !", "c1", "c3 ?"]);
});

test("the prompts an omp took with it show as not delivered, with the reason once, also after their session left the list", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.select("a");
  for (const id of ["c1", "c2"])
    store.addPendingPrompt("a", id, "followUp", id);
  const lost = (clientId: string) => ({
    t: "controlError" as const,
    sessionId: "a",
    action: "prompt" as const,
    code: "control-failed" as const,
    message: "omp closed.",
    clientId,
  });
  store.applyFrame("m1", lost("c1"));
  expect(rowsOf(store, "a")).toEqual(["c1 !", "omp closed.", "c2 ?"]);
  store.applyFrame("m1", lost("c2"));
  expect(rowsOf(store, "a")).toEqual(["c1 !", "c2 !", "omp closed."]);
  store.applyFrame("m1", sessions([]));
  store.applyFrame("m1", lost("c2"));
  expect(rowsOf(store, "a")).toEqual(["c1 !", "c2 !", "omp closed."]);
  expect(store.hasUnkeptEcho()).toBe(false);
  // The next time it happens, after more conversation, it says so again.
  store.applyFrame("m1", sessions([meta({ id: "a", pid: 2 })]));
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "a1",
    role: "assistant",
    text: "back",
  });
  store.addPendingPrompt("a", "c4", "followUp", "c4");
  store.applyFrame("m1", lost("c4"));
  expect(rowsOf(store, "a").slice(-2)).toEqual(["c4 !", "omp closed."]);
});

test("a resent prompt keeps its clientId and bubble, waits again last, and the original's late echo settles it with no second row", async () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "look at this", "aside", "c1");
  store.addPendingPrompt("a", "and this", "steer", "c2");
  const shown = () =>
    (store.transcriptFor("a")?.entries ?? []).map((e) =>
      e.kind === "message"
        ? `${e.text}${e.pending ? ` ?${e.pending}` : e.failed ? " !" : ""}`
        : e.callId,
    );
  store.failPrompt("c1");
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "r1",
    role: "assistant",
    text: "reply",
  });
  expect(shown()).toEqual(["look at this !", "reply", "and this ?steer"]);

  const sent: unknown[] = [];
  const outcome = await resendPrompt(
    {
      store,
      upload: async () => "never",
      send: (frame) => {
        sent.push(frame);
        return true;
      },
      confirmWithoutPhotos: async () => true,
    },
    "a",
    "c1",
  );
  expect(outcome).toBe("sent");
  // The original id and send mode, the aside waiting as a follow-up.
  expect(sent).toEqual([
    {
      t: "prompt",
      sessionId: "a",
      text: "look at this",
      mode: "aside",
      clientId: "c1",
    },
  ]);
  expect(shown()).toEqual([
    "reply",
    "and this ?steer",
    "look at this ?followUp",
  ]);
  // A second resend finds nothing failed to send.
  expect(
    await resendPrompt(
      {
        store,
        upload: async () => "never",
        send: () => true,
        confirmWithoutPhotos: async () => true,
      },
      "a",
      "c1",
    ),
  ).toBe("gone");

  // The resend is watched like a new send: the link dropping it fails it again.
  store.failPrompt("c1");
  expect(shown()).toEqual(["reply", "look at this !", "and this ?steer"]);

  // The host had the first send after all: its echo confirms the one bubble.
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "u1",
    role: "user",
    text: "look at this",
    clientId: "c1",
  });
  expect(shown()).toEqual(["reply", "look at this", "and this ?steer"]);
});

test("a resent prompt whose photo copies are gone sends its text alone only after a confirm, and its bubble drops the photos", async () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  const photo = {
    url: "blob:gone",
    name: "cat.png",
    mimeType: "image/png",
    size: 3,
  };
  store.addPendingPrompt("a", "what breed?", "followUp", "c1", [photo]);
  store.addPendingPrompt("a", "", "followUp", "c2", [photo]);
  store.failPrompt("c1");
  store.failPrompt("c2");
  const sent: unknown[] = [];
  let asked = 0;
  let answer = false;
  const deps = {
    store,
    upload: async () => "res",
    send: (frame: unknown) => {
      sent.push(frame);
      return true;
    },
    confirmWithoutPhotos: async () => {
      asked += 1;
      return answer;
    },
  };
  // A photo-only prompt has nothing left to send.
  expect(await resendPrompt(deps, "a", "c2")).toBe("photos-lost");
  expect(asked).toBe(0);
  expect(await resendPrompt(deps, "a", "c1")).toBe("cancelled");
  expect(sent).toEqual([]);
  answer = true;
  expect(await resendPrompt(deps, "a", "c1")).toBe("sent");
  expect(sent).toEqual([
    {
      t: "prompt",
      sessionId: "a",
      text: "what breed?",
      mode: "followUp",
      clientId: "c1",
    },
  ]);
  const bubble = store
    .transcriptFor("a")
    ?.entries.find((e) => e.kind === "message" && e.clientId === "c1");
  expect(bubble?.kind === "message" && bubble.media).toBeUndefined();
});

test("a resent prompt uploads its photos again from this phone's copies and names the new uploads", async () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "this one", "steer", "c1", [
    {
      url: "blob:one",
      name: "one.png",
      mimeType: "image/png",
      size: 3,
      file: new Blob(["png"]),
    },
  ]);
  store.failPrompt("c1");
  const uploaded: string[] = [];
  const sent: unknown[] = [];
  const outcome = await resendPrompt(
    {
      store,
      upload: async (_sessionId, file) => {
        uploaded.push(`${file.name}:${file.type}:${await file.text()}`);
        return "res-2";
      },
      send: (frame) => {
        sent.push(frame);
        return true;
      },
      confirmWithoutPhotos: async () => false,
    },
    "a",
    "c1",
  );
  expect(outcome).toBe("sent");
  expect(uploaded).toEqual(["one.png:image/png:png"]);
  expect(sent).toEqual([
    {
      t: "prompt",
      sessionId: "a",
      text: "this one",
      mode: "steer",
      attachments: ["res-2"],
      clientId: "c1",
    },
  ]);
  const bubble = store
    .transcriptFor("a")
    ?.entries.find((e) => e.kind === "message" && e.clientId === "c1");
  expect(bubble?.kind === "message" && bubble.media?.length).toBe(1);
  expect(bubble?.kind === "message" && bubble.pending).toBe("steer");
});

test("a not-delivered prompt with a file asks before it goes again without it, once", async () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "sum it", "followUp", "c1", [], undefined, 1);
  store.failPrompt("c1");
  const sent: unknown[] = [];
  const answers = [false, true];
  const resend = () =>
    resendPrompt(
      {
        store,
        upload: async () => "res",
        send: (frame) => {
          sent.push(frame);
          return true;
        },
        confirmWithoutPhotos: async () => answers.shift() ?? false,
      },
      "a",
      "c1",
    );
  expect(await resend()).toBe("cancelled");
  expect(sent).toEqual([]);
  expect(await resend()).toBe("sent");
  store.failPrompt("c1");
  expect(await resend()).toBe("sent");
  expect(sent).toHaveLength(2);
});

test("a resend the link cannot take leaves the bubble not delivered", async () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.addPendingPrompt("a", "hello", "steer", "c1");
  store.failPrompt("c1");
  const outcome = await resendPrompt(
    {
      store,
      upload: async () => "res",
      send: () => false,
      confirmWithoutPhotos: async () => true,
    },
    "a",
    "c1",
  );
  expect(outcome).toBe("not-taken");
  expect(store.failedPrompt("a", "c1")?.text).toBe("hello");
});

test("the sessions tree tracks a session's live title and updates", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a", title: "" })]));
  // The title lands a few minutes in, via a state frame.
  store.applyFrame("m1", {
    t: "state",
    sessionId: "a",
    model: "m",
    streaming: true,
    title: "Real title",
  });
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.title).toBe("Real title");
  // A later re-title updates the list too.
  store.applyFrame("m1", {
    t: "state",
    sessionId: "a",
    model: "m",
    streaming: false,
    title: "Updated title",
  });
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.title).toBe(
    "Updated title",
  );
});

test("a session that compacts or retries says so until the host drops the word, a reply streams, or it ends", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  const footer = (busy?: "compacting" | "retrying"): void =>
    store.applyFrame("m1", {
      t: "state",
      sessionId: "a",
      model: "m",
      streaming: false,
      title: "T",
      ...(busy === undefined ? {} : { busy }),
    });
  const word = () => sessionBusyFor(store.transcriptFor("a"));
  footer("compacting");
  expect(word()).toBe("compacting");
  expect(orbStateFor(store.transcriptFor("a"), false)).toBe("working");
  footer();
  expect(word()).toBeUndefined();
  expect(orbStateFor(store.transcriptFor("a"), false)).toBeNull();

  footer("retrying");
  expect(word()).toBe("retrying");
  store.applyFrame("m1", {
    t: "state",
    sessionId: "a",
    model: "m",
    streaming: true,
    title: "T",
    busy: "retrying",
  });
  expect(word()).toBe("retrying");
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "update",
    msgId: "x",
    role: "assistant",
    text: "It works",
  });
  expect(word()).toBeUndefined();

  footer("compacting");
  store.applyFrame("m1", { t: "bye", sessionId: "a" });
  expect(word()).toBeUndefined();
});

test("two sessions keep isolated transcripts", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "x",
    role: "assistant",
    text: "alpha",
  });
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "b",
    phase: "end",
    msgId: "y",
    role: "assistant",
    text: "beta",
  });
  expect(store.transcriptFor("a")?.entries[0]).toMatchObject({ text: "alpha" });
  expect(store.transcriptFor("b")?.entries[0]).toMatchObject({ text: "beta" });
});

test("an attention frame flags the session; opening it clears the flag", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" }), meta({ id: "b" })]));

  store.applyFrame("m1", { t: "attention", sessionId: "a", reason: "idle" });
  expect(store.needsAttention("a")).toBe(true);
  expect(store.needsAttention("b")).toBe(false);

  store.select("a");
  expect(store.needsAttention("a")).toBe(false);
});

test("an attention frame for the already-open session is not flagged", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.select("a");
  store.applyFrame("m1", {
    t: "attention",
    sessionId: "a",
    reason: "approval",
  });
  expect(store.needsAttention("a")).toBe(false);
});

test("pending interactions: a duplicate frame with the same id is ignored", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));

  const first = interaction("s1", "i1");
  store.applyFrame("m1", first);
  store.applyFrame("m1", first);
  store.applyFrame("m1", interaction("s1", "i2"));

  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual([
    "i1",
    "i2",
  ]);
});

test("pending interactions: concurrent requests queue per session in first-seen order", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" }), meta({ id: "s2" })]));

  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m1", interaction("s2", "i3"));
  store.applyFrame("m1", interaction("s1", "i2"));

  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual([
    "i1",
    "i2",
  ]);
  expect(store.pendingInteractions("s2").map((p) => p.id)).toEqual(["i3"]);
  expect(store.pendingInteractions("unknown")).toEqual([]);
});

test("a pending interaction lights needsAttention and survives select", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));

  // A pending interaction lights the badge on its own — no attention frame needed.
  store.applyFrame("m1", interaction("s1", "i1"));
  expect(store.needsAttention("s1")).toBe(true);

  // Opening the session clears an ordinary attention flag, but the pending
  // interaction keeps needsAttention lit — the decision outlives a glance.
  store.applyFrame("m1", { t: "attention", sessionId: "s1", reason: "idle" });
  store.select("s1");
  expect(store.needsAttention("s1")).toBe(true);
  expect(store.pendingInteractions("s1").length).toBe(1);

  // Only dismissing the last pending interaction finally clears the badge.
  store.dismissInteraction("s1", "i1");
  expect(store.needsAttention("s1")).toBe(false);
});

test("interactionEnd removes exactly the named id (unknown id / wrong session are no-ops)", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));

  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m1", interaction("s1", "i2"));
  store.applyFrame("m1", interaction("s1", "i3"));

  store.applyFrame("m1", interactionEnd("s1", "i2"));
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual([
    "i1",
    "i3",
  ]);

  store.applyFrame("m1", interactionEnd("s1", "unknown"));
  store.applyFrame("m1", interactionEnd("s2", "i1"));
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual([
    "i1",
    "i3",
  ]);
});

test("interactionEnd from a non-owning machine cannot retire a request", () => {
  const store = new AppStore();
  store.setMachineList(["mA", "mB"]);
  store.applyFrame("mA", sessions([meta({ id: "s1" })]));
  store.applyFrame("mA", interaction("s1", "i1"));

  // A stale end relayed by a machine that does not own s1 must not remove it.
  store.applyFrame("mB", interactionEnd("s1", "i1"));
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual(["i1"]);

  // The owning machine's end does retire it.
  store.applyFrame("mA", interactionEnd("s1", "i1"));
  expect(store.pendingInteractions("s1")).toEqual([]);
});

test("dismissInteraction removes exactly one id and only touches that session", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" }), meta({ id: "s2" })]));

  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m1", interaction("s1", "i2"));
  store.applyFrame("m1", interaction("s2", "i3"));

  store.dismissInteraction("s1", "i1");
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual(["i2"]);
  expect(store.pendingInteractions("s2").map((p) => p.id)).toEqual(["i3"]);

  // Unknown id and unknown session are both no-ops.
  store.dismissInteraction("s1", "unknown");
  store.dismissInteraction("unknown", "i2");
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual(["i2"]);
});

test("a bye retires the session's pending interactions and attention flag", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" }), meta({ id: "s2" })]));

  store.applyFrame("m1", { t: "attention", sessionId: "s1", reason: "idle" });
  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m1", interaction("s2", "i2"));

  store.applyFrame("m1", { t: "bye", sessionId: "s1" });

  expect(store.needsAttention("s1")).toBe(false);
  expect(store.pendingInteractions("s1")).toEqual([]);
  // A sibling session on the same machine is untouched.
  expect(store.pendingInteractions("s2").length).toBe(1);
});

test("an unrelated machine's snapshot or disconnect never drops another machine's pending", () => {
  const store = new AppStore();
  store.setMachineList(["mA", "mB"]);
  // A request for a session on mB arrives before mB has sent any snapshot, so
  // the session is not yet listed by any machine.
  store.applyFrame("mB", interaction("sB", "i1"));

  // mA snapshotting its own sessions must not touch mB's orphan request...
  store.applyFrame("mA", sessions([meta({ id: "sA" })]));
  expect(store.pendingInteractions("sB").map((p) => p.id)).toEqual(["i1"]);

  // ...and neither must mA disconnecting.
  store.setMachineList(["mB"]);
  expect(store.pendingInteractions("sB").map((p) => p.id)).toEqual(["i1"]);
});

test("a machine's own snapshot retires a pending request it no longer lists", () => {
  const store = new AppStore();
  store.setMachineList(["mA", "mB"]);
  // Both machines hold an orphan request that predates their snapshots.
  store.applyFrame("mA", interaction("sA", "i1"));
  store.applyFrame("mB", interaction("sB", "i2"));

  // mB's authoritative snapshot omits sB → its request is retired...
  store.applyFrame("mB", sessions([meta({ id: "other" })]));
  expect(store.pendingInteractions("sB")).toEqual([]);
  // ...while mA's untouched request lives on.
  expect(store.pendingInteractions("sA").map((p) => p.id)).toEqual(["i1"]);
});

test("a machine disconnect retires the pending it owned and keeps the rest", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  store.applyFrame("m2", sessions([meta({ id: "s2" })]));
  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m2", interaction("s2", "i2"));

  store.setMachineList(["m2"]);

  expect(store.pendingInteractions("s1")).toEqual([]);
  expect(store.pendingInteractions("s2").map((p) => p.id)).toEqual(["i2"]);
});

test("a forgotten machine leaves the tree with everything it owned; other machines stay", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  store.applyFrame("m2", sessions([meta({ id: "s2" })]));
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "s1",
    phase: "start",
    msgId: "x",
    role: "assistant",
    text: "private",
  });
  store.applyFrame("m1", { t: "attention", sessionId: "s1", reason: "idle" });
  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m2", interaction("s2", "i2"));

  store.forgetMachine("m1");

  expect(store.tree().map((m) => m.machineId)).toEqual(["m2"]);
  expect(store.machineIdForSession("s1")).toBeUndefined();
  expect(store.transcriptFor("s1")).toBeUndefined();
  expect(store.needsAttention("s1")).toBe(false);
  expect(store.pendingInteractions("s2").map((p) => p.id)).toEqual(["i2"]);
});

test("machineIdForSession resolves the owner and undefined for an unknown session", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  store.applyFrame("m2", sessions([meta({ id: "s2" })]));

  expect(store.machineIdForSession("s1")).toBe("m1");
  expect(store.machineIdForSession("s2")).toBe("m2");
  expect(store.machineIdForSession("unknown")).toBeUndefined();
});

test("an interaction that predates its session's first snapshot survives once listed", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  // The request lands before m1 has listed the session at all.
  store.applyFrame("m1", interaction("s1", "i1"));
  // m1's first snapshot lists the session → the request is kept, not retired.
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual(["i1"]);
});

test("snapshot cleanup is isolated: removing one session leaves its siblings' pending", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame(
    "m1",
    sessions([meta({ id: "s1" }), meta({ id: "s2" }), meta({ id: "s3" })]),
  );

  store.applyFrame("m1", interaction("s1", "i1"));
  store.applyFrame("m1", interaction("s2", "i2"));
  store.applyFrame("m1", interaction("s3", "i3"));

  // A fresh snapshot drops only s2.
  store.applyFrame("m1", sessions([meta({ id: "s1" }), meta({ id: "s3" })]));

  expect(store.pendingInteractions("s1").map((p) => p.id)).toEqual(["i1"]);
  expect(store.pendingInteractions("s2")).toEqual([]);
  expect(store.pendingInteractions("s3").map((p) => p.id)).toEqual(["i3"]);
});

test("beginSpawn shows a waiting spawn labelled by the cwd's last segment", () => {
  const store = new AppStore();
  store.beginSpawn({ machineId: "m1", cwd: "/home/me/proj/", spawnId: "n1" });
  const pending = store.pendingSpawn();
  expect(pending).toEqual({
    machineId: "m1",
    cwd: "/home/me/proj/",
    project: "proj",
    spawnId: "n1",
    status: "waiting",
  });
});

test("resolveSpawn matches the session carrying the spawn nonce, not others", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1" });
  // A session without the nonce (e.g. an adopted desk session) never matches.
  store.applyFrame("m1", sessions([meta({ id: "other" })]));
  expect(store.resolveSpawn()).toBeUndefined();
  // The spawned session registers carrying the nonce.
  store.applyFrame(
    "m1",
    sessions([meta({ id: "other" }), meta({ id: "new", spawnId: "n1" })]),
  );
  expect(store.resolveSpawn()).toBe("new");
});

test("a session that registers after the deadline still resolves a failed spawn; clearSpawn drops it", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1" });
  store.failSpawn();
  expect(store.pendingSpawn()?.status).toBe("failed");
  expect(store.resolveSpawn()).toBeUndefined();
  store.applyFrame("m1", sessions([meta({ id: "new", spawnId: "n1" })]));
  // The failure screen is still up and the session is here: it opens.
  expect(store.resolveSpawn()).toBe("new");
  store.clearSpawn();
  expect(store.pendingSpawn()).toBeUndefined();
});

test("every spawn refusal the host reports fails the spawn with its reason, and a late answer replaces a bare timeout", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  for (const code of [
    "resume-not-found",
    "spawn-failed",
    "no-terminal",
    "bad-cwd",
  ] as const) {
    store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1" });
    store.applyFrame("m1", {
      t: "spawnError",
      spawnId: "n1",
      code,
      detail: "no such folder",
    });
    expect(store.pendingSpawn()?.status).toBe("failed");
    expect(store.pendingSpawn()?.failure).toEqual({
      code,
      detail: "no such folder",
    });
  }

  // The deadline passed first, then the host's answer arrived.
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n2" });
  store.failSpawn();
  expect(store.pendingSpawn()?.failure).toBeUndefined();
  store.applyFrame("m1", { t: "spawnError", spawnId: "n2", code: "bad-cwd" });
  expect(store.pendingSpawn()?.failure).toEqual({ code: "bad-cwd" });
  // A refusal already shown is not replaced by another.
  store.applyFrame("m1", {
    t: "spawnError",
    spawnId: "n2",
    code: "no-terminal",
  });
  expect(store.pendingSpawn()?.failure).toEqual({ code: "bad-cwd" });
});

test("a resume spawn also resolves to the resumed session's own id on its machine", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.beginSpawn({
    machineId: "m1",
    cwd: "/x/p",
    spawnId: "n1",
    resume: "0badc0de-0000",
  });
  expect(store.pendingSpawn()?.resume).toBe("0badc0de-0000");
  // The same id on another machine is not the session this phone resumed.
  store.applyFrame("m2", sessions([meta({ id: "0badc0de-0000" })]));
  expect(store.resolveSpawn()).toBeUndefined();
  // omp keeps the stored id on resume, even where no nonce is echoed.
  store.applyFrame("m1", sessions([meta({ id: "0badc0de-0000" })]));
  expect(store.resolveSpawn()).toBe("0badc0de-0000");
});

test("a resume resolves through its own nonce when omp moved it, never through a session that only moved from it", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1" });
  // A spawn that resumes nothing never matches a session for lacking a move.
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  expect(store.resolveSpawn()).toBeUndefined();

  store.beginSpawn({
    machineId: "m1",
    cwd: "/x/p",
    spawnId: "n2",
    resume: "0badc0de-0000",
  });
  // A desk rewind of the stored session runs under a new id that names it:
  // it is not the session this spawn reopens.
  const rewound = meta({ id: "0badc0de-1111", movedFrom: "0badc0de-0000" });
  store.applyFrame("m1", sessions([rewound]));
  expect(store.resolveSpawn()).toBeUndefined();
  // omp moved the resume off a file another live omp holds: the bridge
  // stamps the spawn's nonce on the new id too.
  store.applyFrame(
    "m1",
    sessions([
      rewound,
      meta({
        id: "0badc0de-2222",
        pid: 8,
        spawnId: "n2",
        movedFrom: "0badc0de-0000",
      }),
    ]),
  );
  expect(store.resolveSpawn()).toBe("0badc0de-2222");
  // The spawn's own nonce outranks an id match listed before it.
  store.applyFrame(
    "m1",
    sessions([
      meta({ id: "0badc0de-0000", pid: 7 }),
      meta({ id: "0badc0de-3333", pid: 8, spawnId: "n2" }),
    ]),
  );
  expect(store.resolveSpawn()).toBe("0badc0de-3333");
});

test("a resume the host found open on the desk opens that live session", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  const resume = "0badc0de-0000";
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1", resume });
  // Another spawn's answer, or this one's from another machine: ignored.
  store.applyFrame("m1", {
    t: "spawnError",
    spawnId: "n0",
    code: "resume-live",
  });
  store.applyFrame("m2", {
    t: "spawnError",
    spawnId: "n1",
    code: "resume-live",
  });
  expect(store.pendingSpawn()?.status).toBe("waiting");
  store.applyFrame("m1", {
    t: "spawnError",
    spawnId: "n1",
    code: "resume-live",
  });
  expect(store.pendingSpawn()?.status).toBe("live");
  expect(store.resolveSpawn()).toBeUndefined();
  // The session list names it: the spawn resolves to the open session.
  store.applyFrame("m1", sessions([meta({ id: resume })]));
  expect(store.resolveSpawn()).toBe(resume);
  // Never listed in time: it fails like any spawn.
  store.beginSpawn({ machineId: "m2", cwd: "/x/p", spawnId: "n2", resume });
  store.applyFrame("m2", {
    t: "spawnError",
    spawnId: "n2",
    code: "resume-live",
  });
  store.failSpawn();
  expect(store.pendingSpawn()?.status).toBe("failed");
});

test("a resume held by an omp without the bridge waits for the user, not a session", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const resume = "0badc0de-0000";
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n1", resume });
  store.applyFrame("m1", {
    t: "spawnError",
    spawnId: "n1",
    code: "resume-held",
  });
  expect(store.pendingSpawn()).toEqual({
    machineId: "m1",
    cwd: "/x/p",
    project: "p",
    spawnId: "n1",
    resume,
    status: "held",
  });
  // The deadline does not turn the choice into a failure.
  store.failSpawn();
  expect(store.pendingSpawn()?.status).toBe("held");
  // A late answer cannot move it on either.
  store.applyFrame("m1", {
    t: "spawnError",
    spawnId: "n1",
    code: "resume-live",
  });
  expect(store.pendingSpawn()?.status).toBe("held");
  // Open a fork anyway: a new spawn replaces it and waits for the fork.
  store.beginSpawn({ machineId: "m1", cwd: "/x/p", spawnId: "n2", resume });
  store.applyFrame(
    "m1",
    sessions([meta({ id: "0badc0de-1111", spawnId: "n2" })]),
  );
  expect(store.resolveSpawn()).toBe("0badc0de-1111");
});

test("an open session that omp moved to a new id leads to that id, while the move is new", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  store.select("s1");
  expect(store.movedTo("s1")).toBeUndefined();
  // A move on another machine is some other session.
  store.applyFrame("m2", sessions([meta({ id: "s9", movedFrom: "s1" })]));
  expect(store.movedTo("s1")).toBeUndefined();
  // The old id says goodbye, then the new one is listed.
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  store.applyFrame("m1", sessions([meta({ id: "s2", movedFrom: "s1" })]));
  expect(store.movedTo("s1")).toBe("s2");
  expect(store.movedTo("s2")).toBeUndefined();
  store.select("s2");
  // Or the new id is listed while the old one still is.
  const moved = meta({ id: "s3", movedFrom: "s2" });
  store.applyFrame("m1", sessions([meta({ id: "s2" }), moved]));
  expect(store.movedTo("s2")).toBe("s3");
  store.select("s3");
  // Opened again later (Back, or resumed while its successor runs), the old
  // id stays open: the move was followed once.
  store.select("s2");
  expect(store.movedTo("s2")).toBeUndefined();
  store.applyFrame("m1", sessions([meta({ id: "s2", pid: 2 }), moved]));
  expect(store.movedTo("s2")).toBeUndefined();
});

test("a move is followed once, even when its new id drops out of a list and comes back", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  store.select("s1");
  // Collab lists the new room before its bridge's hello names the id it left.
  store.applyFrame("m1", sessions([meta({ id: "s1" }), meta({ id: "s2" })]));
  expect(store.movedTo("s1")).toBeUndefined();
  const moved = meta({ id: "s2", movedFrom: "s1" });
  store.applyFrame("m1", sessions([meta({ id: "s1" }), moved]));
  expect(store.movedTo("s1")).toBe("s2");
  store.select("s2");
  // Resumed from Past sessions while its successor runs, the old id stays
  // open: when the host-agent restarts and its bridges reconnect one by one,
  store.select("s1");
  const resumed = meta({ id: "s1", pid: 2 });
  store.applyFrame("m1", sessions([resumed, moved]));
  store.applyFrame("m1", sessions([resumed]));
  store.applyFrame("m1", sessions([resumed, moved]));
  expect(store.movedTo("s1")).toBeUndefined();
  // and when Collab lists the room again before the hello.
  store.applyFrame("m1", sessions([resumed]));
  store.applyFrame("m1", sessions([resumed, meta({ id: "s2" })]));
  store.applyFrame("m1", sessions([resumed, moved]));
  expect(store.movedTo("s1")).toBeUndefined();
});

test("a history answer is held per machine and project; clearing one leaves the others", () => {
  const store = new AppStore();
  let emits = 0;
  store.subscribe(() => {
    emits += 1;
  });
  const entry = { sessionId: "abcdef01", startedAt: 1, lastActiveAt: 2 };
  expect(store.historyFor("m1", "/x/p")).toBeUndefined();
  store.applyFrame("m1", { t: "history", cwd: "/x/p", entries: [entry] });
  store.applyFrame("m1", { t: "history", cwd: "/x/q", entries: [] });
  expect(emits).toBe(2);
  expect(store.historyFor("m1", "/x/p")).toEqual([entry]);
  expect(store.historyFor("m1", "/x/q")).toEqual([]);
  // Another machine's project of the same path is its own.
  expect(store.historyFor("m2", "/x/p")).toBeUndefined();
  // Asking again drops the old answer, so the list shows loading until the new one.
  store.clearHistory("m1", "/x/p");
  expect(store.historyFor("m1", "/x/p")).toBeUndefined();
  expect(store.historyFor("m1", "/x/q")).toEqual([]);
  store.forgetMachine("m1");
  expect(store.historyFor("m1", "/x/q")).toBeUndefined();
});

test("an all-projects history answer is held apart from every project's own", () => {
  const store = new AppStore();
  const entry = {
    sessionId: "abcdef01",
    cwd: "/x/p",
    startedAt: 1,
    lastActiveAt: 2,
  };
  store.applyFrame("m1", { t: "history", cwd: "/x/p", entries: [] });
  expect(store.historyFor("m1", undefined)).toBeUndefined();
  store.applyFrame("m1", { t: "history", entries: [entry] });
  expect(store.historyFor("m1", undefined)).toEqual([entry]);
  expect(store.historyFor("m1", "/x/p")).toEqual([]);
  store.clearHistory("m1", undefined);
  expect(store.historyFor("m1", undefined)).toBeUndefined();
  expect(store.historyFor("m1", "/x/p")).toEqual([]);
});

test("a machine can list all projects' history only while its snapshots say so", () => {
  const store = new AppStore();
  expect(store.historyAllProjects("m1")).toBe(false);
  store.applyFrame("m1", { ...sessions([]), historyAllProjects: true });
  expect(store.historyAllProjects("m1")).toBe(true);
  expect(store.historyAllProjects("m2")).toBe(false);
  // A snapshot without the flag is an older agent in the machine's place.
  store.applyFrame("m1", sessions([]));
  expect(store.historyAllProjects("m1")).toBe(false);
  store.applyFrame("m1", { ...sessions([]), historyAllProjects: true });
  store.forgetMachine("m1");
  expect(store.historyAllProjects("m1")).toBe(false);
});

test("an ended session stays open after the host stops listing it, and comes back live when resumed", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const ended = meta({ id: "s1", pid: 10, cwd: "/x/p" });
  store.applyFrame("m1", sessions([ended]));
  store.select("s1");
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "s1",
    msgId: "u1",
    phase: "end",
    role: "user",
    text: "hi",
  });
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  // A stale listing of the same process does not revive it.
  store.applyFrame("m1", sessions([ended]));
  expect(store.transcriptFor("s1")?.ended).toBe(true);
  store.applyFrame("m1", sessions([]));
  // The tab stays on the ended session, and Continue knows where it ran.
  expect(store.selectedSession()?.id).toBe("s1");
  expect(store.endedSession("s1")).toEqual({ machineId: "m1", meta: ended });
  expect(store.transcriptFor("s1")?.ended).toBe(true);
  // The resumed process (same id, new pid) is live again, its history kept.
  store.applyFrame("m1", sessions([{ ...ended, pid: 11 }]));
  expect(store.transcriptFor("s1")?.ended).toBe(false);
  expect(store.transcriptFor("s1")?.entries).toHaveLength(1);
  expect(store.endedSession("s1")).toBeUndefined();
});

test("a session whose omp died without a goodbye stays open as ended, its waiting prompt not delivered, and is live again once listed", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const open = meta({ id: "s1", pid: 10, cwd: "/x/p" });
  store.applyFrame("m1", sessions([open, meta({ id: "s2" })]));
  store.select("s1");
  store.applyFrame("m1", {
    t: "tool",
    sessionId: "s1",
    callId: "c1",
    phase: "start",
    name: "bash",
    status: "running",
    preview: "make",
  });
  store.addPendingPrompt("s1", "and then?", "followUp", "p1");
  store.applyFrame("m1", sessions([meta({ id: "s2" })]));
  expect(store.selectedSession()).toEqual(open);
  expect(store.endedSession("s1")).toEqual({ machineId: "m1", meta: open });
  expect(store.transcriptFor("s1")?.ended).toBe(true);
  expect(store.failedPrompt("s1", "p1")?.text).toBe("and then?");
  expect(store.hasUnkeptEcho()).toBe(false);
  const call = () =>
    store.transcriptFor("s1")?.entries.find((e) => e.kind === "tool");
  // No end will come for the call: it does not show as running for ever.
  expect(call()).toMatchObject({ done: true, status: "interrupted" });
  // Listed again in the same process: it had only left the list (its bridge
  // reconnected), so what it was running still runs.
  store.applyFrame("m1", sessions([open, meta({ id: "s2" })]));
  expect(store.transcriptFor("s1")?.ended).toBe(false);
  expect(store.endedSession("s1")).toBeUndefined();
  expect(call()).toMatchObject({ done: false, status: "running" });
  // Gone again, and back in a new process: the call died with the old one.
  store.applyFrame("m1", sessions([meta({ id: "s2" })]));
  store.applyFrame("m1", sessions([{ ...open, pid: 11 }, meta({ id: "s2" })]));
  expect(store.transcriptFor("s1")?.ended).toBe(false);
  expect(call()).toMatchObject({ done: true, status: "interrupted" });
});

test("a session omp came back to in the same process is live again, by a list after one without it or by a later replay", () => {
  for (const between of ["list", "replay"]) {
    const store = new AppStore();
    store.setMachineList(["m1"]);
    const open = meta({ id: "s1", pid: 10 });
    store.applyFrame("m1", sessions([open]));
    store.select("s1");
    // `/resume` of another session ends this one's room; the process runs on.
    store.applyFrame("m1", { t: "bye", sessionId: "s1", unexpected: true });
    expect(store.transcriptFor("s1")?.unexpected).toBe(true);
    if (between === "list")
      store.applyFrame("m1", sessions([meta({ id: "s2", pid: 10 })]));
    else store.applyFrame("m1", { t: "replayStart" });
    store.applyFrame("m1", sessions([open]));
    // The host keeps nothing of a session that said goodbye: it has a state
    // to replay only once omp is back on it.
    if (between === "replay")
      store.applyFrame("m1", {
        t: "state",
        sessionId: "s1",
        model: "m",
        streaming: false,
        title: "T",
      });
    expect(store.transcriptFor("s1")?.ended).toBe(false);
    expect(store.transcriptFor("s1")?.unexpected).toBeUndefined();
    expect(store.endedSession("s1")).toBeUndefined();
  }
});

test("a session that just said goodbye stays ended when the phone reconnects before the agent's next list", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const open = meta({ id: "s1", pid: 10 });
  store.applyFrame("m1", sessions([open]));
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  store.awaitSnapshots();
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", sessions([open]));
  store.applyFrame("m1", { t: "replayEnd" });
  expect(store.transcriptFor("s1")?.ended).toBe(true);
});

test("a goodbye that comes after its session left the list still tells a stale listing from a resume", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  const open = meta({ id: "s1", pid: 10 });
  store.applyFrame("m1", sessions([open]));
  store.applyFrame("m1", sessions([]));
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  store.applyFrame("m1", sessions([open]));
  expect(store.transcriptFor("s1")?.ended).toBe(true);
});

test("a session never selected still revives when resumed from Past sessions", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1", pid: 10 })]));
  store.applyFrame("m1", { t: "bye", sessionId: "s1" });
  store.applyFrame("m1", sessions([]));
  expect(store.selectedSession()).toBeUndefined();
  store.applyFrame("m1", sessions([meta({ id: "s1", pid: 12 })]));
  expect(store.transcriptFor("s1")?.ended).toBe(false);
});

function catalog(
  sessionId: string,
  over: Partial<ModelCatalogFrame> = {},
): ModelCatalogFrame {
  return { t: "modelCatalog", sessionId, models: [], roles: [], ...over };
}

function model(id: string): ModelCatalogFrame["models"][number] {
  return { id, name: id, provider: id.split("/")[0] ?? id, efforts: [] };
}

/** A session's footer (`state`), as its Collab room or bridge sends it. */
function footer(sessionId: string): UplinkFrame {
  return {
    t: "state",
    sessionId,
    model: "m",
    streaming: false,
    title: "T",
  };
}

test("a configured catalog is never downgraded by a later fallback catalog", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame(
    "m1",
    catalog("a", {
      configured: true,
      models: [model("anthropic/opus-4-8")],
      roles: [{ role: "task", modelId: "q/w", effort: "low" }],
    }),
  );
  // A probe/early load emits a bare fallback — as configured:false AND as an
  // older bundle that omits the flag entirely. Neither may clobber the curated set.
  store.applyFrame(
    "m1",
    catalog("a", { configured: false, models: [model("x/y")] }),
  );
  store.applyFrame("m1", catalog("a", { models: [model("x/y")] }));
  const c = known(store.catalogFor("a"));
  expect(c.models.map((m) => m.id)).toEqual(["anthropic/opus-4-8"]);
  expect(c.roles.map((r) => r.role)).toEqual(["task"]);
  expect(c.configured).toBe(true);
});

test("a fallback catalog applies with no configured one, then a configured one upgrades it", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame(
    "m1",
    catalog("a", { configured: false, models: [model("x/y")] }),
  );
  expect(known(store.catalogFor("a")).models.map((m) => m.id)).toEqual(["x/y"]);
  store.applyFrame(
    "m1",
    catalog("a", { configured: true, models: [model("a/b")] }),
  );
  expect(known(store.catalogFor("a")).models.map((m) => m.id)).toEqual(["a/b"]);
  expect(known(store.catalogFor("a")).configured).toBe(true);
});

test("media frames route through applyFrame to the tool card", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", {
    t: "tool",
    sessionId: "a",
    phase: "end",
    callId: "c1",
    name: "read",
    status: "done",
    preview: "image",
  });
  const raw = "AAECAwQ=";
  store.applyFrame("m1", {
    t: "mediaInit",
    sessionId: "a",
    mediaId: "c1:0",
    anchor: { kind: "tool", callId: "c1" },
    mimeType: "image/png",
    size: 5,
    totalChunks: 1,
  });
  store.applyFrame("m1", {
    t: "mediaChunk",
    sessionId: "a",
    mediaId: "c1:0",
    index: 0,
    data: raw,
  });
  const t = store.transcriptFor("a");
  const tool = t?.entries.find((e) => e.kind === "tool");
  const media = tool?.kind === "tool" ? tool.media?.[0] : undefined;
  expect(media?.status).toBe("ready");
  expect(media?.dataUrl).toBe(`data:image/png;base64,${raw}`);
});

test("an edit's diff routes through applyFrame onto its tool card and stays after a late update", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  const diff = [
    {
      path: "src/a.ts",
      lines: [
        { kind: "del" as const, line: 3, text: "old" },
        { kind: "add" as const, line: 3, text: "new" },
      ],
    },
  ];
  const frame = {
    t: "tool" as const,
    sessionId: "a",
    callId: "e1",
    name: "edit",
    status: "done",
    preview: "src/a.ts",
  };
  store.applyFrame("m1", { ...frame, phase: "end", diff });
  // A replayed update after the end changes nothing, the diff included.
  store.applyFrame("m1", { ...frame, phase: "update", status: "running" });
  const tool = store.transcriptFor("a")?.entries.find((e) => e.kind === "tool");
  expect(tool?.kind === "tool" ? tool.diff : undefined).toEqual(diff);
});

function cutCard(store: AppStore, truncated: boolean): void {
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", {
    t: "tool",
    sessionId: "a",
    phase: "end",
    callId: "c1",
    name: "bash",
    status: "done",
    preview: "line 1",
    ...(truncated ? { truncated: true as const } : {}),
  });
}

function toolOf(store: AppStore) {
  const tool = store.transcriptFor("a")?.entries.find((e) => e.kind === "tool");
  return tool?.kind === "tool" ? tool : undefined;
}

function chunk(index: number, count: number, text: string) {
  return {
    t: "toolOutput" as const,
    sessionId: "a",
    callId: "c1",
    index,
    count,
    text,
  };
}

test("a cut tool output fetched on request assembles through applyFrame, one fetch at a time", () => {
  const store = new AppStore();
  cutCard(store, true);
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  // Asked once: a second tap or draw sends nothing.
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
  store.applyFrame("m1", chunk(0, 2, "line 1\n"));
  expect(toolOf(store)?.output?.status).toBe("loading");
  store.applyFrame("m1", chunk(1, 2, "line 2"));
  expect(toolOf(store)?.output).toMatchObject({
    status: "ready",
    text: "line 1\nline 2",
  });
  // A replayed end keeps the fetched text.
  store.applyFrame("m1", {
    t: "tool",
    sessionId: "a",
    phase: "end",
    callId: "c1",
    name: "bash",
    status: "done",
    preview: "line 1",
    truncated: true,
  });
  expect(toolOf(store)?.output?.text).toBe("line 1\nline 2");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
});

test("a card without truncated cannot fetch, and answers nobody asked for change nothing", () => {
  const store = new AppStore();
  cutCard(store, false);
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
  // Another phone instance's answer is broadcast here too.
  store.applyFrame("m1", chunk(0, 1, "all"));
  store.applyFrame("m1", {
    t: "toolOutputError",
    sessionId: "a",
    callId: "c1",
    code: "expired",
  });
  expect(toolOf(store)?.output).toBeUndefined();
});

test("an expired answer is final", () => {
  const store = new AppStore();
  cutCard(store, true);
  store.claimToolOutputFetch("a", "c1");
  store.applyFrame("m1", {
    t: "toolOutputError",
    sessionId: "a",
    callId: "c1",
    code: "expired",
  });
  expect(toolOf(store)?.output?.status).toBe("expired");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
});

test("a lost chunk or a new socket sends the fetch back to be asked again", () => {
  const store = new AppStore();
  cutCard(store, true);
  store.claimToolOutputFetch("a", "c1");
  store.applyFrame("m1", chunk(0, 3, "a"));
  // Chunk 1 was lost on the host's held queue.
  store.applyFrame("m1", chunk(2, 3, "c"));
  expect(toolOf(store)?.output?.status).toBe("wanted");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  store.applyFrame("m1", chunk(0, 3, "a"));
  store.restartTransfers();
  expect(toolOf(store)?.output?.status).toBe("wanted");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  // Two instances asked at once: the answers interleave.
  for (const i of [0, 0, 1, 1, 2, 2])
    store.applyFrame("m1", chunk(i, 3, "abc"[i] ?? ""));
  expect(toolOf(store)?.output).toMatchObject({ status: "ready", text: "abc" });
});

test("a broken answer costs one more fetch, not one per remaining chunk", () => {
  const store = new AppStore();
  cutCard(store, true);
  store.claimToolOutputFetch("a", "c1");
  store.applyFrame("m1", chunk(0, 5, "a"));
  // Chunk 1 was lost; the rest of that answer is still on its way.
  store.applyFrame("m1", chunk(2, 5, "c"));
  store.applyFrame("m1", chunk(3, 5, "d"));
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
  store.applyFrame("m1", chunk(4, 5, "e"));
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  // Another instance's answer joined midway asks nothing more until it ends.
  store.applyFrame("m1", chunk(3, 5, "d"));
  expect(toolOf(store)?.output?.status).toBe("asked");
  for (const [i, t] of ["a", "b", "c", "d", "e"].entries())
    store.applyFrame("m1", chunk(i, 5, t));
  expect(toolOf(store)?.output).toMatchObject({
    status: "ready",
    text: "abcde",
  });
});

function said(msgId: string, text = msgId) {
  return {
    t: "msg" as const,
    sessionId: "a",
    phase: "end" as const,
    msgId,
    role: "assistant",
    text,
  };
}

function rowIds(store: AppStore): string[] {
  return (store.transcriptFor("a")?.entries ?? []).map((e) =>
    e.kind === "message" ? e.msgId : e.callId,
  );
}

test("older rows the replay left out load above the transcript, in order, a page at a time", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  // The replay sent the newest two of five rows.
  store.applyFrame("m1", {
    t: "transcriptTrimmed",
    sessionId: "a",
    older: 3,
    oldest: "m:r0",
  });
  store.applyFrame("m1", said("r3"));
  store.applyFrame("m1", said("r4"));
  const transcript = () => store.transcriptFor("a") ?? emptyTranscript();
  expect(olderRows(transcript())).toBe("more");

  // Asked once, before the oldest row this phone holds.
  expect(store.claimTranscriptFetch("a")).toBe("m:r3");
  expect(olderRows(transcript())).toBe("loading");
  expect(store.claimTranscriptFetch("a")).toBeUndefined();
  // Another instance's page, for another row, changes nothing here.
  store.applyFrame("m1", {
    t: "transcriptPage",
    sessionId: "a",
    before: "m:r9",
    frames: [said("x")],
    older: 0,
  });
  expect(rowIds(store)).toEqual(["r3", "r4"]);

  store.applyFrame("m1", {
    t: "transcriptPage",
    sessionId: "a",
    before: "m:r3",
    frames: [
      said("r2"),
      {
        t: "tool",
        sessionId: "a",
        phase: "end",
        callId: "c2",
        name: "read",
        status: "done",
        preview: "",
      },
      {
        t: "mediaInit",
        sessionId: "a",
        mediaId: "img",
        anchor: { kind: "tool", callId: "c2" },
        name: "a.png",
        mimeType: "image/png",
        size: 3,
        totalChunks: 1,
        deferred: true,
      },
    ],
    older: 1,
  });
  expect(rowIds(store)).toEqual(["r2", "c2", "r3", "r4"]);
  // The image waits on its card for the reader, as a replayed one does.
  const card = store.transcriptFor("a")?.entries[1];
  expect(card?.kind === "tool" ? card.media?.[0]?.status : undefined).toBe(
    "deferred",
  );
  expect(olderRows(transcript())).toBe("more");

  // A new socket lost the next ask: it can be asked again.
  expect(store.claimTranscriptFetch("a")).toBe("m:r2");
  store.restartTransfers();
  expect(store.claimTranscriptFetch("a")).toBe("m:r2");
  // A page that repeats a row this phone holds adds it once.
  store.applyFrame("m1", {
    t: "transcriptPage",
    sessionId: "a",
    before: "m:r2",
    frames: [said("r0"), said("r1"), said("r3")],
    older: 0,
  });
  expect(rowIds(store)).toEqual(["r0", "r1", "r2", "c2", "r3", "r4"]);
  expect(olderRows(transcript())).toBeUndefined();
  expect(store.claimTranscriptFetch("a")).toBeUndefined();

  // A later replay trims the same way: this phone holds the oldest row.
  store.applyFrame("m1", {
    t: "transcriptTrimmed",
    sessionId: "a",
    older: 3,
    oldest: "m:r0",
  });
  expect(olderRows(transcript())).toBeUndefined();
});

test("a photo sent with a prompt shows in its echo at once, and the host's copy takes it over instead of adding a second", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  const own = { url: "blob:own", name: "IMG_1.jpg", mimeType: "image/jpeg" };
  store.addPendingPrompt("a", "what is this?", "steer", "c1", [
    { ...own, size: 4 },
  ]);
  const bubble = () => {
    const entries = store.transcriptFor("a")?.entries ?? [];
    expect(entries).toHaveLength(1);
    return entries[0]?.kind === "message" ? entries[0] : undefined;
  };
  expect(bubble()?.media).toEqual([
    expect.objectContaining({ status: "ready", dataUrl: "blob:own" }),
  ]);
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "user-9",
    role: "user",
    text: "what is this?",
    clientId: "c1",
  });
  const announce = {
    t: "mediaInit" as const,
    sessionId: "a",
    mediaId: "user-9:0",
    anchor: { kind: "message" as const, msgId: "user-9" },
    mimeType: "image/jpeg",
    size: 4,
    totalChunks: 1,
  };
  store.applyFrame("m1", announce);
  store.applyFrame("m1", {
    t: "mediaChunk",
    sessionId: "a",
    mediaId: "user-9:0",
    index: 0,
    data: "AAAAAA==",
  });
  // A replay's deferred re-announcement, or an error, changes nothing.
  store.applyFrame("m1", { ...announce, deferred: true });
  store.applyFrame("m1", {
    t: "mediaError",
    sessionId: "a",
    mediaId: "user-9:0",
    code: "internal",
  });
  expect(bubble()?.msgId).toBe("user-9");
  expect(bubble()?.media).toEqual([
    expect.objectContaining({
      mediaId: "user-9:0",
      status: "ready",
      dataUrl: "blob:own",
    }),
  ]);
  expect(store.claimMediaFetch("a", "user-9:0")).toBe(false);
});

test("a machine's catalog is cached from any of its sessions, kept across reloads, and dropped on forget", () => {
  const storage = memoryStorage();
  const store = new AppStore(Date.now, new MachineCatalogs(storage));
  store.applyFrame(
    "machine-a",
    sessions([meta({ id: "a1" }), meta({ id: "a2" })]),
  );
  store.applyFrame("machine-b", sessions([meta({ id: "b1" })]));
  // None cached, none heard of yet.
  expect(store.tree().every((m) => m.catalog?.state === "pending")).toBe(true);

  store.applyFrame(
    "machine-a",
    catalog("a2", { models: [model("anthropic/opus")], configured: true }),
  );
  const byId = (s: AppStore, id: string) =>
    s.tree().find((m) => m.machineId === id)?.catalog;
  expect(known(byId(store, "machine-a"))?.models.map((m) => m.id)).toEqual([
    "anthropic/opus",
  ]);
  expect(byId(store, "machine-b")?.state).toBe("pending");

  // A bare fallback catalog from another session never replaces a configured one.
  store.applyFrame(
    "machine-a",
    catalog("a1", { models: [model("x/fallback")] }),
  );
  expect(known(byId(store, "machine-a"))?.models.map((m) => m.id)).toEqual([
    "anthropic/opus",
  ]);

  // A newer configured catalog does.
  store.applyFrame(
    "machine-a",
    catalog("a1", { models: [model("anthropic/sonnet")], configured: true }),
  );
  const reloaded = new AppStore(Date.now, new MachineCatalogs(storage));
  reloaded.applyFrame("machine-a", sessions([]));
  expect(known(byId(reloaded, "machine-a"))?.models.map((m) => m.id)).toEqual([
    "anthropic/sonnet",
  ]);

  reloaded.forgetMachine("machine-a");
  const afterForget = new AppStore(Date.now, new MachineCatalogs(storage));
  afterForget.applyFrame("machine-a", sessions([]));
  expect(byId(afterForget, "machine-a")?.state).toBe("pending");
});

test("a session relisted in a new process ends the old process's running calls", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "s1", pid: 10 })]));
  const call = (callId: string, phase: "start" | "end") =>
    store.applyFrame("m1", {
      t: "tool",
      sessionId: "s1",
      phase,
      callId,
      name: "bash",
      status: phase === "start" ? "running" : "done",
      preview: "make",
    });
  call("c1", "start");
  call("c2", "start");
  call("c2", "end");
  const status = () =>
    store
      .transcriptFor("s1")
      ?.entries.flatMap((e) =>
        e.kind === "tool" ? [[e.callId, e.status, e.done]] : [],
      );
  // The same process listed again changes nothing.
  store.applyFrame("m1", sessions([meta({ id: "s1", pid: 10 })]));
  expect(status()).toEqual([
    ["c1", "running", false],
    ["c2", "done", true],
  ]);
  // No bye came, yet the new pid means the old process is gone.
  store.applyFrame("m1", sessions([meta({ id: "s1", pid: 11 })]));
  expect(status()).toEqual([
    ["c1", "interrupted", true],
    ["c2", "done", true],
  ]);
  // The new process's replay of the call does not reopen it.
  call("c1", "start");
  expect(status()?.[0]).toEqual(["c1", "interrupted", true]);
});

test("a machine's transcripts are loading from its replay start until its replay end, and the end redraws", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", { t: "replayStart" });
  // The list is in, the history is not: a session still has nothing to show.
  store.applyFrame("m1", sessions([meta({ id: "s1" })]));
  expect(store.tree()[0]?.replaying).toBe(true);
  expect(store.tree()[0]?.syncing).toBeUndefined();
  let redraws = 0;
  store.subscribe(() => {
    redraws += 1;
  });
  store.applyFrame("m1", { t: "replayEnd" });
  expect(store.tree()[0]?.replaying).toBeUndefined();
  // An empty session has no frame of its own to redraw it as ready.
  expect(redraws).toBe(1);
});

test("a transcript is known once a replay from its machine that lists it ends, or listed after one on the same link; a lost link, a return or a resume waits for the next replay", () => {
  const store = new AppStore();
  const list = (...more: SessionMeta[]): void =>
    store.applyFrame("m1", sessions([meta({ id: "a" }), ...more]));
  const replay = (...more: SessionMeta[]): void => {
    store.applyFrame("m1", { t: "replayStart" });
    list(...more);
    store.applyFrame("m1", { t: "replayEnd" });
  };
  store.setMachineList(["m1"]);
  // The live list lands before the replay: the session's frames may still
  // be on their way.
  list();
  expect(store.transcriptKnown("a")).toBe(false);
  store.applyFrame("m1", { t: "replayStart" });
  list();
  expect(store.transcriptKnown("a")).toBe(false);
  store.applyFrame("m1", { t: "replayEnd" });
  expect(store.transcriptKnown("a")).toBe(true);
  // Started at the desk after it: every frame of it reaches this phone.
  list(meta({ id: "b" }));
  expect(store.transcriptKnown("b")).toBe(true);

  // The link drops: what is listed before the next replay ends is not known,
  // and what was known stays known.
  store.awaitSnapshots();
  list(meta({ id: "c" }));
  expect(store.transcriptKnown("a")).toBe(true);
  expect(store.transcriptKnown("c")).toBe(false);
  // A fresh start from this device is empty from its start.
  store.beginSpawn({ machineId: "m1", cwd: "/home/me/proj", spawnId: "n1" });
  list(meta({ id: "c" }), meta({ id: "d", spawnId: "n1" }));
  store.clearSpawn();
  expect(store.transcriptKnown("d")).toBe(true);
  replay(meta({ id: "c" }));
  expect(store.transcriptKnown("c")).toBe(true);

  // One it resumes brings its history after its listing.
  store.beginSpawn({
    machineId: "m1",
    cwd: "/home/me/proj",
    spawnId: "n2",
    resume: "e",
  });
  list(meta({ id: "e" }));
  store.clearSpawn();
  expect(store.transcriptKnown("e")).toBe(false);

  // The relay stops listing the machine, then lists it again.
  store.setMachineList([]);
  store.setMachineList(["m1"]);
  list(meta({ id: "f" }));
  expect(store.transcriptKnown("f")).toBe(false);
  replay(meta({ id: "f" }));
  expect(store.transcriptKnown("f")).toBe(true);

  store.forgetMachine("m1");
  expect(store.transcriptKnown("a")).toBe(false);
});

test("a host-agent's build comes with each replayStart; one that says none clears it, and forgetting drops it", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  expect(store.machineBuild("m1")).toBeUndefined();
  let redraws = 0;
  store.subscribe(() => {
    redraws += 1;
  });
  store.applyFrame("m1", {
    t: "replayStart",
    build: "1a2b3c4",
    version: "0.4.0",
  });
  expect(store.machineBuild("m1")).toEqual({
    build: "1a2b3c4",
    version: "0.4.0",
  });
  expect(redraws).toBe(1);
  // The same words again change nothing to redraw.
  store.applyFrame("m1", {
    t: "replayStart",
    build: "1a2b3c4",
    version: "0.4.0",
  });
  expect(redraws).toBe(1);
  // An agent that restarted on another commit.
  store.applyFrame("m1", {
    t: "replayStart",
    build: "9f8e7d6",
    version: "0.4.0",
  });
  expect(store.machineBuild("m1")?.build).toBe("9f8e7d6");
  // An older agent names nothing: nothing stale stays.
  store.applyFrame("m1", { t: "replayStart" });
  expect(store.machineBuild("m1")).toBeUndefined();
  store.applyFrame("m1", { t: "replayStart", version: "0.3.0" });
  expect(store.machineBuild("m1")).toEqual({ version: "0.3.0" });
  store.forgetMachine("m1");
  expect(store.machineBuild("m1")).toBeUndefined();
});

test("a sessions snapshot enters the store without icon glyphs in titles", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame(
    "m1",
    sessions([
      meta({
        id: "a",
        title: "\u{F05D1} ALGROW: Assess Algrow MCP limits change",
      }),
    ]),
  );
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.title).toBe(
    "ALGROW: Assess Algrow MCP limits change",
  );
});

test("a live title from a state frame is shown without icon glyphs", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a", title: "old" })]));
  store.applyFrame("m1", {
    t: "state",
    sessionId: "a",
    model: "m",
    streaming: false,
    title: "\u{F05D1} \uFE0F Fresh title",
  });
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.title).toBe("Fresh title");
  expect(store.transcriptFor("a")?.title).toBe("Fresh title");
});

test("a replay frees the fetches an answer was lost for while the socket stayed up (a host-agent restart)", () => {
  const store = new AppStore();
  store.setMachineList(["m1", "m2"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m2", sessions([meta({ id: "b" })]));
  const replay = (id: string) => {
    store.applyFrame("m1", { t: "replayStart" });
    store.applyFrame("m1", sessions([meta({ id: "a" })]));
    store.applyFrame("m1", {
      t: "transcriptTrimmed",
      sessionId: "a",
      older: 3,
      oldest: "m:r0",
    });
    store.applyFrame("m1", said("r3"));
    store.applyFrame("m1", {
      t: "tool",
      sessionId: "a",
      phase: "end",
      callId: "c1",
      name: "bash",
      status: "done",
      preview: "line 1",
      truncated: true,
    });
    store.applyFrame("m1", {
      t: "mediaInit",
      sessionId: "a",
      mediaId: "img",
      anchor: { kind: "message", msgId: "r3" },
      mimeType: "image/png",
      size: 5,
      totalChunks: 1,
      deferred: true,
    });
    store.applyFrame("m1", { t: "replayEnd", syncId: id, queued: [] });
  };
  const transcript = () => store.transcriptFor("a") ?? emptyTranscript();
  replay("sync-1");
  expect(olderRows(transcript())).toBe("more");

  // Another machine's session with a fetch of its own out.
  store.applyFrame("m2", {
    t: "msg",
    sessionId: "b",
    phase: "end",
    msgId: "r1",
    role: "assistant",
    text: "r1",
  });
  store.applyFrame("m2", {
    t: "tool",
    sessionId: "b",
    phase: "end",
    callId: "c9",
    name: "bash",
    status: "done",
    preview: "x",
    truncated: true,
  });
  expect(store.claimToolOutputFetch("b", "c9")).toBe(true);

  expect(store.claimTranscriptFetch("a")).toBe("m:r3");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  expect(store.claimMediaFetch("a", "img")).toBe(true);
  expect(olderRows(transcript())).toBe("loading");

  // The host-agent restarted: its answers are lost, the socket never closed,
  // and a fresh replay arrives.
  replay("sync-2");
  expect(olderRows(transcript())).toBe("more");
  expect(store.claimTranscriptFetch("a")).toBe("m:r3");
  expect(store.claimToolOutputFetch("a", "c1")).toBe(true);
  expect(store.claimMediaFetch("a", "img")).toBe(true);

  // Another machine's replay leaves this machine's claims alone.
  store.applyFrame("m2", { t: "replayStart" });
  store.applyFrame("m2", { t: "replayEnd", syncId: "x", queued: [] });
  expect(store.claimTranscriptFetch("a")).toBeUndefined();
  expect(store.claimToolOutputFetch("a", "c1")).toBe(false);
  expect(store.claimMediaFetch("a", "img")).toBe(false);

  // The other machine's own replay freed its fetch; this machine's does not.
  expect(store.claimToolOutputFetch("b", "c9")).toBe(true);
  store.applyFrame("m1", { t: "replayStart" });
  expect(store.claimToolOutputFetch("b", "c9")).toBe(false);
});

test("a refused prompt is not adopted by a later desk message with the same text; its bubble keeps Resend", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", said("a1", "Shall I go ahead?"));
  store.addPendingPrompt("a", "continue", "followUp", "cid-phone");
  store.failPrompt("cid-phone");
  const users = () =>
    (store.transcriptFor("a")?.entries ?? []).flatMap((e) =>
      e.kind === "message" && e.role === "user"
        ? [{ msgId: e.msgId, clientId: e.clientId, failed: e.failed }]
        : [],
    );
  expect(users()).toEqual([
    { msgId: expect.any(String), clientId: "cid-phone", failed: true },
  ]);

  // The user types the same word at the desk: a host message with no clientId.
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "user-desk-1",
    role: "user",
    text: "continue",
  });
  expect(users()).toEqual([
    { msgId: expect.any(String), clientId: "cid-phone", failed: true },
    { msgId: "user-desk-1", clientId: undefined, failed: undefined },
  ]);
  expect(store.failedPrompt("a", "cid-phone")).toMatchObject({
    text: "continue",
  });

  // A pending prompt is still adopted by text, for a host that names no clientId.
  store.addPendingPrompt("a", "go on", "followUp", "cid-2");
  store.applyFrame("m1", {
    t: "msg",
    sessionId: "a",
    phase: "end",
    msgId: "user-2",
    role: "user",
    text: "go on",
  });
  expect(users().filter((u) => u.msgId === "user-2")).toHaveLength(1);
  expect(users()).toHaveLength(3);
});

test("a wait seen at the desk stops flagging its session, live and in a later replay; the next wait flags it again", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" }), meta({ id: "b" })]));
  const wait = { t: "attention", sessionId: "a", reason: "idle" } as const;

  store.applyFrame("m1", { ...wait, at: 10 });
  expect(store.needsAttention("a")).toBe(true);
  store.applyFrame("m1", { t: "deskSeen", sessionId: "a", at: 10 });
  expect(store.needsAttention("a")).toBe(false);

  // A reconnect's replay names the seen wait ahead of it.
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", sessions([meta({ id: "a" }), meta({ id: "b" })]));
  store.applyFrame("m1", { t: "deskSeen", sessionId: "a", at: 10 });
  store.applyFrame("m1", { ...wait, at: 10 });
  store.applyFrame("m1", { t: "replayEnd" });
  expect(store.needsAttention("a")).toBe(false);

  store.applyFrame("m1", { ...wait, at: 20 });
  expect(store.needsAttention("a")).toBe(true);
  // A seen mark for an earlier wait leaves the one showing.
  store.applyFrame("m1", { t: "deskSeen", sessionId: "a", at: 10 });
  expect(store.needsAttention("a")).toBe(true);
});

test("a machine's spawn targets come with each replayStart in the tree; one that says none clears them, and forgetting drops them", () => {
  const store = new AppStore();
  store.applyFrame("m1", sessions([]));
  store.applyFrame("m2", sessions([]));
  const targetsOf = (id: string) =>
    store.tree().find((machine) => machine.machineId === id)?.spawnTargets;
  expect(targetsOf("m1")).toBeUndefined();

  const spawnTargets: SpawnTargets = {
    default: "vscode",
    available: ["terminal", "vscode"],
  };
  store.applyFrame("m1", { t: "replayStart", spawnTargets });
  expect(targetsOf("m1")).toEqual(spawnTargets);
  expect(targetsOf("m2")).toBeUndefined();
  // The agent lost its VS Code handler.
  store.applyFrame("m1", {
    t: "replayStart",
    spawnTargets: { default: "terminal", available: ["terminal"] },
  });
  expect(targetsOf("m1")).toEqual({
    default: "terminal",
    available: ["terminal"],
  });
  // An older agent in its place says nothing: nothing stale stays.
  store.applyFrame("m1", { t: "replayStart" });
  expect(targetsOf("m1")).toBeUndefined();
  store.applyFrame("m1", { t: "replayStart", spawnTargets });
  store.forgetMachine("m1");
  store.applyFrame("m1", sessions([]));
  expect(targetsOf("m1")).toBeUndefined();
});

test("a session's /clear reaches its transcript: the rows from before it go, a replay after it rebuilds only the new ones", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", { ...said("r1"), at: 1_000 });
  store.applyFrame("m1", { ...said("r2"), at: 2_000 });
  store.applyFrame("m1", { t: "transcriptCleared", sessionId: "a", at: 3_000 });
  expect(rowIds(store)).toEqual([]);
  store.applyFrame("m1", { ...said("r3"), at: 4_000 });
  // A replay names the clear first, then the rows it keeps.
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", sessions([meta({ id: "a" })]));
  store.applyFrame("m1", { t: "transcriptCleared", sessionId: "a", at: 3_000 });
  store.applyFrame("m1", { ...said("r3"), at: 4_000 });
  store.applyFrame("m1", { t: "replayEnd" });
  expect(rowIds(store)).toEqual(["r3"]);
});

test("a machine this phone must pair with again leaves nothing pending: its sessions and its machine have no catalog to wait for", () => {
  const store = new AppStore(Date.now, new MachineCatalogs(memoryStorage()));
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "a", controls: [] })]));
  expect(store.catalogFor("a").state).toBe("pending");
  store.markUnpaired("m1");
  expect(store.catalogFor("a")).toEqual({
    state: "ready",
    value: { models: [], roles: [] },
  });
  expect(store.tree().find((m) => m.machineId === "m1")?.catalog).toEqual({
    state: "ready",
    value: undefined,
  });
});

test("an agent that names no features may predate usage frames: its replay's end answers usage", () => {
  const store = new AppStore();
  store.setMachineList(["old", "new"]);
  store.applyFrame("old", { t: "replayStart" });
  store.applyFrame("new", { t: "replayStart", features: ["agentChat"] });
  for (const id of ["old", "new"]) {
    store.applyFrame(id, sessions([]));
    store.applyFrame(id, { t: "replayEnd" });
  }
  // The current agent's reading is still on its way.
  expect(store.usage().state).toBe("pending");
  store.applyFrame("new", { t: "usage", checkedAt: 1, reports: [] });
  expect(store.usage()).toEqual({
    state: "ready",
    value: { accounts: [], failures: [] },
  });
});

test("a session without omp-remote's bridge waits for no catalog, only for its footer, and a catalog sent before its session is listed waits for the listing", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "bare" })]));
  // Its footer says its effort: the chip waits for it.
  expect(store.catalogFor("bare").state).toBe("pending");
  store.applyFrame("m1", footer("bare"));
  expect(store.catalogFor("bare").state).toBe("ready");

  // A Collab room's bridge sends its catalog; the room is listed a poll later.
  store.applyFrame("m1", catalog("room", { models: [model("a/b")] }));
  store.applyFrame("m1", sessions([meta({ id: "bare" })]));
  store.applyFrame(
    "m1",
    sessions([meta({ id: "bare" }), meta({ id: "room", controls: [] })]),
  );
  expect(known(store.catalogFor("room")).models.map((m) => m.id)).toEqual([
    "a/b",
  ]);
  // Once listed, a snapshot without it takes its catalog.
  store.applyFrame("m1", sessions([meta({ id: "bare" })]));
  store.applyFrame(
    "m1",
    sessions([meta({ id: "bare" }), meta({ id: "room", controls: [] })]),
  );
  expect(store.catalogFor("room").state).toBe("pending");
});

test("a session with no catalog of its own gets its machine's cached models to name its model by, never to pick from", () => {
  const catalogs = new MachineCatalogs(memoryStorage());
  catalogs.observe("m1", {
    models: [
      model("a/one"),
      { ...model("b/two"), name: "Two" },
      { ...model("c/two"), name: "Two (C)" },
    ],
    roles: [],
  });
  const store = new AppStore(Date.now, catalogs);
  store.setMachineList(["m1"]);
  store.applyFrame("m1", sessions([meta({ id: "bare" })]));
  store.applyFrame("m1", footer("bare"));
  const none = known(store.catalogFor("bare"));
  expect(none.models).toEqual([]);
  const models = none.machineModels ?? [];
  // By catalog id, by the id within its provider, by name.
  expect(namedModel(models, "a/one")?.id).toBe("a/one");
  expect(namedModel(models, "one")?.id).toBe("a/one");
  expect(namedModel(models, "Two (C)")?.id).toBe("c/two");
  // Two providers serve "two": not guessed.
  expect(namedModel(models, "two")).toBeUndefined();
  // One none per cached catalog: a view comparing draws sees no change.
  expect(store.catalogFor("bare")).toBe(store.catalogFor("bare"));
});

test("a session listed where no catalog can come keeps that none once its bridge connects, until the bridge's catalog lands", () => {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  // A restarted host-agent lists the Collab room before its bridge is back.
  store.applyFrame("m1", sessions([meta({ id: "room" })]));
  store.applyFrame("m1", footer("room"));
  store.applyFrame("m1", sessions([meta({ id: "room", controls: [] })]));
  expect(store.catalogFor("room").state).toBe("ready");
  store.applyFrame("m1", catalog("room", { models: [model("a/b")] }));
  expect(known(store.catalogFor("room")).models.map((m) => m.id)).toEqual([
    "a/b",
  ]);
});
