import { describe, expect, test } from "bun:test";
import { findMatches, locate, stepMatch } from "../src/core/text-search";

describe("transcript search", () => {
  test("finds every occurrence, ignoring case, in order", () => {
    expect(findMatches("Error: error ERROR", "error")).toEqual([
      { start: 0, end: 5 },
      { start: 7, end: 12 },
      { start: 13, end: 18 },
    ]);
    // Non-ASCII letters fold too.
    expect(findMatches("Ärger ärger", "ÄRGER")).toHaveLength(2);
  });

  test("a query is literal text, not a pattern", () => {
    expect(findMatches("a.b axb (x) [y]", "a.b")).toEqual([
      { start: 0, end: 3 },
    ]);
    expect(findMatches("call f(x) and [y]", "f(x)")).toEqual([
      { start: 5, end: 9 },
    ]);
    expect(findMatches("1+1=2 11", "1+1")).toHaveLength(1);
  });

  test("an empty or blank query finds nothing", () => {
    expect(findMatches("anything", "")).toEqual([]);
    expect(findMatches("a  b", "  ")).toEqual([]);
  });

  test("matches do not overlap", () => {
    expect(findMatches("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  test("a match across pieces maps to its first and last piece", () => {
    // "say **hello** world" renders as "say ", "hello", " world".
    const lengths = [4, 5, 6];
    const [match] = findMatches("say hello world", "lo wo");
    if (!match) throw new Error("no match");
    expect(locate(lengths, match.start, false)).toEqual({
      piece: 1,
      offset: 3,
    });
    expect(locate(lengths, match.end, true)).toEqual({ piece: 2, offset: 3 });
  });

  test("a boundary starts the next piece and ends the previous one", () => {
    const lengths = [4, 5, 6];
    // "hello" is exactly piece 1.
    expect(locate(lengths, 4, false)).toEqual({ piece: 1, offset: 0 });
    expect(locate(lengths, 9, true)).toEqual({ piece: 1, offset: 5 });
    // An empty piece is never where a range starts or ends.
    expect(locate([3, 0, 3], 3, false)).toEqual({ piece: 2, offset: 0 });
    expect(locate([3, 0, 3], 3, true)).toEqual({ piece: 0, offset: 3 });
  });

  test("next and previous wrap around", () => {
    expect(stepMatch(-1, 3, 1)).toBe(0);
    expect(stepMatch(-1, 3, -1)).toBe(2);
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(1, 3, 1)).toBe(2);
    // A stale index (the transcript shrank) starts over.
    expect(stepMatch(7, 3, 1)).toBe(0);
    expect(stepMatch(0, 0, 1)).toBe(-1);
  });
});
