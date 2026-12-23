import type { TreeNode } from "./rewind";

/**
 * A row of the session tree as drawn, oldest first. `depth` is the indent:
 * 0 is the branch the session is on, each branch left behind steps in once.
 * `level` is the row's level for a screen reader (`aria-level`).
 */
export type TreeRow = {
  readonly key: string;
  readonly depth: number;
  readonly level: number;
  /** On the branch the session is on. */
  readonly active: boolean;
  /** The depths of the chains that go on past this row, left of its own. */
  readonly rails: readonly number[];
} & (
  | {
      readonly type: "entry";
      readonly node: TreeNode;
      /** The session is here. */
      readonly here: boolean;
      /** Drawn inside an open run of steps. */
      readonly step: boolean;
    }
  /** The session is before its first entry. */
  | { readonly type: "start" }
  /** A run of agent and tool entries between two messages. */
  | {
      readonly type: "steps";
      readonly count: number;
      readonly open: boolean;
    }
  /** A branch the session is not on, under the entry it leaves from. */
  | {
      readonly type: "branch";
      readonly open: boolean;
      /** Its first user message, or its first entry. */
      readonly text: string;
      readonly entries: number;
      /** When its newest entry was written. */
      readonly at: number | undefined;
    }
  /** The way back to the end of the open branch above it. */
  | { readonly type: "tip"; readonly node: TreeNode }
);

type Place = Pick<TreeRow, "depth" | "level" | "active" | "rails">;

/** Folds into a run of steps: neither a message of the user, nor a landmark. */
function isStep(node: TreeNode): boolean {
  return (
    (node.kind === "assistant" ||
      node.kind === "tool" ||
      node.kind === "other") &&
    node.label === undefined
  );
}

/**
 * A session's entries as a tree, and the rows it draws. A chain never steps
 * in: the branch the session is on stays at the left edge, and only a branch
 * that leaves it steps in, folded under one row until opened.
 */
export class EntryTree {
  readonly leaf: string | null;
  readonly #nodes = new Map<string, TreeNode>();
  readonly #children = new Map<string | null, TreeNode[]>();
  /** The entries from the leaf up to the first one. */
  readonly #active = new Set<string>();
  /** Per entry, over it and all below it: the newest time, the newest place
   *  in the list, and how many there are. */
  readonly #below = new Map<
    string,
    { at: number | undefined; index: number; entries: number }
  >();
  /** Each row as last handed out, by key. */
  readonly #drawn = new Map<string, TreeRow>();

  constructor(nodes: readonly TreeNode[], leaf: string | null) {
    this.leaf = leaf;
    for (const node of nodes) {
      const parent =
        node.parentId !== null && this.#nodes.has(node.parentId)
          ? node.parentId
          : null;
      this.#nodes.set(node.id, node);
      const siblings = this.#children.get(parent);
      if (siblings) siblings.push(node);
      else this.#children.set(parent, [node]);
    }
    for (let at = leaf; at !== null; ) {
      const node = this.#nodes.get(at);
      if (node === undefined || this.#active.has(at)) break;
      this.#active.add(at);
      at = node.parentId;
    }
    // Parents come before their children, so one pass from the end sums up.
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node === undefined) continue;
      const own = { at: node.at, index, entries: 1 };
      for (const child of this.#children.get(node.id) ?? []) {
        const below = this.#below.get(child.id);
        if (below === undefined) continue;
        own.entries += below.entries;
        own.index = Math.max(own.index, below.index);
        if (below.at !== undefined)
          own.at = Math.max(own.at ?? below.at, below.at);
      }
      this.#below.set(node.id, own);
    }
  }

  /** `id` is `ancestor` or below it: moving there leaves nothing behind. */
  isBelow(id: string, ancestor: string | null): boolean {
    if (ancestor === null) return true;
    let at: string | null = id;
    while (at !== null) {
      if (at === ancestor) return true;
      at = this.#nodes.get(at)?.parentId ?? null;
    }
    return false;
  }

  /**
   * What opens at first: the newest branch that starts where the session is.
   * Right after a move made by mistake, that is the way back.
   */
  opened(): string[] {
    const [newest] = this.#newestFirst(this.#children.get(this.leaf) ?? []);
    return newest === undefined ? [] : [branchKey(newest)];
  }

  /** The rows, with the runs and branches keyed in `open` unfolded. */
  rows(open: ReadonlySet<string>): TreeRow[] {
    const rows: TreeRow[] = [];
    const roots = this.#children.get(null) ?? [];
    const trunk = roots.find((node) => this.#active.has(node.id));
    const trunkPlace = { depth: 0, level: 1, active: true, rails: [] };
    if (trunk === undefined)
      rows.push({ type: "start", key: "start", ...trunkPlace });
    for (const root of this.#newestFirst(roots))
      if (root !== trunk)
        this.#branch(
          root,
          { ...trunkPlace, depth: 1, active: false },
          open,
          rows,
        );
    if (trunk !== undefined) this.#chain(trunk, trunkPlace, open, rows);
    // Only folding changes a row of the same tree: the others stay the same
    // objects, so a view redraws the one that was toggled.
    return rows.map((row) => {
      const was = this.#drawn.get(row.key);
      if (
        was !== undefined &&
        ("open" in was && was.open) === ("open" in row && row.open)
      )
        return was;
      this.#drawn.set(row.key, row);
      return row;
    });
  }

  #newestFirst(nodes: readonly TreeNode[]): TreeNode[] {
    if (nodes.length < 2) return [...nodes];
    return nodes.toSorted((a, b) => {
      const x = this.#below.get(a.id);
      const y = this.#below.get(b.id);
      return (y?.at ?? 0) - (x?.at ?? 0) || (y?.index ?? 0) - (x?.index ?? 0);
    });
  }

  /** The entry after `node` on its own chain: on the session's branch the
   *  next one up to the leaf, elsewhere the one last worked on. */
  #next(node: TreeNode, active: boolean): TreeNode | undefined {
    const children = this.#children.get(node.id) ?? [];
    return active
      ? children.find((child) => this.#active.has(child.id))
      : this.#newestFirst(children)[0];
  }

  /** The chain from `start`, with the branches that leave it. */
  #chain(
    start: TreeNode,
    place: Place,
    open: ReadonlySet<string>,
    rows: TreeRow[],
  ): void {
    let segment: TreeNode[] = [];
    for (let node: TreeNode | undefined = start; node !== undefined; ) {
      segment.push(node);
      const next = this.#next(node, place.active);
      const sides = (this.#children.get(node.id) ?? []).filter(
        (child) => child !== next,
      );
      if (sides.length > 0) {
        this.#segment(segment, true, place, open, rows);
        segment = [];
        const aside = {
          depth: place.depth + 1,
          level: place.level,
          active: false,
          rails:
            next === undefined ? place.rails : [...place.rails, place.depth],
        };
        for (const side of this.#newestFirst(sides))
          this.#branch(side, aside, open, rows);
      }
      node = next;
    }
    this.#segment(segment, false, place, open, rows);
  }

  #branch(
    start: TreeNode,
    place: Place,
    open: ReadonlySet<string>,
    rows: TreeRow[],
  ): void {
    const key = branchKey(start);
    const shown = open.has(key);
    const below = this.#below.get(start.id);
    let first: TreeNode | undefined = start;
    let tip = start;
    for (let node: TreeNode | undefined = start; node !== undefined; ) {
      if (first?.kind !== "user") first = node;
      tip = node;
      node = this.#next(node, false);
    }
    rows.push({
      type: "branch",
      key,
      ...place,
      open: shown,
      text: first?.kind === "user" ? first.text : start.text,
      entries: below?.entries ?? 1,
      at: below?.at,
    });
    if (!shown) return;
    const inside = { ...place, level: place.level + 1 };
    rows.push({ type: "tip", key: `tip:${start.id}`, ...inside, node: tip });
    this.#chain(start, inside, open, rows);
  }

  /**
   * An unforked stretch of a chain. Its agent and tool entries fold into runs
   * of steps, but for the reply that ends a turn, the entry the session is on
   * and the one a branch leaves from (`forks`: the last).
   */
  #segment(
    nodes: readonly TreeNode[],
    forks: boolean,
    place: Place,
    open: ReadonlySet<string>,
    rows: TreeRow[],
  ): void {
    const entry = (node: TreeNode, step: boolean): TreeRow => ({
      type: "entry",
      key: node.id,
      ...place,
      level: step ? place.level + 1 : place.level,
      node,
      here: node.id === this.leaf,
      step,
    });
    const folds = (node: TreeNode, index: number): boolean =>
      isStep(node) &&
      node.id !== this.leaf &&
      !(forks && index === nodes.length - 1);
    let run: TreeNode[] = [];
    const flush = (next: TreeNode | undefined): void => {
      // The agent's last words before the user speaks again end the turn.
      const reply =
        run.at(-1)?.kind === "assistant" && (!next || !isStep(next))
          ? run.pop()
          : undefined;
      const [first] = run;
      if (first !== undefined && run.length > 1) {
        const key = `steps:${first.id}`;
        const shown = open.has(key);
        rows.push({
          type: "steps",
          key,
          ...place,
          count: run.length,
          open: shown,
        });
        if (shown) for (const node of run) rows.push(entry(node, true));
      } else if (first !== undefined) rows.push(entry(first, false));
      if (reply !== undefined) rows.push(entry(reply, false));
      run = [];
    };
    nodes.forEach((node, index) => {
      if (folds(node, index)) {
        run.push(node);
        return;
      }
      flush(node);
      rows.push(entry(node, false));
    });
    flush(undefined);
  }
}

function branchKey(start: TreeNode): string {
  return `branch:${start.id}`;
}
