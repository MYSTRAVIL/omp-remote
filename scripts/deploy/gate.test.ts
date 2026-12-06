import { expect, test } from "bun:test";
import { evaluateGate } from "./gate";

const clean = { porcelain: "", branch: "master", force: false };

test("a clean tree on master with no live match is allowed", () => {
  expect(evaluateGate(clean)).toEqual({ allowed: true, problems: [] });
  expect(
    evaluateGate({ ...clean, liveSw: "cache-old1234", sha: "abc1234" }),
  ).toEqual({ allowed: true, problems: [] });
});

test("a dirty tree stops the deploy", () => {
  const res = evaluateGate({
    ...clean,
    porcelain: " M apps/web/src/main.ts\n",
  });
  expect(res.allowed).toBe(false);
  expect(res.problems).toHaveLength(1);
  expect(res.problems[0]).toContain("dirty");
});

test("a branch other than master, or a detached HEAD, stops the deploy", () => {
  for (const branch of ["feature/x", "HEAD"]) {
    const res = evaluateGate({ ...clean, branch });
    expect(res.allowed).toBe(false);
    expect(res.problems[0]).toContain(`'${branch}'`);
  }
});

test("a build whose sha is already in the live sw.js stops the deploy", () => {
  const res = evaluateGate({
    ...clean,
    liveSw: 'const n="omp-remote-shell-"+"0f4c020";',
    sha: "0f4c020",
  });
  expect(res.allowed).toBe(false);
  expect(res.problems[0]).toContain("already live");
});

test("--force allows the deploy and still reports every problem", () => {
  const res = evaluateGate({
    porcelain: "?? x",
    branch: "work",
    force: true,
    liveSw: "0f4c020",
    sha: "0f4c020",
  });
  expect(res.allowed).toBe(true);
  expect(res.problems).toHaveLength(3);
});

test("a preview build skips the branch check but not the dirty check", () => {
  expect(
    evaluateGate({ ...clean, branch: "work", preview: true }).allowed,
  ).toBe(true);
  expect(
    evaluateGate({ ...clean, branch: "work", preview: true, porcelain: "M a" })
      .allowed,
  ).toBe(false);
});
