import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { SessionMeta } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import {
  type MachineSessions,
  type SessionPrefLookup,
  assembleTree,
} from "../src/core/session-tree";
import { AppStore } from "../src/core/store";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);

afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});

function session(id: string, project: string, title = id): SessionMeta {
  return {
    id,
    cwd: `/work/${project}`,
    project,
    model: "host/model",
    title,
    pid: 1,
    startedAt: 1,
  };
}

interface Calls {
  selected: string[];
  pinned: [string, boolean][];
  renamed: [string, string][];
}

function recordingHandlers(): { handlers: ControlHandlers; calls: Calls } {
  const calls: Calls = { selected: [], pinned: [], renamed: [] };
  const handlers: ControlHandlers = {
    onSelect: (id) => calls.selected.push(id),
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
    onPinSession: (id, pinned) => calls.pinned.push([id, pinned]),
    onRenameSession: (id, name) => calls.renamed.push([id, name]),
  };
  return { handlers, calls };
}

// --- The rail -------------------------------------------------------------

const TOWER: MachineSessions = {
  machineId: "tower",
  label: "tower",
  sessions: [
    session("a1", "alpha"),
    session("b1", "beta", "Ship it"),
    session("p1", "Pinned"),
  ],
};

function mountRail(machine: MachineSessions = TOWER) {
  const { handlers, calls } = recordingHandlers();
  const root = document.createElement("div");
  document.body.append(root);
  const draw = (prefs: SessionPrefLookup) => {
    renderTree(
      root,
      assembleTree([machine], prefs),
      handlers,
      () => null,
      () => null,
      false,
    );
    flushSync();
  };
  return { root, draw, calls };
}

/** Each project group in the rail, in order, with its accessible name and rows' ids. */
function groups(root: HTMLElement): { heading: string; rows: string[] }[] {
  return [...root.querySelectorAll("section[aria-labelledby]")]
    .filter(
      (group) =>
        group.querySelector("section[aria-labelledby]") === null &&
        group.querySelector("[data-session-id]") !== null,
    )
    .map((group) => ({
      heading:
        root
          .querySelector(`[id="${group.getAttribute("aria-labelledby")}"]`)
          ?.textContent?.trim() ?? "",
      rows: [...group.querySelectorAll<HTMLElement>("[data-session-id]")].map(
        (row) => row.dataset.sessionId ?? "",
      ),
    }));
}

function row(root: HTMLElement, id: string): HTMLButtonElement {
  const node = root.querySelector<HTMLButtonElement>(
    `.session[data-session-id="${id}"]`,
  );
  if (!node) throw new Error(`row ${id} not rendered`);
  return node;
}

function secondLine(root: HTMLElement, id: string): string {
  return row(root, id).querySelector(".session-row-model")?.textContent ?? "";
}

const PIN_B1: SessionPrefLookup = (_machine, id) =>
  id === "b1" ? { pinned: true, name: "Release work" } : undefined;

test("the rail lists pinned sessions first in their machine, each naming its project", () => {
  const { root, draw } = mountRail();
  draw(PIN_B1);
  const drawn = groups(root);
  expect(drawn[0]).toEqual({ heading: "Pinned", rows: ["b1"] });
  // A project named "Pinned" is its own group, not merged into the pins.
  expect(drawn.slice(1)).toHaveLength(2);
  expect(drawn.slice(1)).toEqual(
    expect.arrayContaining([
      { heading: "alpha", rows: ["a1"] },
      { heading: "Pinned", rows: ["p1"] },
    ]),
  );
  expect(row(root, "b1").textContent).toContain("Release work");
  expect(secondLine(root, "b1")).toContain("beta");
  expect(secondLine(root, "b1")).toContain("host/model");
  // Rows under a project heading keep the model alone.
  expect(secondLine(root, "a1")).toBe("host/model");
  expect(secondLine(root, "p1")).toBe("host/model");
});

test("a row moves between the pinned block and its project and keeps working", () => {
  const { root, draw, calls } = mountRail();
  draw(PIN_B1);
  draw(() => undefined);
  const unpinned = groups(root);
  expect(unpinned).toHaveLength(3);
  expect(unpinned).toEqual(
    expect.arrayContaining([
      { heading: "alpha", rows: ["a1"] },
      { heading: "beta", rows: ["b1"] },
      { heading: "Pinned", rows: ["p1"] },
    ]),
  );
  expect(row(root, "b1").textContent).toContain("Ship it");
  expect(secondLine(root, "b1")).toBe("host/model");
  row(root, "b1").click();
  draw(PIN_B1);
  expect(groups(root)[0]).toEqual({ heading: "Pinned", rows: ["b1"] });
  row(root, "b1").click();
  expect(calls.selected).toEqual(["b1", "b1"]);
});

// --- Worktrees and icon glyphs in the rail ------------------------------------

test("the rail lists every worktree of a repo under one header, each row naming its worktree", () => {
  const youtube = (id: string, over: Partial<SessionMeta>): SessionMeta => ({
    ...session(id, "YouTube", `Title ${id}`),
    ...over,
  });
  const { root, draw } = mountRail({
    machineId: "tower",
    label: "tower",
    sessions: [
      youtube("y1", { startedAt: 1 }),
      youtube("w1", {
        project: "hm-all-day",
        cwd: "D:\\YouTube\\.worktrees\\hm-all-day",
        repo: "YouTube",
        worktree: "hm-all-day",
        startedAt: 2,
      }),
      // an older host: only the path says it is a worktree
      youtube("w2", {
        project: "am-orcas-humpbacks",
        cwd: "D:\\YouTube\\.worktrees\\am-orcas-humpbacks",
        startedAt: 3,
      }),
    ],
  });
  draw(() => undefined);
  expect(groups(root)).toEqual([
    { heading: "YouTube", rows: ["y1", "w1", "w2"] },
  ]);
  const chip = (id: string) =>
    row(root, id).querySelector<HTMLElement>(".session-row-tree");
  expect(chip("y1")?.hidden).toBe(true);
  expect(chip("w1")?.hidden).toBe(false);
  expect(chip("w1")?.textContent).toBe("hm-all-day");
  expect(chip("w2")?.textContent).toBe("am-orcas-humpbacks");
  expect(secondLine(root, "w1")).toBe("host/model");
});

test("a pinned worktree row names its repo and worktree on the meta line", () => {
  const { root, draw } = mountRail({
    machineId: "tower",
    label: "tower",
    sessions: [
      {
        ...session("w1", "hm-all-day"),
        repo: "YouTube",
        worktree: "hm-all-day",
      },
    ],
  });
  draw(() => ({ pinned: true }));
  expect(secondLine(root, "w1")).toBe("YouTube · host/model");
  expect(row(root, "w1").querySelector(".session-row-tree")?.textContent).toBe(
    "hm-all-day",
  );
});

test("a title a host sent with an icon glyph reaches the rail without it", () => {
  const store = new AppStore();
  store.setMachineList(["tower"]);
  store.applyFrame("tower", {
    t: "sessions",
    sessions: [
      session(
        "g1",
        "YouTube",
        "\u{F05D1} ALGROW: Assess Algrow MCP limits change",
      ),
    ],
  });
  const { handlers } = recordingHandlers();
  const root = document.createElement("div");
  document.body.append(root);
  renderTree(
    root,
    store.tree(),
    handlers,
    () => null,
    () => null,
    false,
  );
  flushSync();
  const title = row(root, "g1").querySelector(".session-row-title");
  expect(title?.textContent).toBe("ALGROW: Assess Algrow MCP limits change");
});
