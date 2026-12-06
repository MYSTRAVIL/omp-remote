import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { type ComponentProps, flushSync, mount, unmount } from "svelte";
import type { MachineNode } from "../src/core/session-tree";
import { islandProps } from "../src/ui/island-props.svelte";
import TieredTree from "./fixtures/TieredTree.svelte";
import { type Played, stubMotion } from "./fixtures/motion-stub";

// Rows, project blocks and machines arriving in the rail and leaving it
// (Hardpoint's `listed`), as the store's frames bring a new tree.

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => document.body.replaceChildren());

function meta(id: string, project: string): SessionMeta {
  return {
    id,
    cwd: `/work/${project}`,
    project,
    model: "host/model",
    title: `Session ${id}`,
    pid: 1,
    startedAt: 1,
  };
}

/** A machine: each project's live session ids, and the ids of those ended. */
function machine(
  id: string,
  projects: Record<string, string[]>,
  ended: string[] = [],
): MachineNode {
  return {
    machineId: id,
    label: id,
    projects: Object.entries(projects).map(([project, ids]) => ({
      project,
      sessions: ids.map((session) => meta(session, project)),
    })),
    ended: ended.map((session, index) => ({
      session: meta(session, "app"),
      endedAt: index + 1,
    })),
  };
}

/** The rail in `tier`, its props live: set one and flush to redraw. */
function rail(
  tier: ComponentProps<typeof TieredTree>["tier"],
  tree: MachineNode[],
  connecting = false,
): {
  target: HTMLElement;
  props: ComponentProps<typeof TieredTree>;
  /** Resolves once the rail says its first-load entrance is over. */
  entered: Promise<void>;
  close(): void;
} {
  const target = document.createElement("div");
  document.body.append(target);
  const entered = Promise.withResolvers<void>();
  const props = islandProps<ComponentProps<typeof TieredTree>>({
    tier,
    tree,
    connecting,
    selectedId: undefined,
    sessionPulse: () => null,
    orbState: () => null,
    onselect: () => {},
    onnewsession: () => {},
    onpair: () => {},
    onentered: () => entered.resolve(),
  });
  const app = mount(TieredTree, { target, props });
  flushSync();
  return {
    target,
    props,
    entered: entered.promise,
    close: () => void unmount(app),
  };
}

function redraw(
  props: ComponentProps<typeof TieredTree>,
  tree: MachineNode[],
): void {
  props.tree = tree;
  flushSync();
}

/**
 * The fades started since the last look, taken off the record. Svelte
 * starts a transition's own animation a few microtasks after the change,
 * behind a zero-length one; only the own ones are returned.
 */
async function fades(played: Played[]): Promise<Played[]> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  return played
    .splice(0)
    .filter(
      ({ options }) =>
        typeof options.duration === "number" && options.duration > 0,
    );
}

/** A row by its session id; a machine or a block by the name it is read out by. */
function nameOf(node: Element): string {
  const id = node.getAttribute("data-session-id");
  if (id !== null) return id;
  const label = document.getElementById(
    node.getAttribute("aria-labelledby") ?? "",
  );
  return label?.textContent?.replace(/\s+/g, " ").trim() ?? node.tagName;
}

/** A fade as the eye sees it: what, how long, from and to which opacity, and what moves. */
interface Look {
  name: string;
  ms: unknown;
  from: unknown;
  to: unknown;
  moving: string[];
}

function look(fade: Played): Look {
  return {
    name: nameOf(fade.node),
    ms: fade.options.duration,
    from: fade.keyframes[0]?.opacity,
    to: fade.keyframes.at(-1)?.opacity,
    moving: [...new Set(fade.keyframes.flatMap(Object.keys))],
  };
}

/** `name` fading in at --dur-arrive; `name` may be an asymmetric matcher. */
const arrives = (name: string): Look => ({
  name,
  ms: 150,
  from: "0",
  to: "1",
  moving: ["opacity"],
});
/** `name` fading out at --dur-leave. */
const leaves = (name: string): Look => ({
  name,
  ms: 110,
  from: "1",
  to: "0",
  moving: ["opacity"],
});

const byName = (a: Look, b: Look): number => a.name.localeCompare(b.name);

function row(scope: ParentNode, id: string): HTMLButtonElement {
  const node = scope.querySelector<HTMLButtonElement>(
    `button[data-session-id="${id}"]`,
  );
  if (!node) throw new Error(`row ${id} not rendered`);
  return node;
}

/** A machine's section or a project's block, by the name it is read out by. */
function region(scope: ParentNode, name: string): HTMLElement {
  const node = [
    ...scope.querySelectorAll<HTMLElement>("section[aria-labelledby]"),
  ].find((section) => nameOf(section) === name);
  if (!node) throw new Error(`${name} not rendered`);
  return node;
}

test("a session arriving in a listed project fades in where it lands, alone, at the arrive pace; choosing a row moves nothing", async () => {
  const motion = stubMotion();
  try {
    const { target, props, close } = rail("quiet", [
      machine("tower", { app: ["s1"] }),
    ]);
    redraw(props, [machine("tower", { app: ["s1", "s2"] })]);
    const arrived = await fades(motion.played);
    expect(arrived.map(look)).toEqual([arrives("s2")]);
    expect(arrived[0]?.node === row(target, "s2")).toBe(true);
    arrived[0]?.finish();

    // A row chosen, and the same list drawn again: the selection moves
    // nothing, and no row comes or goes.
    props.selectedId = "s2";
    flushSync();
    redraw(props, [machine("tower", { app: ["s1", "s2"] })]);
    props.selectedId = "s1";
    flushSync();
    expect(row(target, "s1").getAttribute("aria-current")).toBe("page");
    expect((await fades(motion.played)).map(look)).toEqual([]);
    close();
  } finally {
    motion.restore();
  }
});

test("a session leaving fades out in place at the leave pace and stays until its fade ends; Recently ended arrives as one block", async () => {
  const motion = stubMotion();
  try {
    const { target, props, close } = rail("quiet", [
      machine("tower", { app: ["s1", "s2", "s3"] }),
    ]);
    const ending = row(target, "s2");
    redraw(props, [machine("tower", { app: ["s1", "s3"] }, ["s2"])]);
    const ended = await fades(motion.played);
    expect(ended.map(look).sort(byName)).toEqual([
      arrives(expect.stringContaining("Recently ended")),
      leaves("s2"),
    ]);
    const out = ended.find(({ node }) => node === ending);
    expect(ending.isConnected).toBe(true);
    out?.finish();
    expect(ending.isConnected).toBe(false);

    // Gone from the tree outright: the same.
    const gone = row(target, "s3");
    redraw(props, [machine("tower", { app: ["s1"] }, ["s2"])]);
    const left = await fades(motion.played);
    expect(left.map(look)).toEqual([leaves("s3")]);
    expect(gone.isConnected).toBe(true);
    left[0]?.finish();
    expect(gone.isConnected).toBe(false);
    close();
  } finally {
    motion.restore();
  }
});

test("a project's or a machine's first session brings its block in as one fade, rows and all; it leaves as one", async () => {
  const motion = stubMotion();
  try {
    const { target, props, close } = rail("quiet", [
      machine("tower", { app: ["s1"] }),
    ]);
    redraw(props, [
      machine("desk", { web: ["w1", "w2"] }),
      machine("tower", { app: ["s1"], lib: ["l1", "l2"] }),
    ]);
    const came = await fades(motion.played);
    expect(came.map(look).sort(byName)).toEqual([
      arrives("desk"),
      arrives("lib"),
    ]);
    for (const fade of came) fade.finish();

    const desk = region(target, "desk");
    const lib = region(target, "lib");
    redraw(props, [machine("tower", { app: ["s1"] })]);
    const went = await fades(motion.played);
    expect(went.map(look).sort(byName)).toEqual([
      leaves("desk"),
      leaves("lib"),
    ]);
    expect([desk.isConnected, lib.isConnected]).toEqual([true, true]);
    for (const fade of went) fade.finish();
    expect([desk.isConnected, lib.isConnected]).toEqual([false, false]);
    close();
  } finally {
    motion.restore();
  }
});

test("the first list never fades: it comes at once in the quiet tier; on a first load it staggers in, a part listed meanwhile too; the next change fades", async () => {
  const motion = stubMotion();
  try {
    const quiet = rail("quiet", [], true);
    quiet.props.connecting = false;
    redraw(quiet.props, [machine("tower", { app: ["s1"] })]);
    expect((await fades(motion.played)).map(look)).toEqual([]);
    redraw(quiet.props, [machine("tower", { app: ["s1", "s2"] })]);
    expect((await fades(motion.played)).map(look)).toEqual([arrives("s2")]);
    quiet.close();
    document.body.replaceChildren();

    const first = rail("expressive", [], true);
    first.props.connecting = false;
    redraw(first.props, [machine("tower", { app: ["s1"] })]);
    // Listed while the entrance still runs: it staggers in, and only that.
    redraw(first.props, [machine("tower", { app: ["s1", "s2"] })]);
    expect(row(first.target, "s2").classList.contains("hp-enter")).toBe(true);
    expect((await fades(motion.played)).map(look)).toEqual([]);

    await first.entered;
    redraw(first.props, [machine("tower", { app: ["s1", "s2", "s3"] })]);
    expect(row(first.target, "s3").classList.contains("hp-enter")).toBe(false);
    expect((await fades(motion.played)).map(look)).toEqual([arrives("s3")]);
    first.close();
  } finally {
    motion.restore();
  }
});

/** The rail's filter box: shown once more than eight sessions are listed. */
function type(scope: ParentNode, value: string): void {
  const input = [
    ...scope.querySelectorAll<HTMLInputElement>('input[type="search"]'),
  ].find((box) => box.getAttribute("aria-label")?.includes("Filter sessions"));
  if (!input) throw new Error("no filter box");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

/** The session ids of the rows in the rail, leaving ones included, in screen order. */
function rows(scope: ParentNode): (string | null)[] {
  return [...scope.querySelectorAll("[data-session-id]")].map((node) =>
    node.getAttribute("data-session-id"),
  );
}

const long = (more: string[] = [], lib: string[] = []): MachineNode[] => [
  machine("tower", {
    app: ["a1", "a2", "a3", "a4", "a5", ...more],
    lib: ["l1", "l2", "l3", "l4", ...lib],
  }),
];

test("typing into the filter, a frame while it holds text, and clearing it move nothing; the next arrival fades", async () => {
  const motion = stubMotion();
  try {
    const { target, props, close } = rail("quiet", long());
    type(target, "li");
    type(target, "lib");
    // Narrowed out at once, not on their way out.
    expect(rows(target)).toEqual(["l1", "l2", "l3", "l4"]);
    redraw(props, long([], ["l5"]));
    type(target, "");
    expect(rows(target)).toHaveLength(10);
    expect((await fades(motion.played)).map(look)).toEqual([]);

    redraw(props, long(["a6"], ["l5"]));
    expect((await fades(motion.played)).map(look)).toEqual([arrives("a6")]);
    close();
  } finally {
    motion.restore();
  }
});
