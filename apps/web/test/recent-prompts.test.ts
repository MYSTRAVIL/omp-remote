import { expect, test } from "bun:test";
import {
  RECENT_PROMPTS_KEY,
  RECENT_PROMPTS_MAX,
  RECENT_PROMPT_MAX_CHARS,
  RecentPrompts,
  type RecentStorage,
} from "../src/core/recent-prompts";

function memoryStorage(): RecentStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

test("a reload sees the prompts sent before it, newest first", () => {
  const storage = memoryStorage();
  const recent = new RecentPrompts(storage);
  recent.add("first");
  recent.add("second");
  expect(new RecentPrompts(storage).list()).toEqual(["second", "first"]);
});

test("sending a kept prompt again moves it to the front without a copy", () => {
  const recent = new RecentPrompts(memoryStorage());
  recent.add("run the tests");
  recent.add("fix lint");
  recent.add("  run the tests\n");
  expect(recent.list()).toEqual(["run the tests", "fix lint"]);
});

test("keeps only the newest prompts past the limit", () => {
  const recent = new RecentPrompts(memoryStorage());
  for (let i = 0; i < RECENT_PROMPTS_MAX + 5; i += 1) recent.add(`p${i}`);
  const list = recent.list();
  expect(list).toHaveLength(RECENT_PROMPTS_MAX);
  expect(list[0]).toBe(`p${RECENT_PROMPTS_MAX + 4}`);
  expect(list.at(-1)).toBe("p5");
});

test("a blank send (photos only) is not kept", () => {
  const recent = new RecentPrompts(memoryStorage());
  recent.add("kept");
  recent.add("   \n");
  expect(recent.list()).toEqual(["kept"]);
});

test("a prompt at the size limit is kept; a longer one is not", () => {
  const recent = new RecentPrompts(memoryStorage());
  const atLimit = "a".repeat(RECENT_PROMPT_MAX_CHARS);
  recent.add(atLimit);
  recent.add(`${atLimit}b`);
  expect(recent.list()).toEqual([atLimit]);
});

test("corrupt or wrong-shaped storage counts as no prompts, and a send replaces it", () => {
  for (const raw of ["{not json", '{"a":1}', "[1,2]"]) {
    const storage = memoryStorage();
    storage.map.set(RECENT_PROMPTS_KEY, raw);
    const recent = new RecentPrompts(storage);
    expect(recent.list()).toEqual([]);
    recent.add("fresh");
    expect(recent.list()).toEqual(["fresh"]);
  }
});

test("denied storage loses the list but never throws", () => {
  const recent = new RecentPrompts({
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  });
  recent.add("lost");
  expect(recent.list()).toEqual([]);
});
