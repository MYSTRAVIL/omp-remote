import { expect, test } from "bun:test";
import type { ControlFrame, SessionMeta } from "@omp-remote/protocol";
import {
  DRAFT_MAX_AGE_MS,
  type DraftStorage,
} from "../src/core/composer-drafts";
import { RecentlyEnded } from "../src/core/recent-ended";
import { resendPrompt } from "../src/core/resend";
import { AppStore } from "../src/core/store";
import {
  UNSENT_PROMPTS_KEY,
  UNSENT_PROMPTS_MAX,
  UnsentPrompts,
} from "../src/core/unsent-prompts";

class MemoryStorage implements DraftStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const meta = (id: string, over: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  cwd: "/p/a",
  project: "a",
  model: "m",
  title: id,
  pid: 1,
  startedAt: 1,
  ...over,
});

/** The app as it starts on this device: a store over what storage holds, its
 *  machine listing `rows`. */
function load(storage: DraftStorage, ...rows: SessionMeta[]): AppStore {
  const store = new AppStore(
    Date.now,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new RecentlyEnded(storage),
  );
  store.setUnsentPrompts(new UnsentPrompts(storage));
  store.setMachineList(["m1"]);
  store.applyFrame("m1", { t: "sessions", sessions: rows });
  return store;
}

/** A user row omp has, naming the prompt it came from when `clientId` does. */
const userRow = (sessionId: string, text: string, clientId?: string) => ({
  t: "msg" as const,
  sessionId,
  phase: "end" as const,
  msgId: `u-${text}`,
  role: "user",
  text,
  ...(clientId === undefined ? {} : { clientId }),
});

/** Each entry of the session as its bubble reads: waiting `?`, failed `!`. */
const rowsOf = (store: AppStore, sessionId = "s1"): string[] =>
  (store.transcriptFor(sessionId)?.entries ?? []).map((e) =>
    e.kind === "message"
      ? `${e.text}${e.pending ? " ?" : e.failed ? " !" : ""}`
      : e.callId,
  );

test("a message sent before the app closed shows as not delivered after a restart, below the history, and is sent only by its Resend, under the same id and mode", async () => {
  const storage = new MemoryStorage();
  const command = { name: "skill", args: "with a log" };
  const first = load(storage, meta("s1"));
  first.addPendingPrompt("s1", "sent in a tunnel", "steer", "c1");
  first.addPendingPrompt("s1", "/skill with a log", "aside", "c2", [], command);

  const store = load(storage, meta("s1"));
  expect(rowsOf(store)).toEqual(["sent in a tunnel !", "/skill with a log !"]);
  // It is not waiting on anything: an update may go in.
  expect(store.hasUnkeptEcho()).toBe(false);
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", { t: "sessions", sessions: [meta("s1")] });
  store.applyFrame("m1", userRow("s1", "from yesterday"));
  store.applyFrame("m1", { t: "replayEnd" });
  expect(rowsOf(store)).toEqual([
    "from yesterday",
    "sent in a tunnel !",
    "/skill with a log !",
  ]);
  // What comes next goes below them, as below any other bubble.
  store.applyFrame("m1", userRow("s1", "from the desk"));
  expect(rowsOf(store).at(-1)).toBe("from the desk");

  const sent: ControlFrame[] = [];
  const outcome = await resendPrompt(
    {
      store,
      upload: () => Promise.reject(new Error("nothing to upload")),
      send: (frame) => {
        sent.push(frame);
        return true;
      },
      confirmWithoutPhotos: async () => false,
    },
    "s1",
    "c2",
  );
  expect(outcome).toBe("sent");
  expect(sent).toEqual([
    {
      t: "prompt",
      sessionId: "s1",
      text: "/skill with a log",
      mode: "aside",
      command,
      clientId: "c2",
    },
  ]);
  expect(rowsOf(store).at(-1)).toBe("/skill with a log ?");
  // Closed again before omp has it: still kept. Once omp has it, it is gone.
  expect(rowsOf(load(storage, meta("s1")))).toContain("/skill with a log !");
  store.applyFrame("m1", userRow("s1", "/skill with a log", "c2"));
  expect(rowsOf(load(storage, meta("s1")))).toEqual(["sent in a tunnel !"]);
});

test("a kept message omp has after all becomes omp's own row, never a second one; one omp still holds waits again", () => {
  const storage = new MemoryStorage();
  const first = load(storage, meta("s1"));
  for (const id of ["taken", "held", "lost"])
    first.addPendingPrompt("s1", id, "followUp", id);

  const store = load(storage, meta("s1"));
  store.applyFrame("m1", { t: "replayStart" });
  store.applyFrame("m1", userRow("s1", "taken", "taken"));
  store.applyFrame("m1", { t: "replayEnd", queued: ["held"] });
  expect(rowsOf(store)).toEqual(["taken", "lost !", "held ?"]);
  expect(
    new UnsentPrompts(storage).list().map((prompt) => prompt.clientId),
  ).toEqual(["lost", "held"]);

  // An older host names no prompt: the words confirm a waiting one.
  store.addPendingPrompt("s1", "by its words", "followUp", "worded");
  store.applyFrame("m1", userRow("s1", "by its words"));
  expect(storage.getItem(UNSENT_PROMPTS_KEY)).not.toContain("by its words");
});

test("a kept message whose row waits further back goes once that page is loaded", () => {
  const storage = new MemoryStorage();
  load(storage, meta("s1")).addPendingPrompt("s1", "old", "followUp", "c1");
  const store = load(storage, meta("s1"));
  store.applyFrame("m1", {
    t: "transcriptTrimmed",
    sessionId: "s1",
    older: 1,
    oldest: "m:u-old",
  });
  store.applyFrame("m1", userRow("s1", "new"));
  const before = store.claimTranscriptFetch("s1");
  if (before === undefined) throw new Error("nothing older to load");
  store.applyFrame("m1", {
    t: "transcriptPage",
    sessionId: "s1",
    before,
    frames: [userRow("s1", "old", "c1")],
    older: 0,
  });
  expect(rowsOf(store)).toEqual(["old", "new"]);
  expect(storage.items.has(UNSENT_PROMPTS_KEY)).toBe(false);
});

test("photos do not survive a restart: the resend asks before it sends the text alone, and a message of photos only has nothing to send", async () => {
  const storage = new MemoryStorage();
  const photo = {
    url: "blob:1",
    name: "a.png",
    mimeType: "image/png",
    size: 1,
  };
  const first = load(storage, meta("s1"));
  first.addPendingPrompt("s1", "what breed?", "followUp", "c1", [photo]);
  first.addPendingPrompt("s1", "", "followUp", "c2", [photo]);
  // Its photos live only in the page: an update waits for them.
  expect(first.hasUnkeptEcho()).toBe(true);

  const store = load(storage, meta("s1"));
  const sent: ControlFrame[] = [];
  let asked = 0;
  let answer = false;
  const resend = (clientId: string) =>
    resendPrompt(
      {
        store,
        upload: async () => "resource",
        send: (frame) => {
          sent.push(frame);
          return true;
        },
        confirmWithoutPhotos: async () => {
          asked += 1;
          return answer;
        },
      },
      "s1",
      clientId,
    );
  expect(await resend("c1")).toBe("cancelled");
  expect(await resend("c2")).toBe("photos-lost");
  expect(sent).toEqual([]);
  answer = true;
  expect(await resend("c1")).toBe("sent");
  expect(asked).toBe(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty("attachments");
  expect(store.hasUnkeptEcho()).toBe(false);
});

test("a kept message follows its session to the id omp moved it to, and stays with one that ended", () => {
  const storage = new MemoryStorage();
  const first = load(storage, meta("s1"), meta("s9"));
  first.addPendingPrompt("s1", "still unsent", "followUp", "c1");
  first.addPendingPrompt("s9", "for the dead one", "followUp", "c9");

  const store = load(storage, meta("s1"), meta("s9"));
  // Still listed, the old id keeps it: another omp runs it.
  const moved = meta("s2", { movedFrom: "s1" });
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [meta("s1"), meta("s9"), moved],
  });
  expect(rowsOf(store, "s1")).toEqual(["still unsent !"]);
  store.applyFrame("m1", { t: "sessions", sessions: [moved] });
  expect(rowsOf(store, "s1")).toEqual([]);
  expect(rowsOf(store, "s2")).toEqual(["still unsent !"]);
  store.select("s9");
  expect(store.transcriptFor("s9")?.ended).toBe(true);
  expect(rowsOf(store, "s9")).toEqual(["for the dead one !"]);

  // After a restart both are where they were shown last.
  const again = load(storage, moved);
  expect(rowsOf(again, "s2")).toEqual(["still unsent !"]);
  again.select("s9");
  expect(again.selectedSession()?.id).toBe("s9");
  expect(rowsOf(again, "s9")).toEqual(["for the dead one !"]);
});

test("two tabs keep each other's messages, and either drops one omp has", () => {
  const storage = new MemoryStorage();
  const one = load(storage, meta("s1"));
  const two = load(storage, meta("s1"));
  one.addPendingPrompt("s1", "from one", "followUp", "c1");
  two.addPendingPrompt("s1", "from two", "followUp", "c2");
  const kept = () =>
    new UnsentPrompts(storage).list().map((prompt) => prompt.text);
  expect(kept()).toEqual(["from two", "from one"]);
  two.applyFrame("m1", userRow("s1", "from one", "c1"));
  expect(kept()).toEqual(["from two"]);
  two.forgetMachine("m1");
  expect(kept()).toEqual([]);
});

test("a discarded message is gone for good: not back after a reload or another tab's writes, and gone from the other tab too", () => {
  const storage = new MemoryStorage();
  const first = load(storage, meta("s1"));
  for (const id of ["unwanted", "wanted"])
    first.addPendingPrompt("s1", id, "followUp", id);
  // One still waiting is not discarded: omp may have it.
  first.discardPrompt("s1", "unwanted");
  expect(rowsOf(first)).toEqual(["unwanted ?", "wanted ?"]);

  const one = load(storage, meta("s1"));
  const two = load(storage, meta("s1"));
  one.discardPrompt("s1", "unwanted");
  expect(rowsOf(one)).toEqual(["wanted !"]);
  two.addPendingPrompt("s1", "from two", "followUp", "c3");
  expect(rowsOf(load(storage, meta("s1")))).toEqual(["wanted !", "from two !"]);
  // The browser tells the other tab that the kept messages changed.
  two.followUnsentPrompts();
  expect(rowsOf(two)).toEqual(["wanted !", "from two ?"]);
  expect(two.failedPrompt("s1", "unwanted")).toBeUndefined();

  // omp had it after all: its row shows as any other, once.
  for (const store of [one, two])
    store.applyFrame("m1", userRow("s1", "unwanted", "unwanted"));
  expect(rowsOf(one)).toEqual(["unwanted", "wanted !"]);
  expect(rowsOf(two)).toEqual(["wanted !", "unwanted", "from two ?"]);
});

test("a message goes after seven days, and past the limit the oldest goes first", () => {
  const storage = new MemoryStorage();
  let now = 1_000_000;
  const unsent = new UnsentPrompts(storage, () => now);
  const prompt = {
    machineId: "m1",
    sessionId: "s1",
    text: "hi",
    mode: "steer" as const,
    attachments: false,
  };
  for (let i = 0; i <= UNSENT_PROMPTS_MAX; i += 1)
    unsent.put({ ...prompt, clientId: `c${i}` });
  expect(unsent.list()).toHaveLength(UNSENT_PROMPTS_MAX);
  expect(unsent.list().at(-1)?.clientId).toBe("c1");
  now += DRAFT_MAX_AGE_MS + 1;
  expect(unsent.list()).toEqual([]);
});

test("corrupt entries are dropped one by one; with storage denied or full a waiting message holds an update back", () => {
  const storage = new MemoryStorage();
  load(storage, meta("s1")).addPendingPrompt("s1", "good", "steer", "c1");
  const kept: unknown[] = JSON.parse(storage.getItem(UNSENT_PROMPTS_KEY) ?? "");
  storage.setItem(
    UNSENT_PROMPTS_KEY,
    JSON.stringify([{ clientId: "x" }, null, ...kept]),
  );
  expect(rowsOf(load(storage, meta("s1")))).toEqual(["good !"]);
  for (const junk of ["{", "{}", "7"]) {
    storage.setItem(UNSENT_PROMPTS_KEY, junk);
    expect(rowsOf(load(storage, meta("s1")))).toEqual([]);
  }

  const full = new MemoryStorage();
  full.setItem = () => {
    throw new Error("quota");
  };
  const store = load(full, meta("s1"));
  store.addPendingPrompt("s1", "only here", "steer", "c1");
  expect(rowsOf(store)).toEqual(["only here ?"]);
  expect(store.hasUnkeptEcho()).toBe(true);
  store.applyFrame("m1", userRow("s1", "only here", "c1"));
  expect(store.hasUnkeptEcho()).toBe(false);
});
