import { expect, test } from "bun:test";
import {
  pastSessionMatches,
  projectName,
} from "../src/ui/dialogs/past-sessions";

const FIX = { title: "Fix the Login Flow", cwd: "C:\\work\\omp-remote\\" };
const DOCS = { title: "Write docs", cwd: "/home/me/Projects/Notes" };

test("the filter matches a past session's title or project folder, in any case, and a blank one matches all", () => {
  expect(projectName(FIX.cwd)).toBe("omp-remote");
  expect(projectName(DOCS.cwd)).toBe("Notes");

  expect(pastSessionMatches(FIX, "login")).toBe(true);
  expect(pastSessionMatches(FIX, "  LOGIN flow ")).toBe(true);
  expect(pastSessionMatches(FIX, "OMP-REM")).toBe(true);
  expect(pastSessionMatches(DOCS, "notes")).toBe(true);
  expect(pastSessionMatches(DOCS, "login")).toBe(false);
  // The rest of the path is not the project's name.
  expect(pastSessionMatches(DOCS, "home")).toBe(false);
  expect(pastSessionMatches(FIX, "work")).toBe(false);

  for (const blank of ["", "   "]) {
    expect(pastSessionMatches(FIX, blank)).toBe(true);
    expect(pastSessionMatches(DOCS, blank)).toBe(true);
  }
});
