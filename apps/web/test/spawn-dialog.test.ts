import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  ApprovalMode,
  CatalogModel,
  CatalogRole,
  HistoryEntry,
  SessionMeta,
  SpawnTarget,
  SpawnThinkingLevel,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { installSessionHistory } from "../src/core/history-nav";
import { RecentPrompts } from "../src/core/recent-prompts";
import {
  type MachineNode,
  type SpawnTargets,
  assembleTree,
} from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import { emptyTranscript } from "../src/core/transcript";
import { PAST_ANSWER_MS } from "../src/ui/dialogs/past-sessions";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import { ManualClock } from "./fixtures/manual-clock";
import { SessionView, disposeViews } from "./fixtures/session-view.svelte";
import { openSettingsPage, settingsBack } from "./fixtures/settings";
import {
  mountWorkspace,
  renderSessionView,
  renderSpawnPending,
  renderTree,
  unmountApps,
} from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => {
  GlobalRegistrator.register();
  // happy-dom has no FontFaceSet; the composer only awaits it to re-measure.
  if (!Reflect.has(document, "fonts"))
    Object.defineProperty(document, "fonts", {
      value: { ready: Promise.resolve() },
      configurable: true,
    });
});
afterAll(unregisterDom);
// Remembered, hidden and removed projects persist in this device's storage.
beforeEach(() => localStorage.clear());
afterEach(() => {
  disposeViews();
  unmountApps();
  document.body.replaceChildren();
});

interface Spawned {
  machineId: string;
  cwd: string;
  model?: string;
  thinkingLevel?: SpawnThinkingLevel;
  approvalMode: ApprovalMode;
  resume?: string;
  openIn?: SpawnTarget;
}

function session(id: string, cwd: string, model = "host/model"): SessionMeta {
  const project = cwd.split("/").pop() ?? cwd;
  return { id, cwd, project, model, title: id, pid: 1, startedAt: 1 };
}

function model(id: string, name: string): CatalogModel {
  return { id, name, provider: id.split("/")[0] ?? "", efforts: [] };
}

const OPUS = model("anthropic/opus", "Opus");
const CODER = model("qwen/coder", "Coder");
const TASK: CatalogRole = {
  role: "task",
  modelId: CODER.id,
  modelName: CODER.name,
  effort: "high",
};

/** Desk has two projects and a cached catalog; the laptop has one project and none.
 *  `targets` is what each machine's agent said about where it opens sessions. */
function tree(targets: Record<string, SpawnTargets> = {}): MachineNode[] {
  return assembleTree([
    {
      machineId: "desk",
      label: "desk",
      sessions: [session("a", "/p/alpha"), session("b", "/p/beta")],
    },
    {
      machineId: "laptop",
      label: "laptop",
      sessions: [session("c", "/home/me/gamma")],
    },
  ]).map((machine) => {
    const spawnTargets = targets[machine.machineId];
    const known = spawnTargets ? { ...machine, spawnTargets } : machine;
    return machine.machineId === "desk"
      ? {
          ...known,
          catalog: {
            state: "ready",
            value: { models: [OPUS, CODER], roles: [TASK] },
          },
        }
      : known;
  });
}

/** Mount the workspace the way main.ts does, recording what spawn is sent. */
function workspace(
  overrides: Partial<ControlHandlers> = {},
  targets: Record<string, SpawnTargets> = {},
) {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const spawned: Spawned[] = [];
  const handlers: ControlHandlers = {
    onSelect: (id) => nav.open(id),
    onBack: () => nav.back(),
    onOverlay: (close) => nav.overlay(close),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async (machineId, opts) => {
      spawned.push({ machineId, ...opts });
      return true;
    },
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...overrides,
  };
  const root = document.createElement("div");
  document.body.append(root);
  const draw = () => renderTree(root, tree(targets), handlers);
  draw();
  return { root, history, draw, spawned, handlers };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

const nameOf = (node: Element): string =>
  node.getAttribute("aria-label") ?? node.textContent ?? "";

/** A visible button by its name; islands are flushed first, so their DOM is current. */
function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  flushSync();
  const match = [...scope.querySelectorAll("button")].find(
    (node) => visible(node) && nameOf(node) === name,
  );
  if (!match) throw new Error(`no visible button named "${name}"`);
  return match;
}

/** A drill-in row such as "Models", whose name continues with its current value. */
function buttonStarting(scope: ParentNode, name: string): HTMLButtonElement {
  flushSync();
  const match = [...scope.querySelectorAll("button")].find(
    (node) => visible(node) && nameOf(node).startsWith(name),
  );
  if (!match) throw new Error(`no visible button starting "${name}"`);
  return match;
}

/** The element whose `aria-labelledby` names `title`, among `nodes`. */
function titled<T extends HTMLElement>(nodes: Iterable<T>, title: string) {
  return [...nodes].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === title,
  );
}

/** An open Hardpoint dialog: it portals to the body and exists only while open. */
function dialog(title: string): HTMLElement {
  flushSync();
  const match = titled(
    document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    title,
  );
  if (!match) throw new Error(`no open dialog titled "${title}"`);
  return match;
}

/** Whether a Hardpoint dialog is still open: a closed one leaves the document. */
function isOpen(node: HTMLElement): boolean {
  flushSync();
  return node.isConnected && node.dataset.state === "open";
}

/**
 * The open New session dialog. Every workspace's dialogs portal to the body,
 * so when a test mounts two workspaces this is the later one's.
 */
function spawnDialog(): HTMLElement {
  flushSync();
  const open = [
    ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
  ].filter((node) => titled([node], "New session") !== undefined);
  const match = open.at(-1);
  if (!match) throw new Error("no New session dialog");
  return match;
}

/** The Project picker's list while it is open; it opens over New session. */
function openProjectList(): HTMLElement | undefined {
  flushSync();
  return titled(
    document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    "Choose a project",
  );
}

/** The group a user finds by its label, e.g. "Project"; islands are flushed first. */
function group(scope: ParentNode, name: string): HTMLElement {
  flushSync();
  const match = [
    ...scope.querySelectorAll<HTMLElement>("[aria-labelledby]"),
  ].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === name,
  );
  if (!match) throw new Error(`no group labelled "${name}"`);
  return match;
}

/** The dropdown a user finds by its label, e.g. "Project". */
function selectLabelled(scope: ParentNode, label: string): HTMLSelectElement {
  const match = [...scope.querySelectorAll("select")].find(
    (node) => visible(node) && node.labels?.[0]?.textContent === label,
  );
  if (!match) throw new Error(`no visible select labelled "${label}"`);
  return match;
}

/** The Project picker's list, opened over New session from its button, with
 *  every repo's worktrees unfolded. */
async function projectList(scope: ParentNode): Promise<HTMLElement> {
  const trigger = group(scope, "Project").querySelector<HTMLButtonElement>(
    "button[aria-haspopup]",
  );
  if (!trigger) throw new Error("no Project picker");
  if (trigger.getAttribute("aria-expanded") !== "true") {
    trigger.click();
    // The picker's Dialog mounts its layers one tick after its first open.
    flushSync();
    await tick();
  }
  const list = openProjectList();
  if (!list) throw new Error("no project list open");
  for (;;) {
    const folded = list.querySelector('button[aria-expanded="false"]');
    if (!(folded instanceof HTMLButtonElement)) return list;
    folded.click();
    flushSync();
  }
}

/** The rows of the Project picker, as read out: each one says whether it is the choice. */
async function projectRows(scope: ParentNode): Promise<HTMLButtonElement[]> {
  return [
    ...(await projectList(scope)).querySelectorAll<HTMLButtonElement>(
      "button[aria-current]",
    ),
  ].filter(visible);
}

/** The options a dropdown (or the Project picker) offers, as read out. */
async function options(scope: ParentNode, label: string): Promise<string[]> {
  if (label === "Project") return (await projectRows(scope)).map(nameOf);
  return [...selectLabelled(scope, label).options].map(
    (option) => option.textContent ?? "",
  );
}

/** Pick the one option of a dropdown (or the Project picker) whose text includes `text`. */
async function choose(
  scope: ParentNode,
  label: string,
  text: string,
): Promise<void> {
  if (label === "Project") {
    const rows = (await projectRows(scope)).filter((row) =>
      nameOf(row).includes(text),
    );
    const [row] = rows;
    if (rows.length !== 1 || !row)
      throw new Error(`${rows.length} projects match "${text}"`);
    row.click();
    return;
  }
  const node = selectLabelled(scope, label);
  const matches = [...node.options].filter((option) =>
    option.textContent?.includes(text),
  );
  const [match] = matches;
  if (matches.length !== 1 || !match)
    throw new Error(`${matches.length} options of "${label}" match "${text}"`);
  select(node, match.value);
}

/** The chosen option of a dropdown as read out, or what the Project picker shows. */
function chosen(scope: ParentNode, label: string): string | undefined {
  if (label === "Project")
    return group(scope, "Project")
      .querySelector("button[aria-haspopup]")
      ?.textContent?.trim();
  const node = selectLabelled(scope, label);
  return node.options[node.selectedIndex]?.textContent?.trim();
}

function select(node: HTMLSelectElement, value: string): void {
  node.value = value;
  node.dispatchEvent(new Event("change", { bubbles: true }));
}

function typeInto(scope: ParentNode, label: string, text: string): void {
  const input = [...scope.querySelectorAll("input")].find(
    (node) => visible(node) && node.labels?.[0]?.textContent === label,
  );
  if (!input) throw new Error(`no visible field labelled "${label}"`);
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openSpawn(root: HTMLElement): Promise<HTMLElement> {
  buttonNamed(root, "New session").click();
  // The click opens the Dialog; it mounts its layers one tick after that.
  flushSync();
  await tick();
  const spawn = spawnDialog();
  expect(isOpen(spawn)).toBe(true);
  return spawn;
}

test("New session's dropdowns pick the machine, project and approval mode that Start sends", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);

  await choose(spawn, "Machine", "laptop");
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  await choose(spawn, "Approval mode", "Write mode");
  buttonNamed(spawn, "Start session").click();

  expect(spawned).toEqual([
    {
      machineId: "desk",
      cwd: "/p/beta",
      model: undefined,
      approvalMode: "write",
    },
  ]);
});

test("each machine keeps its own directory while switching between them", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "laptop");
  await choose(spawn, "Project", "Custom directory");
  typeInto(spawn, "Working directory (cwd)", "/srv/scratch");
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  await choose(spawn, "Machine", "laptop");
  buttonNamed(spawn, "Start session").click();

  expect(spawned.map(({ machineId, cwd }) => ({ machineId, cwd }))).toEqual([
    { machineId: "laptop", cwd: "/srv/scratch" },
  ]);
});

test("Remove drops a project, and it stays gone as the same sessions keep reporting and after a reload", async () => {
  const { root, draw } = workspace();
  const spawn = await openSpawn(root);
  const projects = async (): Promise<string[]> => options(spawn, "Project");
  expect((await projects()).some((label) => label.includes("/p/alpha"))).toBe(
    true,
  );

  buttonNamed(await projectList(spawn), "Manage").click();
  buttonNamed(
    await projectList(spawn),
    "Remove alpha from this device's list",
  ).click();
  expect((await projects()).some((label) => label.includes("/p/alpha"))).toBe(
    false,
  );
  draw();
  expect((await projects()).some((label) => label.includes("/p/alpha"))).toBe(
    false,
  );

  const reloaded = workspace();
  const again = await openSpawn(reloaded.root);
  const listed = await options(again, "Project");
  expect(listed.some((label) => label.includes("/p/alpha"))).toBe(false);
  expect(listed.some((label) => label.includes("/p/beta"))).toBe(true);
});

test("Hide drops a project, Settings > Projects lists it, and Unhide brings it back", async () => {
  const { root, history } = workspace();
  let spawn = await openSpawn(root);
  buttonNamed(await projectList(spawn), "Manage").click();
  buttonNamed(await projectList(spawn), "Hide alpha").click();
  expect(
    (await options(spawn, "Project")).some((label) =>
      label.includes("/p/alpha"),
    ),
  ).toBe(false);
  buttonNamed(spawn, "Close new session").click();
  history.flush();

  const settings = await openSettings(root);
  const projects = openSettingsPage(settings, "Projects");
  const hidden = group(projects, "Hidden projects");
  expect(hidden.textContent).toContain("/p/alpha");
  buttonNamed(settings, "Unhide alpha on desk").click();
  flushSync();
  expect(hidden.textContent).not.toContain("/p/alpha");
  // With none left, focus lands on the list's heading.
  expect(document.activeElement?.textContent).toBe("Hidden projects");
  buttonNamed(settings, "Close settings").click();
  history.flush();

  spawn = await openSpawn(root);
  expect(
    (await options(spawn, "Project")).some((label) =>
      label.includes("/p/alpha"),
    ),
  ).toBe(true);
});

test("a machine's cached catalog is offered, and the model picked from it is what Start sends", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  const picker = group(spawn, "Model (optional)");

  buttonStarting(picker, "Models").click();
  const offered = [...picker.querySelectorAll("button")]
    .filter(visible)
    .map(nameOf);
  expect(offered).toEqual(expect.arrayContaining(["Opus", "Coder"]));
  buttonNamed(picker, "Opus").click();
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)?.model).toBe(OPUS.id);
});

test("a model picked from one machine's catalog is not sent to another machine", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  const picker = group(spawn, "Model (optional)");
  buttonStarting(picker, "Models").click();
  buttonNamed(picker, "Opus").click();

  await choose(spawn, "Machine", "laptop");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)?.machineId).toBe("laptop");
  expect(spawned.at(-1)?.model).toBeUndefined();
});

test("a model picked in a cancelled New session does not come back when it is opened from a session", async () => {
  const { root, history, spawned, handlers } = workspace();
  let spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  const picker = group(spawn, "Model (optional)");
  buttonStarting(picker, "Models").click();
  buttonNamed(picker, "Opus").click();
  buttonNamed(spawn, "Close new session").click();
  history.flush();

  // From a laptop session, then over to desk: desk starts at its (unset)
  // saved default, not at the abandoned pick.
  renderSessionView(
    root,
    session("c", "/home/me/gamma"),
    emptyTranscript(),
    handlers,
    [],
    { models: [], roles: [] },
    { tree: tree(), sessionPulse: () => null, orbState: () => null },
  );
  spawn = await openSpawn(root);
  expect(chosen(spawn, "Machine")).toContain("laptop");
  await choose(spawn, "Machine", "desk");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)?.machineId).toBe("desk");
  expect(spawned.at(-1)?.model).toBeUndefined();
});

test("a machine with no cached catalog offers only a typed model id", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "laptop");
  const models = group(spawn, "Model (optional)");
  expect([...models.querySelectorAll("button")].filter(visible)).toEqual([]);

  typeInto(models, "Model id", "  local/qwen  ");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)).toEqual({
    machineId: "laptop",
    cwd: "/home/me/gamma",
    model: "local/qwen",
    approvalMode: "always-ask",
  });
});

test("New session does not say a machine has no model list while its catalog is on its way, and says so once the machine confirmed it has none", async () => {
  const store = new AppStore();
  store.setMachineList(["laptop"]);
  store.applyFrame("laptop", { t: "replayStart" });
  store.applyFrame("laptop", {
    t: "sessions",
    sessions: [session("c", "/home/me/gamma")],
  });
  // The handlers New session needs, as `workspace` builds them, over the
  // store; the app's timers on a clock that never moves.
  const clock = new ManualClock();
  const { handlers } = workspace({ schedule: clock.schedule, now: clock.now });
  document.body.replaceChildren();
  const { root } = mountWorkspace(store, handlers);
  const spawn = await openSpawn(root);
  const models = (): string =>
    group(spawn, "Model (optional)").textContent ?? "";
  expect(models()).not.toContain("no model list");

  // Its replay ends without a session reporting a catalog.
  store.applyFrame("laptop", { t: "replayEnd" });
  expect(models()).toContain(
    "This device has no model list for this machine yet",
  );
});

test("the composer's picker still sets the session's model and effort, closing with one history entry", async () => {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const calls: string[][] = [];
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: (close) => nav.overlay(close),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async (sessionId, id) => {
      calls.push(["model", sessionId, id]);
      return true;
    },
    onSetThinkingLevel: async (sessionId, level) => {
      calls.push(["effort", sessionId, level]);
      return true;
    },
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
  };
  const meta = session("s1", "/p/alpha", OPUS.id);
  const view = new SessionView(
    meta,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  document.body.append(view.node);
  view.update(meta, emptyTranscript(), handlers, [], {
    models: [OPUS, CODER],
    roles: [TASK],
    currentId: OPUS.id,
    currentEffort: "low",
  });
  /** The open "Model and effort" sheet, portalled to the body; undefined while closed. */
  const drawer = (): HTMLElement | undefined => {
    flushSync();
    return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
      (node) =>
        document.getElementById(node.getAttribute("aria-labelledby") ?? "")
          ?.textContent === "Model and effort",
    );
  };
  const openDrawer = async (): Promise<HTMLElement> => {
    buttonStarting(view.node, "Change model").click();
    flushSync();
    await tick();
    const open = drawer();
    if (!open) throw new Error("no model drawer");
    return open;
  };
  const pick = async (list: string, row: string): Promise<void> => {
    const open = await openDrawer();
    expect(history.position()).toBe(1);
    buttonStarting(open, list).click();
    buttonStarting(open, row).click();
    expect(drawer() === undefined).toBe(true);
    history.flush();
    expect(history.position()).toBe(0);
  };

  await pick("Models", "Coder");
  await pick("Roles", "task");
  await pick("Effort", "high");
  expect(calls).toEqual([
    ["model", "s1", CODER.id],
    ["model", "s1", CODER.id],
    ["effort", "s1", "high"],
    ["effort", "s1", "high"],
  ]);

  // Back inside the drawer returns to its root list without a history entry.
  const open = await openDrawer();
  buttonStarting(open, "Models").click();
  buttonNamed(open, "Back").click();
  expect(nameOf(buttonStarting(open, "Models"))).toContain(OPUS.name);
  expect(history.position()).toBe(1);
  view.dispose();
});

/** Settings, open at its category list. On its Projects and New sessions
 *  pages each machine has its own row, named by the machine, as Machines does. */
async function openSettings(root: HTMLElement): Promise<HTMLElement> {
  buttonNamed(root, "Settings").click();
  flushSync();
  await tick();
  return dialog("Settings");
}

test("a dropdown shows its saved choice even when that choice means none", async () => {
  const { root, history } = workspace();
  const settings = await openSettings(root);
  openSettingsPage(settings, "New sessions");
  expect(chosen(settings, "Default machine")).toBe("No default");
  expect(chosen(settings, "Default effort")).toBe("omp default");
  settingsBack(settings);
  history.flush();
  const projects = openSettingsPage(settings, "Projects");
  expect(chosen(projects, "desk")).toBe("None");
  buttonNamed(settings, "Close settings").click();
  history.flush();

  const spawn = await openSpawn(root);
  expect(chosen(spawn, "Effort")).toBe("omp default");
  await choose(spawn, "Project", "Custom directory");
  expect(chosen(spawn, "Project")).toStartWith("Custom directory");
});

test("the default machine, its typed default model and the default effort preselect New session and are what Start sends", async () => {
  const { root, history, spawned } = workspace();
  const settings = await openSettings(root);
  const launch = openSettingsPage(settings, "New sessions");
  select(selectLabelled(settings, "Default machine"), "laptop");
  select(selectLabelled(settings, "Default effort"), "high");
  // The laptop has no cached catalog: its default model is typed.
  typeInto(group(launch, "laptop"), "Model id", "local/qwen");
  buttonNamed(settings, "Close settings").click();
  history.flush();

  const spawn = await openSpawn(root);
  expect(chosen(spawn, "Machine")).toContain("laptop");
  expect(chosen(spawn, "Effort")).toBe("High");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)).toEqual({
    machineId: "laptop",
    cwd: "/home/me/gamma",
    model: "local/qwen",
    thinkingLevel: "high",
    approvalMode: "always-ask",
  });
});

test("a machine's default project and a default model picked from its catalog in Settings start New session there", async () => {
  const { root, history, spawned } = workspace();
  const settings = await openSettings(root);
  const projects = openSettingsPage(settings, "Projects");
  select(selectLabelled(projects, "desk"), "/p/beta");
  settingsBack(settings);
  history.flush();
  const launch = openSettingsPage(settings, "New sessions");
  const deskModel = group(launch, "desk");
  buttonStarting(deskModel, "Models").click();
  buttonNamed(deskModel, "Opus").click();
  buttonNamed(settings, "Close settings").click();
  history.flush();

  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  expect(chosen(spawn, "Project")).toContain("/p/beta");
  // Without a saved effort, New session leaves it to omp; one chosen here is sent.
  expect(chosen(spawn, "Effort")).toBe("omp default");
  await choose(spawn, "Effort", "Low");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)).toEqual({
    machineId: "desk",
    cwd: "/p/beta",
    model: OPUS.id,
    thinkingLevel: "low",
    approvalMode: "always-ask",
  });
});

test("hiding the default project in New session clears it in Settings", async () => {
  const { root, history } = workspace();
  let settings = await openSettings(root);
  let projects = openSettingsPage(settings, "Projects");
  select(selectLabelled(projects, "desk"), "/p/alpha");
  buttonNamed(settings, "Close settings").click();
  history.flush();

  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  buttonNamed(await projectList(spawn), "Manage").click();
  buttonNamed(await projectList(spawn), "Hide alpha").click();
  buttonNamed(spawn, "Close new session").click();
  history.flush();

  settings = await openSettings(root);
  projects = openSettingsPage(settings, "Projects");
  expect(selectLabelled(projects, "desk").value).toBe("");
});

test("each choice in Settings > New sessions and Projects says what it did", async () => {
  const { root, history } = workspace();
  const settings = await openSettings(root);
  /** The page's status lines, as read out. */
  const said = (section: string): string[] => {
    flushSync();
    return [
      ...group(settings, section).querySelectorAll('[role="status"]'),
    ].map((node) => node.textContent ?? "");
  };
  const launch = openSettingsPage(settings, "New sessions");
  select(selectLabelled(settings, "Default machine"), "desk");
  expect(said("New sessions")).toEqual([
    "New session starts on desk whenever it is online.",
    "",
  ]);
  select(selectLabelled(settings, "Default machine"), "");
  expect(said("New sessions")[0]).toBe(
    "New session starts on the machine you chose last.",
  );
  select(selectLabelled(settings, "Default effort"), "high");
  expect(said("New sessions")[0]).toBe("New sessions start at High effort.");
  select(selectLabelled(settings, "Default effort"), "");
  expect(said("New sessions")[0]).toBe(
    "New sessions start at omp's default effort.",
  );
  select(selectLabelled(settings, "Default approval mode"), "yolo");
  expect(said("New sessions")[0]).toBe(
    "Allow all tools (yolo) is the default approval mode in this browser.",
  );

  // A typed model id is saved as typed, and said once the field is left.
  const laptop = group(launch, "laptop");
  typeInto(laptop, "Model id", "local/qwen");
  expect(said("New sessions")[0]).toStartWith("Allow all tools");
  [...laptop.querySelectorAll("input")]
    .find((node) => node.labels?.[0]?.textContent === "Model id")
    ?.dispatchEvent(new Event("change", { bubbles: true }));
  expect(said("New sessions")[0]).toBe(
    "New sessions on laptop start with local/qwen.",
  );
  const desk = group(launch, "desk");
  buttonStarting(desk, "Models").click();
  buttonNamed(desk, "Opus").click();
  expect(said("New sessions")[0]).toBe(
    `New sessions on desk start with ${OPUS.id}.`,
  );
  buttonNamed(desk, "omp default").click();
  expect(said("New sessions")[0]).toBe(
    "New sessions on desk start with omp's default model.",
  );

  select(selectLabelled(settings, "Default send action"), "steer");
  expect(said("New sessions")[1]).toBe("Steer is the default in this browser.");

  settingsBack(settings);
  history.flush();
  const projects = openSettingsPage(settings, "Projects");
  select(selectLabelled(projects, "desk"), "/p/beta");
  expect(said("Projects")).toEqual(["New session on desk starts in beta."]);
  select(selectLabelled(projects, "desk"), "");
  expect(said("Projects")).toEqual([
    "New session on desk starts in the project you chose last.",
  ]);
});

/** A host answering Past sessions: requests are recorded, answers set by the test.
 *  `allProjects` is whether the machine's agent says it answers without a cwd. */
function pastSessions({ allProjects = false } = {}) {
  const requests: { machineId: string; cwd: string | undefined }[] = [];
  const answers = new Map<string, HistoryEntry[]>();
  const key = (machineId: string, cwd: string | undefined) =>
    `${machineId} ${cwd ?? "*"}`;
  const history: NonNullable<ControlHandlers["history"]> = {
    request: (machineId, cwd) => {
      requests.push({ machineId, cwd });
      answers.delete(key(machineId, cwd));
      return true;
    },
    entries: (machineId, cwd) => answers.get(key(machineId, cwd)),
    allProjects: () => allProjects,
  };
  const answer = (
    machineId: string,
    cwd: string | undefined,
    entries: HistoryEntry[],
  ) => answers.set(key(machineId, cwd), entries);
  return { history, requests, answer };
}

function statusText(scope: ParentNode): string[] {
  flushSync();
  return [...scope.querySelectorAll<HTMLElement>("[role=status]")]
    .filter(visible)
    .map((node) => node.textContent ?? "")
    .filter((text) => text !== "");
}

/** Whether a visible past-session row named `name` is listed. */
function hasRow(scope: ParentNode, name: string): boolean {
  flushSync();
  return [...scope.querySelectorAll("button")].some(
    (node) => visible(node) && nameOf(node).startsWith(name),
  );
}

/** The Past sessions panel's `aria-busy`. */
function panelBusy(scope: ParentNode): string | null | undefined {
  flushSync();
  return scope.querySelector(".past .panel")?.getAttribute("aria-busy");
}

test("Past sessions asks the chosen machine about the chosen project, loads, then lists or says there are none", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, draw } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  const toggle = buttonNamed(spawn, "Past sessions");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  flushSync();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(past.requests).toEqual([{ machineId: "desk", cwd: "/p/beta" }]);
  // Pending is not loading: the text waits Hardpoint's 300 ms delay.
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  clock.advance(299);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  clock.advance(1);
  expect(statusText(spawn)).toContain("Loading past sessions…");

  const now = Date.now();
  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: now - 7_200_000,
      lastActiveAt: now - 3_600_000,
    },
    { sessionId: "abcdef0123456789", startedAt: 0, lastActiveAt: 0 },
  ]);
  draw();
  // The answer is in, but the text it replaces was shown just now: it holds
  // 400 ms, and the rows wait with it.
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(hasRow(spawn, "Fix login")).toBe(false);
  clock.advance(399);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(hasRow(spawn, "Fix login")).toBe(false);
  clock.advance(1);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  expect(buttonStarting(spawn, "Fix login").textContent).toContain(
    "1 hour ago",
  );
  // Untitled: the id's first characters name it.
  buttonStarting(spawn, "abcdef01");

  // Another project is asked about afresh; this one has none.
  await choose(spawn, "Project", "/p/alpha");
  buttonNamed(spawn, "Past sessions").click();
  expect(past.requests.at(-1)).toEqual({ machineId: "desk", cwd: "/p/alpha" });
  past.answer("desk", "/p/alpha", []);
  draw();
  expect(statusText(spawn)).toContain("No past sessions in this project.");
});

test("All projects is offered only when the machine's agent says it answers it", async () => {
  const old = pastSessions();
  const { root } = workspace({ history: old.history });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  flushSync();
  expect(
    [...spawn.querySelectorAll("button")].some(
      (node) => visible(node) && nameOf(node) === "All projects",
    ),
  ).toBe(false);
  // An older agent needs a project: without one, Past sessions stays off.
  await choose(spawn, "Project", "Custom directory");
  typeInto(spawn, "Working directory (cwd)", "");
  expect(buttonNamed(spawn, "Past sessions").disabled).toBe(true);
});

test("All projects lists every project's sessions with each row's folder, and resuming one starts in that row's folder", async () => {
  const past = pastSessions({ allProjects: true });
  const clock = pastClock();
  const { root, draw, spawned } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  expect(past.requests).toEqual([{ machineId: "desk", cwd: "/p/beta" }]);

  const all = buttonNamed(spawn, "All projects");
  expect(all.getAttribute("aria-pressed")).toBe("false");
  all.click();
  flushSync();
  expect(all.getAttribute("aria-pressed")).toBe("true");
  expect(past.requests.at(-1)).toEqual({ machineId: "desk", cwd: undefined });
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");

  past.answer("desk", undefined, [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      cwd: "/p/alpha",
      startedAt: 1,
      lastActiveAt: Date.now() - 3_600_000,
    },
    {
      sessionId: "abcdef0123456789",
      title: "Elsewhere",
      cwd: "/srv/other",
      startedAt: 1,
      lastActiveAt: Date.now() - 7_200_000,
    },
  ]);
  draw();
  clock.advance(400);
  expect(buttonStarting(spawn, "Fix login").getAttribute("aria-label")).toBe(
    "Fix login, alpha, last active 1 hour ago",
  );
  expect(buttonStarting(spawn, "Fix login").textContent).toContain("alpha");

  // A folder this device does not list is still the one Start runs in.
  buttonStarting(spawn, "Elsewhere").click();
  expect(chosen(spawn, "Project")).toStartWith("Custom directory");
  expect(
    [...spawn.querySelectorAll("input")].find(
      (node) => visible(node) && node.value === "/srv/other",
    ),
  ).toBeDefined();
  buttonNamed(spawn, "Resume session").click();
  expect(spawned).toEqual([
    {
      machineId: "desk",
      cwd: "/srv/other",
      thinkingLevel: undefined,
      approvalMode: "always-ask",
      resume: "abcdef0123456789",
    },
  ]);
});

test("All projects opens without a chosen project, a listed folder is chosen on resume, and This project goes back to one folder", async () => {
  const past = pastSessions({ allProjects: true });
  const { root, draw, spawned } = workspace({ history: past.history });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "Custom directory");
  // Custom directory starts with the last project; empty it.
  typeInto(spawn, "Working directory (cwd)", "");
  buttonNamed(spawn, "Past sessions").click();
  expect(past.requests).toEqual([{ machineId: "desk", cwd: undefined }]);
  const all = buttonNamed(spawn, "All projects");
  expect(all.getAttribute("aria-pressed")).toBe("true");
  // With no project chosen there is no single folder to go back to.
  expect(all.disabled).toBe(true);

  past.answer("desk", undefined, [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      cwd: "/p/alpha",
      startedAt: 1,
      lastActiveAt: 2,
    },
  ]);
  draw();
  buttonStarting(spawn, "Fix login").click();
  expect(chosen(spawn, "Project")).toBe("alpha/p/alpha");
  buttonNamed(spawn, "Resume session").click();
  expect(spawned.at(-1)?.cwd).toBe("/p/alpha");
  expect(spawned.at(-1)?.resume).toBe("0f1e2d3c-4b5a");
});

test("a project change keeps All projects open, and This project asks only that folder", async () => {
  const past = pastSessions({ allProjects: true });
  const { root, draw } = workspace({ history: past.history });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  buttonNamed(spawn, "All projects").click();
  past.answer("desk", undefined, []);
  draw();
  expect(statusText(spawn)).toContain("No past sessions on this machine.");

  await choose(spawn, "Project", "/p/alpha");
  expect(buttonNamed(spawn, "All projects").getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(past.requests).toHaveLength(2);

  buttonNamed(spawn, "All projects").click();
  expect(past.requests.at(-1)).toEqual({ machineId: "desk", cwd: "/p/alpha" });
  expect(buttonNamed(spawn, "All projects").getAttribute("aria-pressed")).toBe(
    "false",
  );
});

test("All projects keeps the deadline and Retry, asking every project again", async () => {
  const past = pastSessions({ allProjects: true });
  const clock = pastClock();
  const { root } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  buttonNamed(spawn, "All projects").click();
  expect(clock.pending()).toBe(1);

  clock.advance(PAST_ANSWER_MS - 1);
  expect(statusText(spawn).join(" ")).not.toContain(
    "No answer from this machine",
  );
  clock.advance(1);
  expect(statusText(spawn).join(" ")).toContain("No answer from this machine");
  buttonNamed(spawn, "Retry").click();
  expect(past.requests.at(-1)).toEqual({ machineId: "desk", cwd: undefined });
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(clock.pending()).toBe(1);
});

/** A ManualClock that also counts the Past sessions deadlines (the 10 s
 *  timers) still pending, so a test pins that closing the list drops them
 *  while the loading text's delay and hold run beside them. */
function pastClock() {
  const clock = new ManualClock();
  let pending = 0;
  const schedule: NonNullable<ControlHandlers["schedule"]> = (fn, ms) => {
    if (ms !== PAST_ANSWER_MS) return clock.schedule(fn, ms);
    pending += 1;
    let live = true;
    const done = (): void => {
      if (!live) return;
      live = false;
      pending -= 1;
    };
    const cancel = clock.schedule(() => {
      done();
      fn();
    }, ms);
    return () => {
      done();
      cancel();
    };
  };
  return {
    schedule,
    now: clock.now,
    advance: (ms: number): void => clock.advance(ms),
    pending: () => pending,
  };
}

test("Past sessions that never answer say so after the deadline, Retry asks again, and a late answer still lists", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, draw } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(clock.pending()).toBe(1);
  expect(
    [...spawn.querySelectorAll("button")].some(
      (node) => visible(node) && nameOf(node) === "Retry",
    ),
  ).toBe(false);

  clock.advance(PAST_ANSWER_MS - 301);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  clock.advance(1);
  expect(statusText(spawn).join(" ")).toContain("No answer from this machine");
  expect(statusText(spawn)).not.toContain("Loading past sessions…");

  buttonNamed(spawn, "Retry").click();
  expect(past.requests).toEqual([
    { machineId: "desk", cwd: "/p/beta" },
    { machineId: "desk", cwd: "/p/beta" },
  ]);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(clock.pending()).toBe(1);

  // The answer comes after the second deadline: it lists, with Retry gone.
  clock.advance(PAST_ANSWER_MS - 300);
  expect(statusText(spawn).join(" ")).toContain("No answer from this machine");
  const now = Date.now();
  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: now - 7_200_000,
      lastActiveAt: now - 3_600_000,
    },
  ]);
  draw();
  expect(buttonStarting(spawn, "Fix login").getAttribute("aria-label")).toBe(
    "Fix login, last active 1 hour ago",
  );
  expect(
    [...spawn.querySelectorAll("button")].some(
      (node) => visible(node) && nameOf(node) === "Retry",
    ),
  ).toBe(false);
});

test("an answer under 300 ms away shows at once and the loading text never shows", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, draw } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  flushSync();
  clock.advance(299);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  expect(panelBusy(spawn)).toBe("false");

  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: 1,
      lastActiveAt: 2,
    },
  ]);
  draw();
  expect(hasRow(spawn, "Fix login")).toBe(true);
  clock.advance(1_000);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  expect(panelBusy(spawn)).toBe("false");

  // A list with none answers at once too.
  await choose(spawn, "Project", "/p/alpha");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/alpha", []);
  draw();
  expect(statusText(spawn)).toContain("No past sessions in this project.");
  clock.advance(1_000);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
});

test("an answer that lands while the loading text is shown waits out its 400 ms hold, then lists or says there are none", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, draw } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  flushSync();
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(panelBusy(spawn)).toBe("true");

  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: 1,
      lastActiveAt: 2,
    },
  ]);
  draw();
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(hasRow(spawn, "Fix login")).toBe(false);
  clock.advance(399);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(hasRow(spawn, "Fix login")).toBe(false);
  expect(panelBusy(spawn)).toBe("true");
  clock.advance(1);
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
  expect(hasRow(spawn, "Fix login")).toBe(true);
  expect(panelBusy(spawn)).toBe("false");

  // Another project, whose answer says there are none.
  await choose(spawn, "Project", "/p/alpha");
  buttonNamed(spawn, "Past sessions").click();
  flushSync();
  clock.advance(300);
  expect(statusText(spawn)).toContain("Loading past sessions…");
  past.answer("desk", "/p/alpha", []);
  draw();
  expect(statusText(spawn)).toContain("Loading past sessions…");
  expect(statusText(spawn)).not.toContain("No past sessions in this project.");
  clock.advance(399);
  expect(statusText(spawn)).not.toContain("No past sessions in this project.");
  clock.advance(1);
  expect(statusText(spawn)).toContain("No past sessions in this project.");
  expect(statusText(spawn)).not.toContain("Loading past sessions…");
});

test("an answer before the deadline, or closing Past sessions, drops the deadline", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, draw } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", []);
  draw();
  clock.advance(PAST_ANSWER_MS);
  expect(statusText(spawn)).toContain("No past sessions in this project.");

  buttonNamed(spawn, "Past sessions").click();
  buttonNamed(spawn, "Past sessions").click();
  expect(clock.pending()).toBe(1);
  buttonNamed(spawn, "Past sessions").click();
  expect(clock.pending()).toBe(0);
});

test("choosing another machine, or closing New session, drops the deadline, and New session opens with Past sessions closed", async () => {
  const past = pastSessions();
  const clock = pastClock();
  const { root, history } = workspace({
    history: past.history,
    schedule: clock.schedule,
    now: clock.now,
  });
  let spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  expect(clock.pending()).toBe(1);
  await choose(spawn, "Machine", "laptop");
  flushSync();
  expect(clock.pending()).toBe(0);

  await choose(spawn, "Machine", "desk");
  buttonNamed(spawn, "Past sessions").click();
  expect(clock.pending()).toBe(1);
  buttonNamed(spawn, "Close new session").click();
  expect(isOpen(spawn)).toBe(false);
  history.flush();
  expect(clock.pending()).toBe(0);

  spawn = await openSpawn(root);
  expect(
    buttonNamed(spawn, "Past sessions").getAttribute("aria-expanded"),
  ).toBe("false");
});

test("Start new instead returns focus to Past sessions", async () => {
  const past = pastSessions();
  const { root, draw } = workspace({ history: past.history });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", [
    { sessionId: "0f1e2d3c-4b5a", startedAt: 1, lastActiveAt: 2 },
  ]);
  draw();
  buttonStarting(spawn, "0f1e2d3c").click();
  buttonNamed(spawn, "Start new instead").click();
  expect(document.activeElement).toBe(buttonNamed(spawn, "Past sessions"));
});

test("resuming a past session hides the model, keeps the saved approval mode, and sends resume without a model", async () => {
  const past = pastSessions();
  const { root, history, draw, spawned } = workspace({
    history: past.history,
  });
  const settings = await openSettings(root);
  openSettingsPage(settings, "New sessions");
  select(selectLabelled(settings, "Default approval mode"), "write");
  buttonNamed(settings, "Close settings").click();
  history.flush();

  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: 1,
      lastActiveAt: 2,
    },
  ]);
  draw();
  buttonStarting(spawn, "Fix login").click();

  expect(visible(group(spawn, "Model (optional)"))).toBe(false);
  expect(chosen(spawn, "Approval mode")).toBe("Write mode");
  await choose(spawn, "Effort", "High");
  buttonNamed(spawn, "Resume session").click();
  expect(spawned).toEqual([
    {
      machineId: "desk",
      cwd: "/p/beta",
      thinkingLevel: "high",
      approvalMode: "write",
      resume: "0f1e2d3c-4b5a",
    },
  ]);
  expect("model" in (spawned[0] ?? {})).toBe(false);
});

test("choosing another project, or Start new instead, leaves resume and brings the model back", async () => {
  const past = pastSessions();
  const { root, draw, spawned } = workspace({ history: past.history });
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", [
    { sessionId: "0f1e2d3c-4b5a", startedAt: 1, lastActiveAt: 2 },
  ]);
  draw();
  buttonStarting(spawn, "0f1e2d3c").click();
  buttonNamed(spawn, "Start new instead").click();
  expect(visible(group(spawn, "Model (optional)"))).toBe(true);

  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", [
    { sessionId: "0f1e2d3c-4b5a", startedAt: 1, lastActiveAt: 2 },
  ]);
  draw();
  buttonStarting(spawn, "0f1e2d3c").click();
  await choose(spawn, "Project", "/p/alpha");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)?.resume).toBeUndefined();
  expect(spawned.at(-1)?.cwd).toBe("/p/alpha");
});

test("redrawing the waiting screen keeps its spinner running, and a failure swaps it", () => {
  const { root, handlers } = workspace();
  const pending = {
    machineId: "desk",
    cwd: "/p/alpha",
    project: "alpha",
    spawnId: "spawn-1",
    status: "waiting" as const,
  };
  renderSpawnPending(root, pending, handlers);
  const spinner = root.querySelector(".spawn-spinner");
  expect(spinner).not.toBeNull();
  // Every store change redraws; a new node would restart the animation.
  renderSpawnPending(root, pending, handlers);
  renderSpawnPending(root, pending, handlers);
  expect(root.querySelector(".spawn-spinner")).toBe(spinner);

  renderSpawnPending(root, { ...pending, status: "failed" }, handlers);
  expect(root.querySelector(".spawn-spinner")).toBeNull();
  // Retried: the spinner comes back.
  renderSpawnPending(root, pending, handlers);
  expect(root.querySelector(".spawn-spinner")).not.toBeNull();
});

test("a resume open in another omp says so, and only a held one offers the fork", async () => {
  let forks = 0;
  const sent = Promise.withResolvers<boolean>();
  const { root, handlers } = workspace({
    onForkSpawn: () => {
      forks += 1;
      return sent.promise;
    },
  });
  const pending = {
    machineId: "desk",
    cwd: "/p/alpha",
    project: "alpha",
    spawnId: "spawn-1",
    resume: "0f1e2d3c-4b5a",
  };
  const text = (selector: string): string =>
    root.querySelector(`.workspace-pending ${selector}`)?.textContent ?? "";
  const fork = (): HTMLButtonElement | undefined =>
    [...root.querySelectorAll(".workspace-pending button")].find(
      (node): node is HTMLButtonElement =>
        visible(node) && nameOf(node) === "Open a fork anyway",
    );

  renderSpawnPending(root, { ...pending, status: "waiting" }, handlers);
  expect(text(".eyebrow")).toBe("Resuming session");
  expect(fork()).toBeUndefined();

  // Open in an omp with the bridge: it waits to open that session.
  renderSpawnPending(root, { ...pending, status: "live" }, handlers);
  expect(text(".eyebrow")).toBe("Already open on the desk");
  expect(text(".workspace-start-title")).toBe("alpha");
  expect(root.querySelector(".spawn-spinner")).not.toBeNull();
  expect(fork()).toBeUndefined();
  expect(buttonNamed(root, "Cancel")).toBeDefined();

  // Held without the bridge: nothing launched, and the fork is the user's call.
  renderSpawnPending(root, { ...pending, status: "held" }, handlers);
  expect(text(".workspace-start-title")).toBe(
    "Open in another omp on the desk (not bridged)",
  );
  expect(root.querySelector(".spawn-spinner")).toBeNull();
  expect(buttonNamed(root, "Back to sessions")).toBeDefined();
  const button = fork();
  if (!button) throw new Error("no fork button");
  button.click();
  button.click();
  // One fork per click, even when clicked again before it is sent.
  expect(forks).toBe(1);
  expect(button.disabled).toBe(true);
  sent.resolve(false);
  await sent.promise;
  await Promise.resolve();
  expect(button.disabled).toBe(false);

  // Where no host can answer, there is no fork to offer.
  const preview = workspace();
  renderSpawnPending(
    preview.root,
    { ...pending, status: "held" },
    preview.handlers,
  );
  expect(
    [...preview.root.querySelectorAll(".workspace-pending button")].some(
      (node) => visible(node) && nameOf(node) === "Open a fork anyway",
    ),
  ).toBe(false);
});

test("a refused start names the host's reason and detail, and Try again reopens New session with the same choices", async () => {
  let cancels = 0;
  const { root, handlers } = workspace({
    onCancelSpawn: () => {
      cancels += 1;
    },
  });
  const pending = {
    machineId: "desk",
    cwd: "/p/beta",
    project: "beta",
    spawnId: "spawn-1",
    options: { cwd: "/p/beta", approvalMode: "write" as const },
    status: "failed" as const,
    failure: { code: "bad-cwd" as const, detail: "no such folder" },
  };
  renderSpawnPending(root, pending, handlers);
  const screen = root.querySelector(".workspace-pending")?.textContent ?? "";
  expect(screen).toContain("no such folder");
  expect(screen).toContain("That folder doesn't work");

  buttonNamed(root, "Try again").click();
  // The reopened Dialog mounts its layers one tick after the click.
  flushSync();
  await tick();
  expect(cancels).toBe(1);
  const spawn = spawnDialog();
  expect(isOpen(spawn)).toBe(true);
  expect(chosen(spawn, "Machine")).toContain("desk");
  expect(chosen(spawn, "Project")).toContain("/p/beta");
  expect(chosen(spawn, "Approval mode")).toBe("Write mode");
});

test("a start that never answered also offers Try again, and a waiting one does not", () => {
  const { root, handlers } = workspace();
  const pending = {
    machineId: "desk",
    cwd: "/p/alpha",
    project: "alpha",
    spawnId: "spawn-1",
  };
  renderSpawnPending(root, { ...pending, status: "waiting" }, handlers);
  expect(() => buttonNamed(root, "Try again")).toThrow();
  renderSpawnPending(root, { ...pending, status: "failed" }, handlers);
  expect(buttonNamed(root, "Try again")).toBeDefined();
  expect(buttonNamed(root, "Back to sessions")).toBeDefined();
});

test("New session lists worktrees folded under their repo, picking one starts there, and the grouping survives a reload", async () => {
  const { root, handlers, spawned } = workspace();
  const worktree = (id: string, name: string): SessionMeta => ({
    ...session(id, `/wt/${name}`),
    repo: "omp",
    worktree: name,
  });
  renderTree(
    root,
    assembleTree([
      {
        machineId: "desk",
        label: "desk",
        sessions: [
          session("m", "/src/omp"),
          worktree("w1", "web-shell"),
          worktree("w2", "integration"),
        ],
      },
    ]),
    handlers,
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  const picker = group(spawn, "Project");
  // The button opens the list as a dialog of its own, stacked over New
  // session, so taps and focus reach it.
  picker.querySelector<HTMLButtonElement>("button[aria-haspopup]")?.click();
  flushSync();
  await tick();
  const list = openProjectList();
  if (!list) throw new Error("no project list open");
  expect(list.contains(document.activeElement)).toBe(true);
  // Folded: the repo shows its worktree count, not each worktree.
  const fold = buttonNamed(list, "omp: 2 worktrees");
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(
    [...list.querySelectorAll("button")].filter(visible).map(nameOf),
  ).not.toContain("web-shell, worktree of omp · /wt/web-shell");
  buttonNamed(list, "Close project list").click();
  expect(openProjectList()).toBeUndefined();
  expect(isOpen(spawn)).toBe(true);

  await choose(spawn, "Project", "web-shell");
  expect(chosen(spawn, "Project")).toBe("ompweb-shell/wt/web-shell");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.at(-1)?.cwd).toBe("/wt/web-shell");

  // The host named the repo; it is remembered with the project, so the
  // worktrees group under it without their sessions.
  const reloaded = workspace();
  const again = await openSpawn(reloaded.root);
  await choose(again, "Machine", "desk");
  expect(await options(again, "Project")).toEqual([
    "alpha · /p/alpha",
    "beta · /p/beta",
    "omp · /src/omp",
    "integration, worktree of omp · /wt/integration",
    "web-shell, worktree of omp · /wt/web-shell",
    "Custom directory…",
  ]);
});

test("Escape, back and Escape aimed at New session close only the project list, and focus returns to its button", async () => {
  const { root, history } = workspace();
  const spawn = await openSpawn(root);
  const trigger = group(spawn, "Project").querySelector(
    "button[aria-haspopup]",
  );
  const listOpen = (): boolean => openProjectList() !== undefined;
  // New session holds one history entry, the open list one more.
  await projectList(spawn);
  expect(history.position()).toBe(2);

  // The list takes Escape, so New session never sees it.
  const keydown = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  document.activeElement?.dispatchEvent(keydown);
  history.flush();
  expect(keydown.defaultPrevented).toBe(true);
  expect(listOpen()).toBe(false);
  expect(isOpen(spawn)).toBe(true);
  expect(history.position()).toBe(1);
  expect(document.activeElement).toBe(trigger);

  await projectList(spawn);
  pressBack(history);
  expect(listOpen()).toBe(false);
  expect(isOpen(spawn)).toBe(true);
  expect(history.position()).toBe(1);
  expect(document.activeElement).toBe(trigger);

  // Escape aimed at New session itself still closes only the list on top.
  await projectList(spawn);
  const aimed = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  spawn.dispatchEvent(aimed);
  history.flush();
  expect(aimed.defaultPrevented).toBe(true);
  expect(listOpen()).toBe(false);
  expect(isOpen(spawn)).toBe(true);
  expect(history.position()).toBe(1);

  // New session closing takes the list and its entry with it: the list goes
  // as New session's body unmounts.
  await projectList(spawn);
  buttonNamed(spawn, "Close new session").click();
  flushSync();
  history.flush();
  expect(listOpen()).toBe(false);
  expect(history.position()).toBe(0);
});

const BOTH: SpawnTarget[] = ["terminal", "vscode"];

/** Whether New session draws an Open in dropdown. */
function hasOpenIn(scope: ParentNode): boolean {
  flushSync();
  return [...scope.querySelectorAll("select")].some(
    (node) => node.labels?.[0]?.textContent === "Open in",
  );
}

test("a machine whose agent says nothing about where it opens sessions gets no Open in and no openIn", async () => {
  const { root, spawned } = workspace();
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  expect(hasOpenIn(spawn)).toBe(false);
  buttonNamed(spawn, "Start session").click();
  expect(spawned).toHaveLength(1);
  expect("openIn" in (spawned[0] ?? {})).toBe(false);
});

test("Open in starts at the chosen machine's default, and is what Start sends", async () => {
  const { root, history, spawned } = workspace(
    {},
    {
      desk: { default: "vscode", available: BOTH },
      laptop: { default: "terminal", available: BOTH },
    },
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  expect(await options(spawn, "Open in")).toEqual(["Terminal", "VS Code"]);
  expect(chosen(spawn, "Open in")).toBe("VS Code");

  // Another machine starts at its own default, and coming back reseeds this one.
  await choose(spawn, "Machine", "laptop");
  expect(chosen(spawn, "Open in")).toBe("Terminal");
  await choose(spawn, "Open in", "VS Code");
  await choose(spawn, "Machine", "desk");
  expect(chosen(spawn, "Open in")).toBe("VS Code");
  await choose(spawn, "Open in", "Terminal");

  // The next open starts at the default again, not at what was picked.
  buttonNamed(spawn, "Close new session").click();
  flushSync();
  history.flush();
  const again = await openSpawn(root);
  await choose(again, "Machine", "desk");
  expect(chosen(again, "Open in")).toBe("VS Code");
  buttonNamed(again, "Start session").click();
  expect(spawned.map((item) => item.openIn)).toEqual(["vscode"]);
});

test("VS Code cannot be chosen where the machine cannot open it, and the dialog says what it needs", async () => {
  const { root, spawned } = workspace(
    {},
    { desk: { default: "terminal", available: ["terminal"] } },
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  const open = selectLabelled(spawn, "Open in");
  const vscode = [...open.options].find((item) => item.value === "vscode");
  expect(vscode?.disabled).toBe(true);
  expect(spawn.textContent).toContain("omp-manager extension (0.4.0 or later)");

  // Not even a forced change takes it.
  select(open, "vscode");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.map((item) => item.openIn)).toEqual(["terminal"]);
});

test("a machine that can open VS Code shows no hint about it", async () => {
  const { root } = workspace(
    {},
    { desk: { default: "terminal", available: BOTH } },
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  expect(spawn.textContent).not.toContain("omp-manager");
});

test("a default VS Code that the machine cannot open falls back to Terminal", async () => {
  const { root, spawned } = workspace(
    {},
    { desk: { default: "vscode", available: ["terminal"] } },
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  expect(chosen(spawn, "Open in")).toBe("Terminal");
  buttonNamed(spawn, "Start session").click();
  expect(spawned.map((item) => item.openIn)).toEqual(["terminal"]);
});

test("resuming a past session sends the chosen openIn", async () => {
  const past = pastSessions();
  const { root, draw, spawned } = workspace(
    { history: past.history },
    { desk: { default: "vscode", available: BOTH } },
  );
  const spawn = await openSpawn(root);
  await choose(spawn, "Machine", "desk");
  await choose(spawn, "Project", "/p/beta");
  buttonNamed(spawn, "Past sessions").click();
  past.answer("desk", "/p/beta", [
    {
      sessionId: "0f1e2d3c-4b5a",
      title: "Fix login",
      startedAt: 1,
      lastActiveAt: 2,
    },
  ]);
  draw();
  buttonStarting(spawn, "Fix login").click();
  expect(chosen(spawn, "Open in")).toBe("VS Code");
  await choose(spawn, "Open in", "Terminal");
  buttonNamed(spawn, "Resume session").click();
  expect(spawned).toEqual([
    {
      machineId: "desk",
      cwd: "/p/beta",
      approvalMode: "always-ask",
      resume: "0f1e2d3c-4b5a",
      openIn: "terminal",
    },
  ]);
});

test("Try again keeps the place the failed start opened in", async () => {
  const { root, handlers } = workspace(
    {},
    { desk: { default: "terminal", available: BOTH } },
  );
  renderSpawnPending(
    root,
    {
      machineId: "desk",
      cwd: "/p/beta",
      project: "beta",
      spawnId: "spawn-1",
      options: { cwd: "/p/beta", approvalMode: "write", openIn: "vscode" },
      status: "failed",
      failure: { code: "bad-cwd", detail: "no such folder" },
    },
    handlers,
  );
  buttonNamed(root, "Try again").click();
  flushSync();
  await tick();
  expect(chosen(spawnDialog(), "Open in")).toBe("VS Code");
});
