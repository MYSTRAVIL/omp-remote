import { expect, test } from "bun:test";
import { TOOL_OUTPUT_RETAIN_BYTES, ToolOutputs } from "../src/tool-outputs";

test("the default budget is 2 MiB per session", () => {
  expect(TOOL_OUTPUT_RETAIN_BYTES).toBe(2 * 1024 * 1024);
  const outputs = new ToolOutputs();
  const half = "x".repeat(TOOL_OUTPUT_RETAIN_BYTES / 2);
  expect(outputs.keep("s", "a", half)).toBe(true);
  expect(outputs.keep("s", "b", half)).toBe(true);
  // A third byte over the budget pushes the oldest out.
  expect(outputs.keep("s", "c", "y")).toBe(true);
  expect(outputs.get("s", "a")).toBeUndefined();
  expect(outputs.get("s", "b")).toBe(half);
});

test("the oldest outputs give way, sessions keep their own budgets, and UTF-8 bytes count", () => {
  const outputs = new ToolOutputs(10);
  expect(outputs.keep("s", "a", "aaaa")).toBe(true);
  expect(outputs.keep("s", "b", "bbbb")).toBe(true);
  expect(outputs.keep("other", "x", "x".repeat(10))).toBe(true);
  // "é" is two bytes: 4 + 4 + 4 > 10, so "a" goes and "b" stays.
  expect(outputs.keep("s", "c", "éé")).toBe(true);
  expect(outputs.get("s", "a")).toBeUndefined();
  expect(outputs.get("s", "b")).toBe("bbbb");
  expect(outputs.get("s", "c")).toBe("éé");
  expect(outputs.get("other", "x")).toBe("x".repeat(10));

  // Kept again (a rejoin snapshot re-sends a call), "b" turns newest, so the
  // next eviction takes "c" first.
  expect(outputs.keep("s", "b", "bbbb")).toBe(true);
  expect(outputs.keep("s", "d", "dddd")).toBe(true);
  expect(outputs.get("s", "c")).toBeUndefined();
  expect(outputs.get("s", "b")).toBe("bbbb");
  expect(outputs.get("s", "d")).toBe("dddd");
});

test("an output over the whole budget is not kept, and replaces no older copy", () => {
  const outputs = new ToolOutputs(10);
  expect(outputs.keep("s", "a", "aaaa")).toBe(true);
  expect(outputs.keep("s", "b", "b".repeat(11))).toBe(false);
  expect(outputs.get("s", "b")).toBeUndefined();
  expect(outputs.get("s", "a")).toBe("aaaa");
  // The same call grown past the budget forgets its earlier copy.
  expect(outputs.keep("s", "a", "a".repeat(11))).toBe(false);
  expect(outputs.get("s", "a")).toBeUndefined();
  // And the budget it held is free again.
  expect(outputs.keep("s", "c", "c".repeat(10))).toBe(true);
});

test("drop forgets one session's outputs only", () => {
  const outputs = new ToolOutputs();
  outputs.keep("s", "a", "aaaa");
  outputs.keep("t", "a", "tttt");
  outputs.drop("s");
  expect(outputs.get("s", "a")).toBeUndefined();
  expect(outputs.get("t", "a")).toBe("tttt");
});
