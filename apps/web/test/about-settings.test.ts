import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick } from "svelte";
import type { RelayState } from "../src/core/client";
import { installSessionHistory } from "../src/core/history-nav";
import type { MachineNode } from "../src/core/session-tree";
import {
  type UpdateRecord,
  readUpdateHistory,
  recordUpdate,
} from "../src/core/update-policy";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory } from "./fixtures/fake-history";
import { openSettingsPage } from "./fixtures/settings";
import { renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
beforeEach(() => localStorage.clear());
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});

function machine(machineId: string, stale = false): MachineNode {
  return stale
    ? { machineId, label: machineId, projects: [], stale: true }
    : { machineId, label: machineId, projects: [] };
}

/**
 * The workspace as main.ts mounts it, with Settings open at its About page.
 * `draw` redraws from the current `tree()` and handlers, as a store change or
 * a relay change does.
 */
async function openSettings(
  tree: () => MachineNode[],
  overrides: Partial<ControlHandlers>,
) {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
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
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...overrides,
  };
  const root = document.createElement("div");
  document.body.append(root);
  const draw = (): void => {
    renderTree(root, tree(), handlers);
    flushSync();
  };
  draw();
  [...root.querySelectorAll("button")]
    .find((node) => node.textContent === "Settings")
    ?.click();
  // Settings is a Hardpoint dialog, portalled to the body, and it mounts its
  // layers one tick after its first open.
  flushSync();
  await tick();
  flushSync();
  const settings = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!settings) throw new Error("Settings did not open");
  const about = openSettingsPage(settings, "About");
  return { about, draw };
}

/** Each line under Connection: its name and what it says. */
function connection(about: HTMLElement): [string, string][] {
  const names = [...about.querySelectorAll("dl dt")];
  return names.map((name) => [
    name.textContent ?? "",
    name.nextElementSibling?.textContent ?? "",
  ]);
}

/** Whether a paragraph reading exactly `text` shows in `scope`. */
function shows(scope: HTMLElement, text: string): boolean {
  return [...scope.querySelectorAll("p")].some(
    (node) => node.textContent === text && node.closest("[hidden]") === null,
  );
}

test("About names this build and lists the updates this browser took, newest first, at their local time", async () => {
  const first = Date.UTC(2026, 8, 20, 8, 15);
  const second = Date.UTC(2026, 8, 22, 17, 40);
  recordUpdate(localStorage, "1a2b3c4", first);
  recordUpdate(localStorage, "5d6e7f8", second);
  const { about } = await openSettings(() => [machine("m1")], {
    build: {
      id: "5d6e7f8",
      updates: () => readUpdateHistory(localStorage),
    },
  });

  expect(shows(about, "Build 5d6e7f8")).toBe(true);
  const updates = [...about.querySelectorAll("ol li")].map((item) => ({
    sha: item.querySelector("span")?.textContent,
    at: item.querySelector("time")?.dateTime,
  }));
  expect(updates).toEqual([
    { sha: "5d6e7f8", at: new Date(second).toISOString() },
    { sha: "1a2b3c4", at: new Date(first).toISOString() },
  ]);
  expect(shows(about, "No updates recorded in this browser yet.")).toBe(false);
});

test("with no update recorded, About says so", async () => {
  const history: readonly UpdateRecord[] = [];
  const { about } = await openSettings(() => [machine("m1")], {
    build: { id: "abc1234", updates: () => history },
  });
  expect(about.querySelectorAll("ol li").length).toBe(0);
  expect(shows(about, "No updates recorded in this browser yet.")).toBe(true);
});

test("Connection follows the relay link and each paired machine live while Settings is open", async () => {
  let relay: RelayState = "connected";
  let tree = [machine("m1")];
  const seenAt = Date.now() - 5 * 60_000;
  const lastSeen = new Map([
    ["m1", seenAt],
    ["m2", seenAt],
  ]);
  const { about, draw } = await openSettings(() => tree, {
    relayState: () => relay,
    pairedMachines: () =>
      new Map([
        ["m1", "m1"],
        ["m2", "m2"],
        ["m3", "m3"],
      ]),
    machineLastSeen: (machineId) => lastSeen.get(machineId),
  });
  expect(connection(about)).toEqual([
    ["Relay", "Connected"],
    ["m1", "Online"],
    ["m2", "Last seen 5 minutes ago"],
    ["m3", "Not seen online on this device yet"],
  ]);

  // The relay drops: the tree still lists m1, but nothing is known online.
  relay = "offline";
  draw();
  expect(connection(about).slice(0, 2)).toEqual([
    ["Relay", "Offline"],
    ["m1", "Last seen 5 minutes ago"],
  ]);

  relay = "connecting";
  draw();
  expect(connection(about)[0]).toEqual(["Relay", "Connecting…"]);

  // Back, with m2 listed live and m1 only a cached row awaiting its snapshot.
  relay = "connected";
  tree = [machine("m1", true), machine("m2")];
  draw();
  expect(connection(about)).toEqual([
    ["Relay", "Connected"],
    ["m1", "Last seen 5 minutes ago"],
    ["m2", "Online"],
    ["m3", "Not seen online on this device yet"],
  ]);
});

test("without a relay (local dev) Connection lists only the machines", async () => {
  const { about } = await openSettings(() => [machine("local")], {});
  expect(connection(about)).toEqual([["local", "Online"]]);
});

/** The visible spans under each machine in Connection: build line and note. */
function builds(about: HTMLElement): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const name of about.querySelectorAll("dl dt")) {
    out[name.textContent ?? ""] = [
      ...(name.nextElementSibling?.querySelectorAll("span") ?? []),
    ]
      .filter((span) => !span.hidden && span.textContent)
      .map((span) => span.textContent ?? "")
      .filter((text) => text.startsWith("Build") || text.includes("install"));
  }
  return out;
}

test("About lists each machine's host-agent build and flags one that is not the agent build this app goes with", async () => {
  const reported = new Map([
    ["m1", { build: "1a2b3c4", version: "0.4.0" }],
    ["m2", { build: "9f8e7d6", version: "0.4.0" }],
    ["m3", { version: "0.3.0" }],
  ]);
  const { about } = await openSettings(
    () => [machine("m1"), machine("m2"), machine("m3")],
    {
      build: { id: "1a2b3c4", agent: "1a2b3c4", updates: () => [] },
      machineBuild: (machineId) => reported.get(machineId),
    },
  );
  expect(builds(about)).toEqual({
    m1: ["Build 1a2b3c4 · v0.4.0"],
    m2: [
      "Build 9f8e7d6 · v0.4.0",
      "Build differs from this app. Run omp-remote install on m2, or reopen the app.",
    ],
    // No commit is known: the version shows and nothing is claimed.
    m3: [],
  });
  expect(
    [...about.querySelectorAll<HTMLElement>("dl dd span")].some(
      (span) => !span.hidden && span.textContent === "v0.3.0",
    ),
  ).toBe(true);
});

// Audit 2026-11-13 #17: the app was built at a docs commit after the agent's.
test("an app built after commits that left the agent's code alone flags nothing", async () => {
  const reported = new Map([["m1", { build: "47fea73" }]]);
  const { about } = await openSettings(() => [machine("m1")], {
    build: { id: "0f4c020", agent: "47fea73", updates: () => [] },
    machineBuild: (machineId) => reported.get(machineId),
  });
  expect(builds(about)).toEqual({ m1: ["Build 47fea73"] });
});

test("an abbreviation of the agent build is the same build, and an app with no agent build flags nothing", async () => {
  const reported = new Map([["m1", { build: "1a2b3c4d" }]]);
  const prefix = await openSettings(() => [machine("m1")], {
    build: { id: "9f8e7d6", agent: "1a2b3c4", updates: () => [] },
    machineBuild: (machineId) => reported.get(machineId),
  });
  expect(builds(prefix.about)).toEqual({ m1: ["Build 1a2b3c4d"] });
  document.body.replaceChildren();
  // A build made outside git knows no agent build.
  for (const agent of ["", undefined]) {
    const unknown = await openSettings(() => [machine("m1")], {
      build: {
        id: "1762171234567",
        ...(agent === undefined ? {} : { agent }),
        updates: () => [],
      },
      machineBuild: (machineId) => reported.get(machineId),
    });
    expect(builds(unknown.about)).toEqual({ m1: ["Build 1a2b3c4d"] });
    document.body.replaceChildren();
  }
});

test("a machine that reports no build shows nothing about one", async () => {
  const { about } = await openSettings(() => [machine("m1")], {
    build: { id: "1a2b3c4", updates: () => [] },
    machineBuild: () => undefined,
  });
  expect(builds(about)).toEqual({ m1: [] });
  expect(connection(about)).toEqual([["m1", "Online"]]);
});
