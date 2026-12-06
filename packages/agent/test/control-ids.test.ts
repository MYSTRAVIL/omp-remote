import { expect, test } from "bun:test";
import { ControlIds } from "../src/control-ids";

const MINUTE = 60 * 1000;

test("an id is first once; a repeat is not, for ten minutes", () => {
  let now = 0;
  const ids = new ControlIds(() => now);
  expect(ids.first("a")).toBe(true);
  expect(ids.first("a")).toBe(false);
  expect(ids.first("b")).toBe(true);
  now = 10 * MINUTE;
  expect(ids.first("a")).toBe(false);
  now = 10 * MINUTE + 1;
  expect(ids.first("a")).toBe(true);
});

test("the record keeps the newest 1024 ids", () => {
  const ids = new ControlIds(() => 0);
  for (let i = 0; i <= 1024; i++) expect(ids.first(`id${i}`)).toBe(true);
  // The oldest went to make room; the rest are still known.
  expect(ids.first("id1")).toBe(false);
  expect(ids.first("id1024")).toBe(false);
  expect(ids.first("id0")).toBe(true);
});
