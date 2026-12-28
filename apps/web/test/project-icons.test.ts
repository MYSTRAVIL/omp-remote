import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  ProjectIcon,
  ProjectIconEntry,
  ProjectIconsFrame,
  SessionMeta,
} from "@omp-remote/protocol";
import { flushSync, mount, tick, unmount } from "svelte";
import type { KnownProject } from "../src/core/launch-preferences";
import {
  PROJECT_ICONS_KEY,
  PROJECT_ICONS_STORED_MAX,
  ProjectIcons,
} from "../src/core/project-icons";
import { filterTree } from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ProjectPickerProps } from "../src/ui/dialogs/project-pick";
import { mountProjectPicker } from "../src/ui/dialogs/project-picker-island";
import type { ControlHandlers } from "../src/ui/handlers";
import { islandProps } from "../src/ui/island-props.svelte";
import ProjectIconView from "../src/ui/shell/ProjectIcon.svelte";
import SessionHeader from "../src/ui/shell/SessionHeader.svelte";
import type { SessionHeaderProps } from "../src/ui/shell/session-header";
import { unregisterDom } from "./fixtures/dom";
import { mountWorkspace, unmountApps } from "./fixtures/workspace";

beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
const mounted: Record<string, unknown>[] = [];
afterEach(() => {
  unmountApps();
  for (const component of mounted.splice(0)) void unmount(component);
  flushSync();
  document.body.replaceChildren();
});

const SVG: ProjectIcon = {
  type: "image/svg+xml",
  data: btoa(
    '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>',
  ),
};
const PNG: ProjectIcon = { type: "image/png", data: "iVBORw0KGgo=" };
const SRC = `data:image/svg+xml;base64,${SVG.data}`;

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

function iconsFrame(...projects: ProjectIconEntry[]): ProjectIconsFrame {
  return { t: "projectIcons", projects };
}

function session(id: string, cwd: string): SessionMeta {
  return {
    id,
    cwd,
    project: cwd.split("/").pop() ?? cwd,
    model: "m",
    title: `Session ${id}`,
    pid: 1,
    startedAt: 1,
  };
}

/** The image a drawn icon shows; undefined when `scope` draws none. */
function srcIn(scope: Element | null): string | undefined {
  const icon = scope?.querySelector<HTMLImageElement>("img.project-icon");
  if (!icon) return undefined;
  expect(icon.getAttribute("aria-hidden")).toBe("true");
  expect(icon.getAttribute("alt")).toBe("");
  return icon.getAttribute("src") ?? undefined;
}

test("a machine's projectIcons lands in this device's icons through the store and outlasts a reload", () => {
  const storage = memoryStorage();
  const icons = new ProjectIcons(storage);
  const store = new AppStore();
  store.setProjectIcons(icons);
  let changes = 0;
  store.subscribe(() => changes++);

  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "C:\\code\\omp-remote", name: "omp-remote", icon: SVG },
      { root: "C:\\code\\plain", name: "plain" },
    ),
  );
  expect(icons.icon("desk", "omp-remote")).toEqual(SVG);
  expect(icons.icon("desk", "plain")).toBeUndefined();
  expect(icons.icon("laptop", "omp-remote")).toBeUndefined();
  expect(changes).toBe(1);
  // The same frame again (a replay) changes nothing.
  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "C:\\code\\omp-remote", name: "omp-remote", icon: SVG },
      { root: "C:\\code\\plain", name: "plain" },
    ),
  );
  expect(changes).toBe(1);
  expect(new ProjectIcons(storage).icon("desk", "omp-remote")).toEqual(SVG);

  // A project no longer listed keeps its icon; one listed without loses it.
  store.applyFrame(
    "desk",
    iconsFrame({ root: "/srv/api", name: "api", icon: PNG }),
  );
  expect(icons.icon("desk", "omp-remote")).toEqual(SVG);
  expect(icons.icon("desk", "api")).toEqual(PNG);
  store.applyFrame(
    "desk",
    iconsFrame({ root: "C:\\code\\omp-remote", name: "omp-remote" }),
  );
  expect(icons.icon("desk", "omp-remote")).toBeUndefined();
  expect(new ProjectIcons(storage).icon("desk", "omp-remote")).toBeUndefined();

  // Two roots under one heading share the first icon either holds.
  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "/a/web", name: "web" },
      { root: "/b/web", name: "web", icon: PNG },
    ),
  );
  expect(icons.icon("desk", "web")).toEqual(PNG);

  store.forgetMachine("desk");
  expect(icons.icon("desk", "api")).toBeUndefined();
  store.applyFrame(
    "desk",
    iconsFrame({ root: "/srv/api", name: "api", icon: PNG }),
  );
  icons.clear();
  expect(icons.icon("desk", "api")).toBeUndefined();
  expect(storage.items.has(PROJECT_ICONS_KEY)).toBe(false);
});

test("a machine's projectIcons gives each project heading its own directory, never the pinned block's or one a name two directories share", () => {
  const store = new AppStore();
  store.setMachineList(["desk"]);
  let changes = 0;
  store.subscribe(() => changes++);
  store.applyFrame("desk", {
    t: "sessions",
    sessions: [
      { ...session("s1", "/code/app-feat"), repo: "app", worktree: "app-feat" },
      session("s2", "/a/web"),
      session("s3", "/b/web"),
      session("s4", "/code/lib"),
    ],
  });
  store.setSessionPrefs(
    new Map([["desk", new Map([["s4", { pinned: true }]])]]),
  );
  const roots = () =>
    store
      .tree()[0]
      ?.projects.map(({ project, pinned, root }) => [
        pinned ? "(pinned)" : project,
        root,
      ]);
  // An agent that sends no projectIcons names none.
  expect(roots()).toEqual([
    ["(pinned)", undefined],
    ["app", undefined],
    ["web", undefined],
  ]);

  const before = changes;
  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "/code/app", name: "app" },
      { root: "/a/web", name: "web" },
      { root: "/b/web", name: "web" },
      { root: "/code/lib", name: "lib" },
    ),
  );
  expect(changes).toBe(before + 1);
  expect(roots()).toEqual([
    ["(pinned)", undefined],
    ["app", "/code/app"],
    ["web", undefined],
  ]);

  // The next frame replaces the set, and a filter keeps it.
  store.applyFrame("desk", iconsFrame({ root: "/a/web", name: "web" }));
  expect(roots()).toEqual([
    ["(pinned)", undefined],
    ["app", undefined],
    ["web", "/a/web"],
  ]);
  const filtered = filterTree(store.tree(), "web")[0]?.projects;
  expect(filtered?.map(({ root }) => root)).toEqual(["/a/web"]);

  // One folder under both cases of its drive letter is still one directory.
  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "d:\\code\\web", name: "web" },
      { root: "D:\\code\\web", name: "web" },
    ),
  );
  expect(roots()?.at(-1)).toEqual(["web", "D:\\code\\web"]);

  // Forget on this device drops it with the machine's other data.
  store.forgetMachine("desk");
  store.applyFrame("desk", {
    t: "sessions",
    sessions: [session("s2", "/a/web")],
  });
  expect(roots()).toEqual([["web", undefined]]);
});

test("storage keeps the most recently named icons that fit its budget, across machines, while this load keeps them all", () => {
  const storage = memoryStorage();
  const icons = new ProjectIcons(storage);
  // About 40 KB each: six fit the budget, seven do not.
  const big = (n: number): ProjectIcon => ({
    type: "image/png",
    data: `${"A".repeat(39_996)}${btoa(String(n).padStart(3, "0"))}`,
  });
  const machine = (n: number) => (n % 2 === 0 ? "desk" : "laptop");
  for (let n = 0; n < 7; n++)
    icons.observe(
      machine(n),
      iconsFrame({ root: `/p${n}`, name: `p${n}`, icon: big(n) }),
    );
  expect(
    storage.items.get(PROJECT_ICONS_KEY)?.length ?? Number.POSITIVE_INFINITY,
  ).toBeLessThanOrEqual(PROJECT_ICONS_STORED_MAX);
  const reloaded = new ProjectIcons(storage);
  // The one named longest ago, on either machine, is the one left out.
  expect(reloaded.icon("desk", "p0")).toBeUndefined();
  for (let n = 1; n < 7; n++)
    expect(reloaded.icon(machine(n), `p${n}`)).toEqual(big(n));
  // This page load still has it.
  expect(icons.icon("desk", "p0")).toEqual(big(0));

  // Named again, unchanged, it is the newest: storage takes it back and lets
  // the next oldest go, though nothing the app shows changed.
  expect(
    icons.observe(
      "desk",
      iconsFrame({ root: "/p0", name: "p0", icon: big(0) }),
    ),
  ).toBe(false);
  const again = new ProjectIcons(storage);
  expect(again.icon("desk", "p0")).toEqual(big(0));
  expect(again.icon("laptop", "p1")).toBeUndefined();
  expect(again.icon("desk", "p2")).toEqual(big(2));
});

test("the icon draws as a decorative image in its own colours, and a project without one draws nothing", () => {
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps<{ icon: ProjectIcon | undefined }>({ icon: SVG });
  mounted.push(mount(ProjectIconView, { target, props }));
  flushSync();
  expect(srcIn(target)).toBe(SRC);
  expect(target.textContent).toBe("");

  props.icon = PNG;
  flushSync();
  expect(srcIn(target)).toBe(`data:image/png;base64,${PNG.data}`);

  props.icon = undefined;
  flushSync();
  expect(target.querySelector(".project-icon")).toBeNull();
  expect(target.innerHTML.replace(/<!--.*?-->/g, "")).toBe("");
});

test("the session list draws a project's icon beside its heading once its machine says it", () => {
  const icons = new ProjectIcons(memoryStorage());
  const store = new AppStore();
  store.setProjectIcons(icons);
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
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    projectIcon: (machineId, name) => icons.icon(machineId, name),
  };
  const { root } = mountWorkspace(store, handlers);
  store.applyFrame("desk", {
    t: "sessions",
    sessions: [session("s1", "/code/omp-remote"), session("s2", "/code/plain")],
  });
  flushSync();
  const heading = (name: string) =>
    [...root.querySelectorAll("h3.project")].find(
      (node) => node.textContent?.trim() === name,
    ) ?? null;
  expect(heading("omp-remote")).not.toBeNull();
  expect(srcIn(heading("omp-remote"))).toBeUndefined();

  store.applyFrame(
    "desk",
    iconsFrame(
      { root: "/code/omp-remote", name: "omp-remote", icon: SVG },
      { root: "/code/plain", name: "plain" },
    ),
  );
  flushSync();
  expect(srcIn(heading("omp-remote"))).toBe(SRC);
  expect(srcIn(heading("plain"))).toBeUndefined();
});

test("the session header leads its location with the project's icon, and draws none without one", () => {
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps<SessionHeaderProps>({
    titleId: "t",
    ownTitle: "Fix the login",
    location: "desk / omp-remote",
    projectIcon: SVG,
    pref: undefined,
    pending: 0,
    connection: undefined,
    searchId: "s",
    searchOpen: false,
    onBack: () => {},
    onSearch: () => {},
    onAttention: () => {},
    onRetryConnection: () => {},
    onOverlay: () => ({ dismiss() {} }),
  });
  mounted.push(mount(SessionHeader, { target, props }));
  flushSync();
  const meta = target.querySelector(".meta");
  expect(srcIn(meta)).toBe(SRC);
  // Decorative: the line still reads as the location alone.
  expect(meta?.textContent?.trim()).toBe("desk / omp-remote");

  props.projectIcon = undefined;
  flushSync();
  expect(target.querySelector(".project-icon")).toBeNull();
});

test("New session's project list draws a checkout's icon, and none for a project without one or a worktree", async () => {
  const projects: KnownProject[] = [
    { cwd: "/code/omp-remote", project: "omp-remote" },
    {
      cwd: "/code/omp-remote/.worktrees/feat",
      project: "feat",
      repo: "omp-remote",
      worktree: "feat",
    },
    { cwd: "/code/plain", project: "plain" },
  ];
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps<ProjectPickerProps>({
    projects,
    chosen: "/code/omp-remote/.worktrees/feat",
    typed: "",
    onPick: () => {},
    onHide: () => {},
    onRemove: () => {},
    onOverlay: () => ({ dismiss: () => {} }),
    projectIcon: (name) => (name === "omp-remote" ? SVG : undefined),
  });
  const picker = mountProjectPicker(target, props);
  flushSync();
  picker.setOpen(true);
  await tick();
  await tick();
  flushSync();
  const row = (cwd: string) =>
    document.querySelector(`[data-picker-key="pick:${cwd}"]`);
  expect(srcIn(row("/code/omp-remote"))).toBe(SRC);
  expect(srcIn(row("/code/plain"))).toBeUndefined();
  expect(srcIn(row("/code/omp-remote/.worktrees/feat"))).toBeUndefined();
  picker.setOpen(false);
  void unmount(picker);
});
