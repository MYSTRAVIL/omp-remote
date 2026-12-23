import { expect, test } from "bun:test";
import { EntryTree, type TreeRow } from "../src/core/entry-tree";
import type { TreeNode } from "../src/core/rewind";

const KINDS = {
  u: "user",
  a: "assistant",
  t: "tool",
  c: "compaction",
} as const;

/** Entries from "id<parent@time", the id's first letter naming the kind. */
function nodes(...specs: string[]): TreeNode[] {
  return specs.map((spec) => {
    const [, id = "", parent, at] =
      /^(\w+)(?:<(\w+))?(?:@(\d+))?$/.exec(spec) ?? [];
    const kind = KINDS[id[0] as keyof typeof KINDS];
    return {
      id,
      parentId: parent ?? null,
      kind,
      text: id,
      ...(at === undefined ? {} : { at: Number(at) }),
    };
  });
}

/** Each row as "indent type:what". */
function drawn(rows: TreeRow[]): string[] {
  return rows.map((row) => {
    const what =
      row.type === "entry"
        ? `${row.node.id}${row.here ? "*" : ""}`
        : row.type === "steps"
          ? `${row.count} steps`
          : row.type === "branch"
            ? `branch ${row.text} (${row.entries})`
            : row.type === "tip"
              ? `tip ${row.node.id}`
              : "start*";
    return `${"  ".repeat(row.depth)}${what}`;
  });
}

test("a long chain never steps in; its steps fold, the reply that ends a turn stands", () => {
  const tree = new EntryTree(
    nodes(
      "u1",
      "t1<u1",
      "a1<t1",
      "t2<a1",
      "a2<t2",
      "c1<a2",
      "u2<c1",
      "t3<u2",
      "a3<t3",
    ),
    "a3",
  );
  expect(drawn(tree.rows(new Set()))).toEqual([
    "u1",
    "3 steps",
    "a2",
    "c1",
    "u2",
    "t3",
    "a3*",
  ]);
  expect(drawn(tree.rows(new Set(["steps:t1"]))).slice(0, 5)).toEqual([
    "u1",
    "3 steps",
    "t1",
    "a1",
    "t2",
  ]);
});

test("the entry the session is on and one with a desk label never fold away", () => {
  const list = nodes(
    "u1",
    "t1<u1",
    "t2<t1",
    "t3<t2",
    "t4<t3",
    "t5<t4",
    "t6<t5",
  );
  const labelled = list.map((node) =>
    node.id === "t3" ? { ...node, label: "good state" } : node,
  );
  expect(drawn(new EntryTree(labelled, "t6").rows(new Set()))).toEqual([
    "u1",
    "2 steps",
    "t3",
    "2 steps",
    "t6*",
  ]);
});

test("only a branch the session left steps in, folded, under the entry it leaves from", () => {
  const list = nodes(
    "u1@1",
    "a1<u1@2",
    "u2<a1@3",
    "a2<u2@4",
    "u3<a1@5",
    "a3<u3@6",
  );
  const tree = new EntryTree(list, "a3");
  expect(drawn(tree.rows(new Set()))).toEqual([
    "u1",
    "a1",
    "  branch u2 (2)",
    "u3",
    "a3*",
  ]);
  const [, , branch] = tree.rows(new Set(["branch:u2"]));
  expect(branch).toMatchObject({ type: "branch", at: 4, open: true });
  expect(drawn(tree.rows(new Set(["branch:u2"]))).slice(2, 6)).toEqual([
    "  branch u2 (2)",
    "  tip a2",
    "  u2",
    "  a2",
  ]);
});

test("right after a rewind the branch just left is open below where the session is", () => {
  const list = nodes(
    "u1@1",
    "a1<u1@2",
    "u2<a1@3",
    "a2<u2@4",
    "u3<a1@5",
    "a3<u3@9",
  );
  const tree = new EntryTree(list, "a1");
  expect(tree.opened()).toEqual(["branch:u3"]);
  // The one worked on last comes first.
  expect(drawn(tree.rows(new Set(tree.opened())))).toEqual([
    "u1",
    "a1*",
    "  branch u3 (2)",
    "  tip a3",
    "  u3",
    "  a3",
    "  branch u2 (2)",
  ]);
});

test("a branch goes on along what was worked on last; what it left steps in once more", () => {
  const list = nodes("u1@1", "u2<u1@2", "u3<u2@8", "u4<u2@4", "u5<u1@9");
  const tree = new EntryTree(list, "u5");
  expect(drawn(tree.rows(new Set(["branch:u2", "branch:u4"])))).toEqual([
    "u1",
    "  branch u2 (3)",
    "  tip u3",
    "  u2",
    "    branch u4 (1)",
    "    tip u4",
    "    u4",
    "  u3",
    "u5*",
  ]);
});

test("a session before its first entry, and a tree whose oldest entries were left out", () => {
  const start = new EntryTree(nodes("u1", "a1<u1"), null);
  expect(drawn(start.rows(new Set()))).toEqual(["start*", "  branch u1 (2)"]);
  // Parents past the limit are gone: each such entry stands as a first one.
  const cut = new EntryTree(nodes("u7@7", "u8@8", "a8<u8@9"), "a8");
  expect(drawn(cut.rows(new Set()))).toEqual(["  branch u7 (1)", "u8", "a8*"]);
});

test("a move on along the same branch leaves nothing to summarize", () => {
  const tree = new EntryTree(nodes("u1", "a1<u1", "u2<a1", "u3<a1"), "a1");
  expect(tree.isBelow("u2", "a1")).toBe(true);
  expect(tree.isBelow("u1", "a1")).toBe(false);
  expect(tree.isBelow("u3", "u2")).toBe(false);
  expect(tree.isBelow("u1", null)).toBe(true);
});

test("folding one row keeps every other row the same object", () => {
  const tree = new EntryTree(
    nodes("u1", "t1<u1", "t2<t1", "u2<t2", "a2<u2"),
    "a2",
  );
  const before = tree.rows(new Set());
  const after = tree.rows(new Set(["steps:t1"]));
  expect(after[0]).toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
  expect(after.at(-1)).toBe(before.at(-1));
});
