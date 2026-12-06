import { expect, test } from "bun:test";
import type { SessionMeta } from "@omp-remote/protocol";
import {
  type MachineSessions,
  assembleTree,
  filterTree,
} from "../src/core/session-tree";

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

test("groups sessions machine -> project -> session and sorts each level", () => {
  const machines: MachineSessions[] = [
    {
      machineId: "machine-b",
      label: "machine-b",
      sessions: [
        meta({ id: "b", project: "quant", startedAt: 200 }),
        meta({ id: "a", project: "quant", startedAt: 100 }),
        meta({ id: "c", project: "coral", startedAt: 50 }),
      ],
    },
    {
      machineId: "machine-a",
      label: "machine-a",
      sessions: [meta({ id: "d", project: "web", startedAt: 10 })],
    },
  ];

  const tree = assembleTree(machines);

  // machines sorted by label
  expect(tree.map((m) => m.label)).toEqual(["machine-a", "machine-b"]);

  const tower = tree[1];
  if (!tower) throw new Error("missing machine");
  // projects sorted by name
  expect(tower.projects.map((p) => p.project)).toEqual(["coral", "quant"]);
  // sessions within a project sorted by startedAt
  const quant = tower.projects.find((p) => p.project === "quant");
  expect(quant?.sessions.map((s) => s.id)).toEqual(["a", "b"]);
});

test("breaks a startedAt tie by session id for a total, stable order", () => {
  const machines: MachineSessions[] = [
    {
      machineId: "m",
      label: "m",
      sessions: [
        meta({ id: "z", project: "p", startedAt: 5 }),
        meta({ id: "a", project: "p", startedAt: 5 }),
      ],
    },
  ];
  const tree = assembleTree(machines);
  expect(tree[0]?.projects[0]?.sessions.map((s) => s.id)).toEqual(["a", "z"]);
});

test("a machine with no sessions yields an empty project list, not a crash", () => {
  const tree = assembleTree([{ machineId: "m", label: "m", sessions: [] }]);
  expect(tree).toEqual([{ machineId: "m", label: "m", projects: [] }]);
});

test("input order does not affect output order (no accidental Map ordering)", () => {
  const startedAt: Record<string, number> = { a: 30, b: 20, c: 10 };
  const build = (ids: string[]): MachineSessions[] => [
    {
      machineId: "m",
      label: "m",
      sessions: ids.map((id) =>
        meta({ id, project: id, startedAt: startedAt[id] }),
      ),
    },
  ];
  const forward = assembleTree(build(["a", "b", "c"]));
  const reverse = assembleTree(build(["c", "b", "a"]));
  expect(forward).toEqual(reverse);
});

const YT = "D:\\YouTube";
const wt = (name: string) => `${YT}\\.worktrees\\${name}`;

test("worktree sessions sit under their repo's header, not one header each", () => {
  const tree = assembleTree([
    {
      machineId: "m",
      label: "m",
      sessions: [
        meta({ id: "main", cwd: YT, project: "YouTube", startedAt: 1 }),
        meta({
          id: "a",
          cwd: wt("hm-all-day"),
          project: "hm-all-day",
          repo: "YouTube",
          worktree: "hm-all-day",
          startedAt: 2,
        }),
        meta({
          id: "b",
          cwd: wt("am-orcas-humpbacks"),
          project: "am-orcas-humpbacks",
          repo: "YouTube",
          worktree: "am-orcas-humpbacks",
          startedAt: 3,
        }),
        meta({ id: "other", cwd: "/x/vs", project: "vs", startedAt: 1 }),
      ],
    },
  ]);
  expect(tree[0]?.projects.map((p) => p.project)).toEqual(["YouTube", "vs"]);
  const youtube = tree[0]?.projects[0];
  expect(youtube?.sessions.map((s) => s.id)).toEqual(["main", "a", "b"]);
  expect(youtube?.sessions.map((s) => s.worktree)).toEqual([
    undefined,
    "hm-all-day",
    "am-orcas-humpbacks",
  ]);
});

test("a host that sends no repo is read from its .worktrees path", () => {
  const tree = assembleTree([
    {
      machineId: "m",
      label: "m",
      sessions: [
        meta({ id: "a", cwd: wt("hm-all-day"), project: "hm-all-day" }),
        meta({
          id: "b",
          cwd: `${wt("hm-hunter")}\\scripts`,
          project: "scripts",
        }),
        meta({ id: "c", cwd: YT, project: "YouTube" }),
      ],
    },
  ]);
  expect(tree[0]?.projects.map((p) => p.project)).toEqual(["YouTube"]);
  const sessions = tree[0]?.projects[0]?.sessions ?? [];
  expect(sessions.map((s) => [s.id, s.repo, s.worktree])).toEqual([
    ["a", "YouTube", "hm-all-day"],
    ["b", "YouTube", "hm-hunter"],
    ["c", undefined, undefined],
  ]);
});

test("a host's own repo wins over the path", () => {
  const tree = assembleTree([
    {
      machineId: "m",
      label: "m",
      sessions: [
        meta({
          id: "a",
          cwd: wt("x"),
          project: "x",
          repo: "RealRepo",
          worktree: "x",
        }),
      ],
    },
  ]);
  expect(tree[0]?.projects[0]?.project).toBe("RealRepo");
});

test("pinned and recently ended worktree sessions keep their worktree", () => {
  const a = meta({ id: "a", cwd: wt("pin-me"), project: "pin-me" });
  const gone = meta({ id: "g", cwd: wt("old-one"), project: "old-one" });
  const tree = assembleTree(
    [
      {
        machineId: "m",
        label: "m",
        sessions: [a],
        ended: [{ session: gone, endedAt: 5 }],
      },
    ],
    (_machine, id) => (id === "a" ? { pinned: true } : undefined),
  );
  expect(tree[0]?.projects[0]).toMatchObject({ pinned: true });
  expect(tree[0]?.projects[0]?.sessions[0]?.worktree).toBe("pin-me");
  expect(tree[0]?.ended?.[0]?.session).toMatchObject({
    repo: "YouTube",
    worktree: "old-one",
  });
});

test("the filter finds a session by its worktree or repo name", () => {
  const tree = assembleTree([
    {
      machineId: "m",
      label: "m",
      sessions: [
        meta({
          id: "a",
          title: "Cut",
          cwd: wt("hm-all-day"),
          project: "hm-all-day",
        }),
        meta({
          id: "b",
          title: "Cut",
          cwd: wt("am-orcas"),
          project: "am-orcas",
        }),
      ],
    },
  ]);
  const found = filterTree(tree, "hm-all");
  expect(found[0]?.projects[0]?.sessions.map((s) => s.id)).toEqual(["a"]);
  const byRepo = filterTree(tree, "youtube");
  expect(byRepo[0]?.projects[0]?.sessions.map((s) => s.id)).toEqual(["a", "b"]);
});
