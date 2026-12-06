import { expect, test } from "bun:test";
import {
  COMPOSER_DRAFTS_KEY,
  ComposerDrafts,
  DRAFT_MAX_AGE_MS,
  type DraftStorage,
} from "../src/core/composer-drafts";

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

const A = { machineId: "desk", sessionId: "s1" };
const B = { machineId: "laptop", sessionId: "s1" };

test("each machine's session keeps its own draft, and a fresh instance reads it back", () => {
  const storage = new MemoryStorage();
  const drafts = new ComposerDrafts(storage);
  expect(drafts.set(A, "refactor the parser")).toBe(true);
  expect(drafts.set(B, "check the laptop")).toBe(true);

  const reloaded = new ComposerDrafts(storage);
  expect(reloaded.get(A)).toBe("refactor the parser");
  expect(reloaded.get(B)).toBe("check the laptop");
  expect(reloaded.get({ machineId: "desk", sessionId: "s2" })).toBeUndefined();
});

test("clearing the last draft removes the storage key; blank text counts as cleared", () => {
  const storage = new MemoryStorage();
  const drafts = new ComposerDrafts(storage);
  drafts.set(A, "one");
  drafts.set(B, "two");
  expect(drafts.set(A, "")).toBe(true);
  expect(drafts.get(A)).toBeUndefined();
  expect(drafts.get(B)).toBe("two");
  expect(drafts.set(B, "  \n ")).toBe(true);
  expect(storage.items.has(COMPOSER_DRAFTS_KEY)).toBe(false);
});

test("a draft older than seven days is dropped on read and on the next write", () => {
  const storage = new MemoryStorage();
  let now = 1_000_000;
  const drafts = new ComposerDrafts(storage, () => now);
  drafts.set(A, "old idea");
  now += DRAFT_MAX_AGE_MS;
  expect(drafts.get(A)).toBe("old idea");
  drafts.set(B, "fresh");

  now += 1;
  expect(drafts.get(A)).toBeUndefined();
  drafts.set(B, "fresh, edited");
  const stored = JSON.parse(storage.items.get(COMPOSER_DRAFTS_KEY) ?? "{}");
  expect(Object.keys(stored)).toEqual(["laptop:s1"]);
});

test("malformed storage counts as no drafts and the next save replaces it", () => {
  const storage = new MemoryStorage();
  const drafts = new ComposerDrafts(storage);
  for (const junk of [
    "{not json",
    "[1,2]",
    JSON.stringify({ "desk:s1": { text: 7, at: 1 } }),
  ]) {
    storage.setItem(COMPOSER_DRAFTS_KEY, junk);
    expect(drafts.get(A)).toBeUndefined();
  }
  expect(drafts.set(A, "start over")).toBe(true);
  expect(drafts.get(A)).toBe("start over");
});

test("denied storage reads as empty and a refused write reports false", () => {
  const denied: DraftStorage = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  const drafts = new ComposerDrafts(denied);
  expect(drafts.get(A)).toBeUndefined();
  expect(drafts.set(A, "kept in memory")).toBe(false);
});
