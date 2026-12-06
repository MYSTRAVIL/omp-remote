import { expect, test } from "bun:test";
import { displayTitle } from "../src/display-title";

test("drops a Nerd Font glyph from the start of a title", () => {
  expect(
    displayTitle("\u{F05D1} ALGROW: Assess Algrow MCP limits change"),
  ).toBe("ALGROW: Assess Algrow MCP limits change");
});

test("drops Private Use Area code points of the BMP and both supplementary planes", () => {
  expect(
    displayTitle("a\uE000b\uF8FFc\u{F0000}d\u{FFFFD}e\u{100000}f\u{10FFFD}g"),
  ).toBe("abcdefg");
});

test("collapses the whitespace a removed glyph leaves and trims", () => {
  expect(displayTitle("  \uE0A0   fix \uE0B0  the\t\nbug  ")).toBe(
    "fix the bug",
  );
});

test("drops a variation selector left with nothing to modify", () => {
  expect(displayTitle("\u{F05D1}\uFE0F build")).toBe("build");
  expect(displayTitle("\u{F05D1} \uFE0F build")).toBe("build");
  expect(displayTitle("\uFE0F build")).toBe("build");
});

test("keeps a variation selector that modifies kept text, and other text as it is", () => {
  expect(displayTitle("\u2764\uFE0F love")).toBe("\u2764\uFE0F love");
  expect(displayTitle("fix: 日本語 \u{1F600} ok")).toBe(
    "fix: 日本語 \u{1F600} ok",
  );
});

test("a title of only glyphs is empty", () => {
  expect(displayTitle("\u{F05D1}\uE000 ")).toBe("");
  expect(displayTitle("")).toBe("");
});
