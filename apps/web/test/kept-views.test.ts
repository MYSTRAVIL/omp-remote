import { expect, test } from "bun:test";
import { KEPT_VIEWS, keptViews } from "../src/ui/shell/kept-views";

/** Views a..f opened in that order, each shown once, the latest last. */
const VIEWS = ["a", "b", "c", "d", "e", "f"];
const inOrder = new Map(VIEWS.map((id, at) => [id, at + 1]));
const all = (): boolean => true;
const none = (): boolean => false;

test("the open view and the three shown last before it stay, in the order they were opened", () => {
  expect(KEPT_VIEWS).toBe(3);
  expect(
    keptViews({
      views: VIEWS,
      open: "f",
      shownAt: inOrder,
      listed: all,
      held: none,
    }),
  ).toEqual(["c", "d", "e", "f"]);

  // Switching back to an old one: it is the open one; the three shown last
  // before it stay, and nothing moves.
  const back = new Map(inOrder).set("a", 7);
  expect(
    keptViews({
      views: VIEWS,
      open: "a",
      shownAt: back,
      listed: all,
      held: none,
    }),
  ).toEqual(["a", "d", "e", "f"]);
});

test("a view holding a draft or an upload stays past the limit; one that holds nothing goes", () => {
  const asked: string[] = [];
  const kept = keptViews({
    views: VIEWS,
    open: "f",
    shownAt: inOrder,
    listed: all,
    held: (id) => {
      asked.push(id);
      return id === "a";
    },
  });
  expect(kept).toEqual(["a", "c", "d", "e", "f"]);
  // Only the views past the limit are asked: asking flushes their draft.
  expect(asked.sort()).toEqual(["a", "b"]);
});

test("a view whose session left the list goes, held or not, unless it is open; a new open view joins at the end", () => {
  const listed = (id: string): boolean => id !== "e" && id !== "f";
  expect(
    keptViews({
      views: ["e", "f"],
      open: "f",
      shownAt: inOrder,
      listed,
      held: all,
    }),
  ).toEqual(["f"]);
  expect(
    keptViews({
      views: ["a", "b"],
      open: "g",
      shownAt: new Map([...inOrder, ["g", 9]]),
      listed: all,
      held: none,
    }),
  ).toEqual(["a", "b", "g"]);
  // No session open: the three shown last stay.
  expect(
    keptViews({
      views: VIEWS,
      open: undefined,
      shownAt: inOrder,
      listed: all,
      held: none,
    }),
  ).toEqual(["d", "e", "f"]);
});
