import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta, SessionsFrame } from "@omp-remote/protocol";
import { type ComponentProps, flushSync, mount, tick, unmount } from "svelte";
import { COLLAPSED_MACHINES_KEY } from "../src/core/collapsed-machines";
import { sessionOrb, sessionPulseFor } from "../src/core/session-activity";
import type { MachineNode } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { islandProps } from "../src/ui/island-props.svelte";
import SessionTree from "../src/ui/shell/SessionTree.svelte";
import {
  type RailSource,
  type SessionTreeProps,
  railView,
} from "../src/ui/shell/tree-view";
import TieredTree from "./fixtures/TieredTree.svelte";
import { unregisterDom } from "./fixtures/dom";
import { ManualClock } from "./fixtures/manual-clock";
import { stubMotion } from "./fixtures/motion-stub";
import { mountWorkspace, renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});

function meta(id: string): SessionMeta {
  return {
    id,
    cwd: "/work/app",
    project: "app",
    model: "host/model",
    title: `Session ${id}`,
    pid: 1,
    startedAt: 1,
  };
}
const sessions = (...ids: string[]): SessionsFrame => ({
  t: "sessions",
  sessions: ids.map(meta),
});

/** The workspace drawn as main.ts draws it, again on every store change. */
function workspace(store: AppStore, clock: ManualClock) {
  const handlers: ControlHandlers = {
    schedule: clock.schedule,
    now: clock.now,
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss() {} }),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
  };
  const root = document.createElement("div");
  document.body.append(root);
  const draw = (): void => {
    renderTree(
      root,
      store.tree(),
      handlers,
      (id) =>
        sessionPulseFor(
          store.transcriptFor(id),
          store.needsAttention(id),
          store.pendingInteractions(id).length > 0,
        ),
      (id) =>
        sessionOrb(store.transcriptFor(id), store.pendingInteractions(id)),
      store.connecting(),
    );
    flushSync();
  };
  draw();
  store.subscribe(draw);
  const nav = root.querySelector<HTMLElement>(
    'nav[aria-label="Machines, projects, and sessions"]',
  );
  if (!nav) throw new Error("navigation not rendered");
  return nav;
}

/** What the node shows: its text without the parts hidden from view. */
function shown(node: Element): string {
  const copy = node.cloneNode(true);
  if (!(copy instanceof Element)) throw new Error("not an element");
  for (const hidden of copy.querySelectorAll("[hidden]")) hidden.remove();
  return copy.textContent ?? "";
}

function row(nav: HTMLElement, id: string): HTMLButtonElement {
  const node = nav.querySelector<HTMLButtonElement>(
    `button[data-session-id="${id}"]`,
  );
  if (!node) throw new Error(`row ${id} not rendered`);
  return node;
}

test("a list in doubt shows Syncing sessions…, never 0, until its machine answers", () => {
  const store = new AppStore();
  const clock = new ManualClock();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions());
  const nav = workspace(store, clock);
  expect(nav.querySelector('[role="status"]')?.textContent).toContain(
    "No live sessions.",
  );

  // A resume probe: every list is in doubt until the pong. Neither the wait
  // nor "No live sessions." is said before the wait has lasted 300 ms.
  store.doubtLists();
  clock.advance(299);
  flushSync();
  expect(nav.querySelector('[role="status"]') === null).toBe(true);
  clock.advance(1);
  flushSync();
  const doubted = shown(nav);
  expect(nav.querySelector('[role="status"]')?.textContent).toContain(
    "Syncing sessions…",
  );
  expect(doubted).not.toMatch(/\d/);
  expect(doubted).not.toContain("No live sessions");

  // The pong comes 100 ms later: the line holds out its 400 ms.
  clock.advance(100);
  store.confirmLists();
  clock.advance(299);
  flushSync();
  expect(shown(nav)).toContain("Syncing sessions…");
  expect(shown(nav)).not.toContain("No live sessions");
  clock.advance(1);
  flushSync();
  expect(shown(nav)).toContain("No live sessions.");
  expect(shown(nav)).not.toContain("Syncing");

  // The socket drops: the list awaits the next one's snapshot.
  store.awaitSnapshots();
  clock.advance(300);
  flushSync();
  expect(shown(nav)).toContain("Syncing sessions…");
  expect(shown(nav)).not.toMatch(/\d/);
  clock.advance(500);
  store.applyFrame("tower", sessions());
  clock.advance(400);
  flushSync();
  expect(shown(nav)).toContain("No live sessions.");
});

test("a machine whose rows are in doubt says Updating… beside its real count once the doubt lasts 300 ms", () => {
  const store = new AppStore();
  const clock = new ManualClock();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions("s1", "s2"));
  const nav = workspace(store, clock);
  store.doubtLists();
  const heading = nav.querySelector("h2");
  clock.advance(299);
  flushSync();
  expect(shown(heading ?? nav)).not.toContain("Updating…");
  expect(shown(heading ?? nav)).toContain("2");
  clock.advance(1);
  flushSync();
  expect(shown(heading ?? nav)).toContain("Updating…");
  expect(shown(heading ?? nav)).toContain("2");
  expect(shown(nav)).not.toContain("Syncing sessions…");
  store.confirmLists();
  clock.advance(400);
  flushSync();
  expect(shown(heading ?? nav)).not.toContain("Updating…");
});

test("a waiting session's row keeps its attention state through store updates", () => {
  const store = new AppStore();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions("s1", "s2"));
  const nav = workspace(store, new ManualClock());
  store.applyFrame("tower", {
    t: "interaction",
    sessionId: "s1",
    id: "i1",
    payload: { kind: "approval", tool: "bash", choices: ["allow", "deny"] },
  });
  store.applyFrame("tower", {
    t: "attention",
    sessionId: "s2",
    reason: "idle",
  });
  const waiting = row(nav, "s1");
  const finished = row(nav, "s2");
  const status = (node: HTMLElement) =>
    node.querySelector(".session-status-label")?.textContent;
  expect(waiting.dataset.pulse).toBe("question");
  expect(status(waiting)).toBe("Needs your answer");
  expect(finished.dataset.pulse).toBe("done");
  expect(status(finished)).toBe("Finished");
  // The words stand beside the model, once: a screen reader hears them there.
  for (const node of [waiting, finished]) {
    const model = node.querySelector(".session-row-model");
    expect(model?.nextElementSibling?.textContent).toBe(status(node));
    expect(node.querySelectorAll(".session-status-label")).toHaveLength(1);
  }

  // The same snapshot again, another session's stream, a new session: none
  // settles a wait, and each redraws the rail.
  store.applyFrame("tower", sessions("s1", "s2"));
  store.applyFrame("tower", {
    t: "state",
    sessionId: "s3",
    model: "m",
    streaming: true,
    title: "T",
  });
  store.applyFrame("tower", sessions("s1", "s2", "s3"));
  expect(row(nav, "s3").dataset.sessionId).toBe("s3");
  expect(row(nav, "s1") === waiting).toBe(true);
  expect(waiting.dataset.pulse).toBe("question");
  expect(status(waiting)).toBe("Needs your answer");
  expect(row(nav, "s2") === finished).toBe(true);
  expect(finished.dataset.pulse).toBe("done");
  expect(status(finished)).toBe("Finished");
});

test("a row says its session compacts or retries beside the model, below what waits on the user", () => {
  const source: RailSource = {
    tree: [
      {
        machineId: "tower",
        label: "tower",
        projects: [
          { project: "p", sessions: [meta("s1"), meta("s2"), meta("s3")] },
        ],
      },
    ],
    connecting: false,
    selectedId: undefined,
    sessionPulse: (id) => (id === "s2" ? "question" : null),
    orbState: () => null,
    sessionNote: ({ id }) => (id === "s3" ? undefined : "Compacting…"),
  };
  const rows = railView(source, "", new Set(), 0).machines[0]?.projects[0]
    ?.rows;
  expect(rows?.map((r) => [r.status, r.statusInline])).toEqual([
    ["Compacting…", true],
    ["Needs your answer", true],
    ["", false],
  ]);
});

test("rows are keyed by session: focus stays on a row through a redraw that reorders the list", () => {
  const store = new AppStore();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", sessions("s1", "s2"));
  const nav = workspace(store, new ManualClock());
  const focused = row(nav, "s2");
  focused.focus();
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [{ ...meta("s0"), startedAt: 0 }, meta("s1"), meta("s2")],
  });
  expect(
    [...nav.querySelectorAll<HTMLElement>("[data-session-id]")].map(
      (node) => node.dataset.sessionId,
    ),
  ).toEqual(["s0", "s1", "s2"]);
  expect(row(nav, "s2") === focused).toBe(true);
  expect(document.activeElement === focused).toBe(true);
});

test("as a Svelte component the tree opens a tapped row and asks to pair from its empty state and a re-pair notice", () => {
  const selected: string[] = [];
  let pairs = 0;
  const target = document.createElement("div");
  document.body.append(target);
  const props: SessionTreeProps = {
    tree: [],
    connecting: false,
    selectedId: undefined,
    sessionPulse: () => null,
    orbState: () => null,
    onselect: (id) => selected.push(id),
    onnewsession: () => {},
    onpair: () => {
      pairs += 1;
    },
  };
  const tree = mount(SessionTree, { target, props });
  const button = (name: string) =>
    [...target.querySelectorAll("button")].find((node) =>
      node.textContent?.includes(name),
    );
  button("Pair a machine")?.click();
  expect(pairs).toBe(1);
  void unmount(tree);

  const listed = mount(SessionTree, {
    target,
    props: {
      ...props,
      selectedId: "s1",
      tree: [
        {
          machineId: "desk",
          label: "Desk",
          projects: [],
          unpaired: true,
        },
        {
          machineId: "tower",
          label: "tower",
          projects: [{ project: "app", sessions: [meta("s1"), meta("s2")] }],
        },
      ],
    },
  });
  expect(row(target, "s1").getAttribute("aria-current")).toBe("page");
  expect(row(target, "s2").hasAttribute("aria-current")).toBe(false);
  row(target, "s2").click();
  expect(selected).toEqual(["s2"]);
  expect(target.textContent).toContain(
    "This device is no longer paired with Desk",
  );
  button("Re-pair")?.click();
  expect(pairs).toBe(2);
  void unmount(listed);
});

/** What a Start sent: where, and the model (undefined: the machine's default). */
interface Started {
  machineId: string;
  cwd: string;
  model: string | undefined;
}

/** The app on `store` as main.ts mounts it, recording what each Start sends.
 *  `defaultModels` is the device's saved default model per machine. */
function startsFrom(
  store: AppStore,
  defaultModels?: Readonly<Record<string, string>>,
): {
  root: HTMLElement;
  started: Started[];
} {
  // New session's remembered projects and defaults live in this device's storage.
  localStorage.clear();
  if (defaultModels)
    localStorage.setItem(
      "omp-remote.launch.default-models",
      JSON.stringify(defaultModels),
    );
  const started: Started[] = [];
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss() {} }),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async (machineId, { cwd, model }) => {
      started.push({ machineId, cwd, model });
      return true;
    },
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
  };
  return { root: mountWorkspace(store, handlers).root, started };
}

/** The visible buttons whose name starts "New session in", as read out. */
function pluses(scope: ParentNode): HTMLButtonElement[] {
  flushSync();
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].filter(
    (node) =>
      node.closest("[hidden]") === null &&
      node.getAttribute("aria-label")?.startsWith("New session in ") === true,
  );
}

function plus(scope: ParentNode, project: string): HTMLButtonElement {
  const match = pluses(scope).find(
    (node) => node.getAttribute("aria-label") === `New session in ${project}`,
  );
  if (!match) throw new Error(`no + on ${project}`);
  return match;
}

/** An open Hardpoint dialog by its title; dialogs portal to the body. */
function openDialog(title: string): HTMLElement | undefined {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (node) =>
      node.dataset.state === "open" &&
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === title,
  );
}

/** The machine New session will start on, as its dropdown shows it. */
function chosenMachine(spawn: HTMLElement): string | undefined {
  return [...spawn.querySelectorAll("select")].find(
    (node) => node.labels?.[0]?.textContent === "Machine",
  )?.value;
}

test("a project heading's + opens New session on its machine in the project's own directory, with the machine's default model", async () => {
  const store = new AppStore();
  store.setMachineList(["desk", "tower"]);
  store.applyFrame("desk", {
    t: "sessions",
    sessions: [{ ...meta("d1"), cwd: "/desk/site", project: "site" }],
  });
  // Both of tower's rows run in worktrees of app, on a model of their own;
  // its agent names app's main checkout.
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [
      {
        ...meta("t1"),
        cwd: "/work/app-feat",
        project: "app-feat",
        repo: "app",
        worktree: "app-feat",
        model: "host/other",
      },
      {
        ...meta("t2"),
        cwd: "/work/app/.worktrees/fix",
        project: "fix",
        model: "host/other",
      },
    ],
  });
  store.applyFrame("tower", {
    t: "projectIcons",
    projects: [{ root: "/work/app", name: "app" }],
  });
  const { root, started } = startsFrom(store, {
    desk: "host/desk",
    tower: "host/fast",
  });

  plus(root, "app").click();
  // The click opens the Dialog; it mounts its layers one tick after that.
  flushSync();
  await tick();
  const spawn = openDialog("New session");
  if (!spawn) throw new Error("New session did not open");
  expect(chosenMachine(spawn)).toBe("tower");
  expect(openDialog("Choose a project")).toBeUndefined();
  const start = [...spawn.querySelectorAll("button")].find(
    (node) => node.textContent === "Start session",
  );
  start?.click();
  expect(started).toEqual([
    { machineId: "tower", cwd: "/work/app", model: "host/fast" },
  ]);
});

test("against an agent that names no project directory, the + opens New session on that machine with the project list showing", async () => {
  const store = new AppStore();
  store.setMachineList(["desk", "tower"]);
  store.applyFrame("desk", {
    t: "sessions",
    sessions: [{ ...meta("d1"), cwd: "/desk/site", project: "site" }],
  });
  store.applyFrame("tower", sessions("t1"));
  const { root, started } = startsFrom(store);

  plus(root, "app").click();
  flushSync();
  await tick();
  // The project list's Dialog mounts its layers one tick after it opens.
  flushSync();
  await tick();
  const spawn = openDialog("New session");
  if (!spawn) throw new Error("New session did not open");
  expect(chosenMachine(spawn)).toBe("tower");
  expect(openDialog("Choose a project")).toBeDefined();
  expect(started).toEqual([]);
});

test("only a project's heading has a +: the pinned block and Recently ended have none", () => {
  const asked: [string, string | undefined][] = [];
  const target = document.createElement("div");
  document.body.append(target);
  const props: SessionTreeProps = {
    tree: [
      {
        machineId: "tower",
        label: "tower",
        projects: [
          { project: "Pinned", sessions: [meta("p1")], pinned: true },
          { project: "app", sessions: [meta("s1")], root: "/work/app" },
          { project: "lib", sessions: [{ ...meta("s2"), cwd: "/work/lib" }] },
        ],
        ended: [{ session: meta("e1"), endedAt: 1 }],
      },
    ],
    connecting: false,
    selectedId: "e1",
    sessionPulse: () => null,
    orbState: () => null,
    onselect: () => {},
    onnewsession: (machineId, root) => asked.push([machineId, root]),
    onpair: () => {},
  };
  const tree = mount(SessionTree, { target, props });
  // Recently ended is open: it holds the open session.
  expect(row(target, "e1").closest("[hidden]")).toBeNull();
  expect(pluses(target).map((node) => node.getAttribute("aria-label"))).toEqual(
    ["New session in app", "New session in lib"],
  );
  plus(target, "app").click();
  plus(target, "lib").click();
  expect(asked).toEqual([
    ["tower", "/work/app"],
    ["tower", undefined],
  ]);
  void unmount(tree);
});

/** Two machines: desk with one project, tower with its pinned block and a project. */
function twoMachines(): MachineNode[] {
  return [
    {
      machineId: "desk",
      label: "desk",
      projects: [{ project: "app", sessions: [meta("d1"), meta("d2")] }],
    },
    {
      machineId: "tower",
      label: "tower",
      projects: [
        { project: "Pinned", sessions: [meta("p1")], pinned: true },
        { project: "lib", sessions: [{ ...meta("t1"), project: "lib" }] },
      ],
    },
  ];
}

/** The rail's tree in `tier`, its props live: set one and flush to redraw. */
function tieredRail(
  tier: ComponentProps<typeof TieredTree>["tier"],
  tree: MachineNode[],
  connecting = false,
): {
  target: HTMLElement;
  props: ComponentProps<typeof TieredTree>;
  entered: { count: number; once: Promise<void> };
  rail: Record<string, unknown>;
} {
  const target = document.createElement("div");
  document.body.append(target);
  const once = Promise.withResolvers<void>();
  const entered = { count: 0, once: once.promise };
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
    onentered: () => {
      entered.count += 1;
      once.resolve();
    },
  });
  const rail = mount(TieredTree, { target, props });
  flushSync();
  return { target, props, entered, rail };
}

/** The rail's parts that can enter, on show, in screen order: machine
 *  headings, project blocks (heading and list as one) and rows. */
function shownParts(scope: ParentNode): HTMLElement[] {
  return [
    ...scope.querySelectorAll<HTMLElement>(
      "h2, section.project-group, [data-session-id]",
    ),
  ].filter((node) => node.closest("[hidden]") === null);
}

/** The node's place in the first-load stagger, or undefined when it does not enter. */
function place(node: HTMLElement): string | undefined {
  return node.classList.contains("hp-enter")
    ? node.style.getPropertyValue("--i")
    : undefined;
}

function machineHeading(scope: ParentNode, label: string): HTMLElement {
  const heading = [...scope.querySelectorAll<HTMLElement>("h2")].find((node) =>
    node.textContent?.includes(label),
  );
  if (!heading) throw new Error(`machine ${label} not rendered`);
  return heading;
}

test("on a first load the rail's first list staggers in, in screen order; parts listed after it ends do not", async () => {
  const { target, props, entered, rail } = tieredRail("expressive", [], true);
  // The placeholder while connecting is not the first list.
  expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);

  props.connecting = false;
  props.tree = twoMachines();
  flushSync();
  const parts = shownParts(target);
  // Two machine headings, three project headings, four rows.
  expect(parts).toHaveLength(9);
  expect(parts.map(place)).toEqual(parts.map((_, index) => String(index)));
  expect(target.querySelectorAll(".hp-enter")).toHaveLength(9);

  // It ends with its animations (none run here), and says so once.
  await entered.once;
  flushSync();
  expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);

  // A row or machine listed since never enters.
  const [desk, tower] = twoMachines();
  if (!desk || !tower) throw new Error("no machines");
  props.tree = [
    {
      ...desk,
      projects: [
        { project: "app", sessions: [meta("d1"), meta("d2"), meta("d3")] },
      ],
    },
    tower,
    {
      machineId: "zeta",
      label: "zeta",
      projects: [{ project: "app", sessions: [meta("z1")] }],
    },
  ];
  flushSync();
  await tick();
  expect(place(row(target, "d3"))).toBeUndefined();
  expect(place(machineHeading(target, "zeta"))).toBeUndefined();
  expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);
  expect(entered.count).toBe(1);
  void unmount(rail);
});

/** An `hp-enter` animation as a browser reports it; `end()` finishes it. */
class RunningEntrance {
  readonly animationName = "hp-enter";
  playState: AnimationPlayState = "running";
  readonly #done = Promise.withResolvers<void>();
  readonly finished = this.#done.promise;
  end(): void {
    this.playState = "finished";
    this.#done.resolve();
  }
}

/** tower: the ended rows this device keeps and, once they arrive, its `live` rows. */
function partialTower(live: string[]): MachineNode[] {
  return [
    {
      machineId: "tower",
      label: "tower",
      projects:
        live.length === 0
          ? []
          : [{ project: "app", sessions: live.map((id) => meta(id)) }],
      ended: [{ session: meta("e1"), endedAt: 1 }],
    },
  ];
}

test("parts the rail lists while its first-load entrance runs enter too, at their place; those entered keep theirs", async () => {
  // happy-dom runs no CSS animation: the rail is shown the ones a browser
  // would run, and when each ends. A finished one stays listed, as a
  // browser lists an animation that holds its last frame.
  const real = Object.getOwnPropertyDescriptor(globalThis, "CSSAnimation");
  Object.defineProperty(globalThis, "CSSAnimation", {
    configurable: true,
    writable: true,
    value: RunningEntrance,
  });
  try {
    // The first list holds only what this device kept: the machine and its ended rows.
    const { target, props, entered, rail } = tieredRail(
      "expressive",
      partialTower([]),
    );
    expect(shownParts(target).map(place)).toEqual(["0", "1"]);

    const nav = target.querySelector("nav");
    if (!nav) throw new Error("navigation not rendered");
    const animations = [new RunningEntrance(), new RunningEntrance()];
    let onLook: (() => void) | undefined;
    /** Resolves when the rail next asks which animations run. */
    const looked = (): Promise<void> => {
      const look = Promise.withResolvers<void>();
      onLook = look.resolve;
      return look.promise;
    };
    Object.defineProperty(nav, "getAnimations", {
      configurable: true,
      value: () => {
        onLook?.();
        return [...animations];
      },
    });
    await looked();

    // The live rows arrive in the next render, while the first parts move.
    props.tree = partialTower(["s1", "s2"]);
    flushSync();
    expect(shownParts(target).map(place)).toEqual(["0", "1", "2", "3", "1"]);
    const added = [
      new RunningEntrance(),
      new RunningEntrance(),
      new RunningEntrance(),
    ];
    animations.push(...added);

    // The first parts' animations end; the new ones still run, so the
    // entrance holds.
    const again = looked();
    for (const animation of animations.slice(0, 2)) animation.end();
    await again;
    await tick();
    expect(target.querySelectorAll(".hp-enter")).toHaveLength(5);
    expect(entered.count).toBe(0);

    for (const animation of added) animation.end();
    await entered.once;
    flushSync();
    expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);

    // Listed after the entrance: no entrance.
    props.tree = partialTower(["s1", "s2", "s3"]);
    flushSync();
    expect(place(row(target, "s3"))).toBeUndefined();
    expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);
    expect(entered.count).toBe(1);
    void unmount(rail);
  } finally {
    if (real) Object.defineProperty(globalThis, "CSSAnimation", real);
    else Reflect.deleteProperty(globalThis, "CSSAnimation");
  }
});

test("in the quiet tier the first list enters at once, and the rail says its entrance is over", async () => {
  const { target, entered, rail } = tieredRail("quiet", twoMachines());
  expect(shownParts(target)).toHaveLength(9);
  expect(target.querySelectorAll(".hp-enter")).toHaveLength(0);
  await entered.once;
  expect(entered.count).toBe(1);
  void unmount(rail);
});

test("a machine folded on this device enters by its heading alone; the parts on show keep one count", () => {
  localStorage.setItem(COLLAPSED_MACHINES_KEY, JSON.stringify(["desk"]));
  try {
    const { target, rail } = tieredRail("expressive", twoMachines());
    const parts = shownParts(target);
    // desk's heading, then tower's heading, two project headings, two rows.
    expect(parts).toHaveLength(6);
    expect(parts.map(place)).toEqual(parts.map((_, index) => String(index)));
    expect(place(row(target, "d1"))).toBeUndefined();
    expect(target.querySelectorAll(".hp-enter")).toHaveLength(6);
    void unmount(rail);
  } finally {
    localStorage.removeItem(COLLAPSED_MACHINES_KEY);
  }
});

/** The innermost fold around `node`: its toggle and the region it shows. */
function foldOf(
  scope: ParentNode,
  node: Element,
): { toggle: HTMLButtonElement; region: HTMLElement } {
  const folds = [
    ...scope.querySelectorAll<HTMLButtonElement>("button[aria-controls]"),
  ].flatMap((toggle) => {
    const region = document.getElementById(
      toggle.getAttribute("aria-controls") ?? "",
    );
    return region?.contains(node) ? [{ toggle, region }] : [];
  });
  const inner = folds.find(({ region }) =>
    folds.every((other) => other.region.contains(region)),
  );
  if (!inner) throw new Error("no fold around the node");
  return inner;
}

/** The rail drawn outright (quiet tier), its props live. */
function plainRail(tree: MachineNode[]): {
  target: HTMLElement;
  props: SessionTreeProps;
  rail: Record<string, unknown>;
} {
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps<SessionTreeProps>({
    tree,
    connecting: false,
    selectedId: undefined,
    sessionPulse: () => null,
    orbState: () => null,
    onselect: () => {},
    onnewsession: () => {},
    onpair: () => {},
  });
  const rail = mount(SessionTree, { target, props });
  flushSync();
  return { target, props, rail };
}

test("unfolding a machine opens its projects as an expand; folding, a restored fold and redraws play nothing", async () => {
  const motion = stubMotion();
  localStorage.setItem(COLLAPSED_MACHINES_KEY, JSON.stringify(["tower"]));
  try {
    const { target, props, rail } = plainRail(twoMachines());
    props.tree = twoMachines();
    flushSync();
    const tower = foldOf(target, row(target, "t1"));
    const desk = foldOf(target, row(target, "d1"));
    expect(tower.region.hidden).toBe(true);
    expect(desk.region.hidden).toBe(false);
    expect(motion.played).toHaveLength(0);

    tower.toggle.click();
    await tick();
    expect(tower.region.hidden).toBe(false);
    expect(motion.played.map(({ node }) => node === tower.region)).toEqual([
      true,
    ]);
    expect(motion.played[0]?.keyframes[0]).toEqual({ opacity: 0 });

    desk.toggle.click();
    await tick();
    expect(desk.region.hidden).toBe(true);
    props.tree = twoMachines();
    flushSync();
    await tick();
    expect(motion.played).toHaveLength(1);
    void unmount(rail);
  } finally {
    motion.restore();
    localStorage.removeItem(COLLAPSED_MACHINES_KEY);
  }
});

/** tower with one live row and one ended. */
function endedTree(): MachineNode[] {
  return [
    {
      machineId: "tower",
      label: "tower",
      projects: [{ project: "app", sessions: [meta("s1")] }],
      ended: [{ session: meta("e1"), endedAt: 1 }],
    },
  ];
}

test("unfolding Recently ended opens its list as an expand; folding it plays nothing", async () => {
  const motion = stubMotion();
  try {
    const { target, rail } = plainRail(endedTree());
    const ended = foldOf(target, row(target, "e1"));
    expect(ended.region.hidden).toBe(true);

    ended.toggle.click();
    await tick();
    expect(ended.region.hidden).toBe(false);
    expect(motion.played.map(({ node }) => node === ended.region)).toEqual([
      true,
    ]);
    expect(motion.played[0]?.keyframes[0]).toEqual({ opacity: 0 });

    ended.toggle.click();
    await tick();
    expect(ended.region.hidden).toBe(true);
    expect(motion.played).toHaveLength(1);
    void unmount(rail);
  } finally {
    motion.restore();
  }
});
