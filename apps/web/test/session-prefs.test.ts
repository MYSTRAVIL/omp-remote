import { expect, test } from "bun:test";
import type { SessionMeta, SessionsFrame } from "@omp-remote/protocol";
import { SessionListCache } from "../src/core/session-list-cache";
import {
  SESSION_PREFS_KEY,
  SESSION_PREFS_MAX,
  SessionPrefs,
} from "../src/core/session-prefs";
import { PINNED_PROJECT, assembleTree } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";

/** A Map-backed `localStorage` stand-in that outlives any one reader. */
function storage(items = new Map<string, string>()) {
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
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

test("a pin and a name survive a reload; unpinning and a blank name forget the session", () => {
  const browser = storage();
  const prefs = new SessionPrefs(browser);
  expect(prefs.setPinned("m1", "s1", true)).toBe(true);
  expect(prefs.rename("m1", "s1", "  Release notes  ")).toBe(true);

  // A fresh read of storage, as on the next page load.
  expect(new SessionPrefs(browser).get("m1", "s1")).toMatchObject({
    pinned: true,
    name: "Release notes",
  });

  const later = new SessionPrefs(browser);
  later.setPinned("m1", "s1", false);
  expect(new SessionPrefs(browser).get("m1", "s1")?.pinned).toBeUndefined();
  later.rename("m1", "s1", "   ");
  expect(new SessionPrefs(browser).get("m1", "s1")).toBeUndefined();
  expect(new SessionPrefs(browser).all.size).toBe(0);
});

test("a change in one tab keeps what another tab stored meanwhile", () => {
  const browser = storage();
  const first = new SessionPrefs(browser);
  const second = new SessionPrefs(browser);
  first.setPinned("m1", "a", true);
  second.rename("m1", "b", "Other tab");
  // `second` loaded before `first` pinned "a": its write must not drop the pin.
  const reread = new SessionPrefs(browser);
  expect(reread.get("m1", "a")?.pinned).toBe(true);
  expect(reread.get("m1", "b")?.name).toBe("Other tab");
  // And a rename in one tab keeps the pin the other tab set on that session.
  second.rename("m1", "a", "Named");
  expect(new SessionPrefs(browser).get("m1", "a")).toMatchObject({
    pinned: true,
    name: "Named",
  });
});

test("unreadable or malformed storage reads as nothing pinned or renamed", () => {
  for (const raw of [
    "not json",
    JSON.stringify(["s1"]),
    JSON.stringify({ m1: { s1: { pinned: "yes", at: 1 } } }),
    JSON.stringify({ m1: { s1: { name: 5, at: 1 } } }),
  ]) {
    const prefs = new SessionPrefs(
      storage(new Map([[SESSION_PREFS_KEY, raw]])),
    );
    expect(prefs.all.size).toBe(0);
  }
  const denied = new SessionPrefs({
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  });
  // The change still holds for this load, and the caller learns it was not saved.
  expect(denied.setPinned("m1", "s1", true)).toBe(false);
  expect(denied.rename("m1", "s2", "Kept")).toBe(false);
  expect(denied.get("m1", "s1")?.pinned).toBe(true);
  expect(denied.get("m1", "s2")?.name).toBe("Kept");
});

test("past the cap the least recently changed session is forgotten", () => {
  let now = 0;
  const browser = storage();
  const prefs = new SessionPrefs(browser, () => now);
  for (let i = 0; i <= SESSION_PREFS_MAX; i++) {
    now = i;
    prefs.setPinned("m1", `s${i}`, true);
  }
  const reread = new SessionPrefs(browser);
  expect(reread.get("m1", "s0")).toBeUndefined();
  expect(reread.get("m1", "s1")?.pinned).toBe(true);
  expect(reread.get("m1", `s${SESSION_PREFS_MAX}`)?.pinned).toBe(true);
});

test("pinned sessions form the first block of their machine, out of their projects", () => {
  const tree = assembleTree(
    [
      {
        machineId: "m1",
        label: "desk",
        sessions: [
          meta({ id: "a", project: "web", startedAt: 3 }),
          meta({ id: "b", project: "api", startedAt: 2 }),
          meta({ id: "c", project: "api", startedAt: 1 }),
          // A project literally called "Pinned" is still a project.
          meta({ id: "d", project: PINNED_PROJECT, startedAt: 4 }),
        ],
      },
      {
        machineId: "m2",
        label: "laptop",
        sessions: [meta({ id: "a2", project: "web" })],
      },
    ],
    (machineId, sessionId) =>
      machineId === "m1" && (sessionId === "a" || sessionId === "c")
        ? { pinned: true }
        : // Prefs are per machine: "a2" on m2 is untouched.
          undefined,
  );
  expect(
    tree[0]?.projects.map((p) => [
      p.project,
      p.pinned === true,
      p.sessions.map((s) => s.id),
    ]),
  ).toEqual([
    [PINNED_PROJECT, true, ["c", "a"]],
    ["Pinned", false, ["d"]],
    ["api", false, ["b"]],
  ]);
  // "web" had only the pinned "a", so it is gone from the project groups.
  expect(tree[1]?.projects.map((p) => p.project)).toEqual(["web"]);
});

test("the store shows this device's names and pins in its tree, but caches the sessions' own titles", () => {
  const cacheStorage = storage();
  const store = new AppStore(
    Date.now,
    undefined,
    new SessionListCache(cacheStorage),
  );
  store.applyFrame(
    "m1",
    sessions([
      meta({ id: "s1", title: "Fix login", project: "api" }),
      meta({ id: "s2", title: "Docs", project: "api" }),
    ]),
  );
  const browser = storage();
  const prefs = new SessionPrefs(browser);
  prefs.setPinned("m1", "s2", true);
  prefs.rename("m1", "s1", "Auth bug");
  store.setSessionPrefs(prefs.all);

  const projects = store.tree()[0]?.projects ?? [];
  expect(
    projects.map((p) => [p.pinned === true, p.sessions.map((s) => s.title)]),
  ).toEqual([
    [true, ["Docs"]],
    [false, ["Auth bug"]],
  ]);
  expect(store.sessionPref("s1")?.name).toBe("Auth bug");
  expect(store.sessionPref("s2")?.pinned).toBe(true);
  expect(store.sessionPref("unknown")).toBeUndefined();

  // A new snapshot keeps the overlay, and the cache never holds the name.
  store.applyFrame(
    "m1",
    sessions([meta({ id: "s1", title: "Fix login v2", project: "api" })]),
  );
  expect(store.tree()[0]?.projects[0]?.sessions[0]?.title).toBe("Auth bug");
  const cached = [...cacheStorage.items.values()].join("");
  expect(cached).toContain("Fix login v2");
  expect(cached).not.toContain("Auth bug");
});
