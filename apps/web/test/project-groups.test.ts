import { expect, test } from "bun:test";
import type { KnownProject } from "../src/core/launch-preferences";
import { filterGroups, groupProjects } from "../src/core/project-groups";

const project = (cwd: string, over: Partial<KnownProject> = {}) => ({
  cwd,
  project: cwd.split(/[\\/]/).pop() ?? cwd,
  ...over,
});

/** Each group as its name, checkout paths and worktree names. */
const shape = (projects: readonly KnownProject[]) =>
  groupProjects(projects).map((group) => ({
    name: group.name,
    checkouts: group.checkouts.map((item) => item.cwd),
    worktrees: group.worktrees.map((entry) => entry.name),
  }));

test("worktrees go under their repo beside its main checkout, by host names, path convention or a worktrees folder below a remembered checkout", () => {
  expect(
    shape([
      project("C:\\src\\omp\\overnight\\runs\\a\\worktrees\\web-shell"),
      project("/srv/zam"),
      project("C:\\src\\omp"),
      project("/elsewhere/feature", { repo: "omp", worktree: "feature" }),
      project("/p/dots/.worktrees/routing"),
      project("C:\\src\\omp\\apps\\web"),
    ]),
  ).toEqual([
    { name: "dots", checkouts: [], worktrees: ["routing"] },
    {
      name: "omp",
      checkouts: ["C:\\src\\omp"],
      worktrees: ["feature", "web-shell"],
    },
    // A plain subfolder is its own project, not a worktree.
    { name: "web", checkouts: ["C:\\src\\omp\\apps\\web"], worktrees: [] },
    { name: "zam", checkouts: ["/srv/zam"], worktrees: [] },
  ]);
});

test("the worktrees-folder fallback ignores case and separators, and picks the nearest checkout", () => {
  expect(
    shape([
      project("C:/Src/Omp"),
      project("c:\\src\\omp\\nested"),
      project("c:\\src\\omp\\nested\\worktrees\\one"),
    ]).find((group) => group.name === "nested"),
  ).toEqual({
    name: "nested",
    checkouts: ["c:\\src\\omp\\nested"],
    worktrees: ["one"],
  });
});

test("search keeps a repo's matching directories, matching on repo name, worktree name or path", () => {
  const groups = groupProjects([
    project("/src/omp"),
    project("/x/web-shell", { repo: "omp", worktree: "web-shell" }),
    project("/x/integration", { repo: "omp", worktree: "integration" }),
    project("/srv/zam"),
  ]);
  const names = (query: string) =>
    filterGroups(groups, query).map((group) => [
      group.name,
      ...group.checkouts.map((item) => item.project),
      ...group.worktrees.map((entry) => entry.name),
    ]);
  expect(names("shell")).toEqual([["omp", "web-shell"]]);
  expect(names("OMP")).toEqual([["omp", "omp", "integration", "web-shell"]]);
  expect(names("srv")).toEqual([["zam", "zam"]]);
  expect(names("omp zam")).toEqual([]);
  expect(filterGroups(groups, "  ")).toBe(groups);
});
