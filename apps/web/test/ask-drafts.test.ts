import { expect, test } from "bun:test";
import type { InteractionPayload, SessionMeta } from "@omp-remote/protocol";
import {
  ASK_DRAFTS_KEY,
  ASK_DRAFTS_MAX,
  ASK_GONE_MS,
  type AskAnswers,
  AskDrafts,
} from "../src/core/ask-drafts";
import {
  DRAFT_MAX_AGE_MS,
  type DraftStorage,
} from "../src/core/composer-drafts";
import { AppStore } from "../src/core/store";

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

const ASK: InteractionPayload = {
  kind: "ask",
  questions: [
    {
      question: "Which branch?",
      options: [{ label: "main" }, { label: "dev" }],
    },
  ],
};
const Q1 = { sessionId: "s1", id: "ask-1" };
const typed = (text: string): AskAnswers => ({
  step: 0,
  answers: [{ picks: ["1"], text }],
  cards: [],
});

/** Kept answers over a storage a reload would read again, and a clock. */
function device() {
  const storage = new MemoryStorage();
  const clock = { now: 1_000_000 };
  const open = () => new AskDrafts(storage, () => clock.now);
  return { storage, clock, open };
}

test("answers read back for the same question only: another one under the same id gets none", () => {
  const { open } = device();
  expect(open().set(Q1, ASK, typed("from tag v2"), "desk")).toBe(true);
  expect(open().get(Q1, ASK)).toMatchObject(typed("from tag v2"));
  expect(open().get({ ...Q1, sessionId: "s2" }, ASK)).toBeUndefined();
  // omp numbers its requests from 1 again in a new process.
  expect(
    open().get(Q1, { kind: "ask", questions: [{ question: "Deploy now?" }] }),
  ).toBeUndefined();
});

test("answers go after seven days, and past the limit the one edited longest ago goes first", () => {
  const { open, clock } = device();
  const asks = open();
  for (let i = 0; i <= ASK_DRAFTS_MAX; i += 1)
    asks.set({ sessionId: "s1", id: `q${i}` }, ASK, typed(`${i}`));
  expect(asks.get({ sessionId: "s1", id: "q0" }, ASK)).toBeUndefined();
  expect(asks.get({ sessionId: "s1", id: "q1" }, ASK)).toBeDefined();
  clock.now += DRAFT_MAX_AGE_MS + 1;
  expect(asks.get({ sessionId: "s1", id: "q1" }, ASK)).toBeUndefined();
});

test("an entry that does not parse is dropped on its own; denied or full storage loses only what it would keep", () => {
  const { open, storage } = device();
  open().set(Q1, ASK, typed("keep me"));
  const kept: unknown[] = JSON.parse(storage.getItem(ASK_DRAFTS_KEY) ?? "[]");
  storage.setItem(ASK_DRAFTS_KEY, JSON.stringify([{ id: 7 }, ...kept]));
  expect(open().get(Q1, ASK)).toMatchObject(typed("keep me"));
  for (const junk of ["{not json", "{}", "null"]) {
    storage.setItem(ASK_DRAFTS_KEY, junk);
    expect(open().get(Q1, ASK)).toBeUndefined();
  }
  const refuse = (): never => {
    throw new Error("denied");
  };
  const denied = new AskDrafts({
    getItem: refuse,
    setItem: refuse,
    removeItem: refuse,
  });
  expect(denied.get(Q1, ASK)).toBeUndefined();
  expect(denied.set(Q1, ASK, typed("x"))).toBe(false);
  denied.remove(Q1);
});

const SESSION: SessionMeta = {
  id: "s1",
  cwd: "/p/a",
  project: "a",
  model: "m",
  title: "s1",
  pid: 1,
  startedAt: 1,
};

/** A store on machine `desk`, listing s1 with question ask-1 half answered. */
function asking() {
  const at = device();
  const store = new AppStore(() => at.clock.now);
  store.setAskDrafts(at.open());
  store.setMachineList(["desk"]);
  store.applyFrame("desk", { t: "sessions", sessions: [SESSION] });
  const ask = () =>
    store.applyFrame("desk", { t: "interaction", ...Q1, payload: ASK });
  /** A complete replay from the machine, with the question or without. */
  const replay = (waits: boolean) => {
    store.applyFrame("desk", { t: "replayStart" });
    store.applyFrame("desk", { t: "sessions", sessions: [SESSION] });
    if (waits) ask();
    store.applyFrame("desk", { t: "replayEnd" });
  };
  ask();
  at.open().set(Q1, ASK, typed("half"), "desk");
  return { ...at, store, ask, replay, kept: () => at.open().get(Q1, ASK) };
}

test("answers go when their question is answered here or elsewhere, or its session says goodbye", () => {
  const here = asking();
  here.store.dismissInteraction("s1", "ask-1");
  expect(here.kept()).toBeUndefined();
  expect(here.storage.items.has(ASK_DRAFTS_KEY)).toBe(false);

  const elsewhere = asking();
  elsewhere.store.applyFrame("desk", {
    t: "interactionEnd",
    ...Q1,
    reason: "resolved",
  });
  expect(elsewhere.kept()).toBeUndefined();

  const ended = asking();
  ended.store.applyFrame("desk", { t: "bye", sessionId: "s1" });
  expect(ended.kept()).toBeUndefined();
});

test("answers outlive a machine out of reach and a restarted host-agent's first replay, and go once a replay has long come without their question", () => {
  const { store, clock, ask, replay, kept } = asking();
  store.setMachineList([]);
  clock.now += ASK_GONE_MS * 5;
  expect(kept()).toBeDefined();
  store.setMachineList(["desk"]);
  replay(true);
  expect(kept()).toBeDefined();
  // The restarted host-agent replays before the bridge asks again.
  replay(false);
  clock.now += 5_000;
  ask();
  expect(kept()).toBeDefined();
  replay(true);
  clock.now += ASK_GONE_MS * 5;
  expect(kept()).toBeDefined();
  // Answered at the desk while the phone was away.
  replay(false);
  clock.now += ASK_GONE_MS + 1;
  expect(kept()).toBeUndefined();
});
