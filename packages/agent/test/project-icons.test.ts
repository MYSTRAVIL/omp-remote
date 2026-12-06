import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientMessage,
  PROJECT_ICON_MAX_BYTES,
  type ProjectIcon,
  type ProjectIconsFrame,
  type SessionMeta,
} from "@omp-remote/protocol";
import {
  ProjectIcons,
  projectRoot,
  readProjectIcon,
} from "../src/project-icons";
import { AgentService } from "../src/service";

const root = mkdtempSync(join(tmpdir(), "omp-project-icons-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let svc: AgentService | undefined;
afterEach(async () => {
  await svc?.stop();
  svc = undefined;
});

/** A started service: the session list goes out as its registry changes. */
async function started(projectIcons?: ProjectIcons): Promise<AgentService> {
  const ipcPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-icons-${Math.random().toString(36).slice(2)}`
      : join(root, `ipc-${Math.random().toString(36).slice(2)}.sock`);
  svc = new AgentService({ token: "tok", ipcPath, projectIcons });
  await svc.start();
  return svc;
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A fresh project folder under the test root holding `files`. */
function project(name: string, files: Record<string, string | Buffer>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files))
    writeFileSync(join(dir, file), body);
  return dir;
}

function meta(
  id: string,
  cwd: string,
  extra: Partial<SessionMeta> = {},
): SessionMeta {
  return {
    id,
    cwd,
    project: cwd.split(/[\\/]/).pop() ?? cwd,
    model: "m",
    title: "",
    pid: 1,
    startedAt: 0,
    ...extra,
  };
}

test("a project's icon is its icon.svg, else its icon.png", () => {
  const svg: ProjectIcon = {
    type: "image/svg+xml",
    data: Buffer.from(SVG).toString("base64"),
  };
  const png: ProjectIcon = { type: "image/png", data: PNG.toString("base64") };
  expect(
    readProjectIcon(project("both", { "icon.svg": SVG, "icon.png": PNG })),
  ).toEqual(svg);
  expect(readProjectIcon(project("png-only", { "icon.png": PNG }))).toEqual(
    png,
  );
  expect(
    readProjectIcon(project("none", { "README.md": "hi" })),
  ).toBeUndefined();
  expect(readProjectIcon(join(root, "missing"))).toBeUndefined();
});

test("an icon over 32 KB, or empty, is refused; the next candidate may still serve", () => {
  const big = "x".repeat(PROJECT_ICON_MAX_BYTES + 1);
  expect(
    readProjectIcon(project("big-svg", { "icon.svg": big })),
  ).toBeUndefined();
  expect(
    readProjectIcon(project("empty-svg", { "icon.svg": "" })),
  ).toBeUndefined();
  expect(
    readProjectIcon(
      project("big-svg-png", { "icon.svg": big, "icon.png": PNG }),
    ),
  ).toEqual({ type: "image/png", data: PNG.toString("base64") });
  // Exactly at the cap is fine.
  const atCap = readProjectIcon(
    project("at-cap", { "icon.svg": "y".repeat(PROJECT_ICON_MAX_BYTES) }),
  );
  expect(atCap?.type).toBe("image/svg+xml");
  // A directory named like the icon is not one.
  const dirIcon = project("dir-icon", {});
  mkdirSync(join(dirIcon, "icon.svg"));
  expect(readProjectIcon(dirIcon)).toBeUndefined();
});

test("a session's root is its cwd, or a linked worktree's main checkout, under the heading the list shows", () => {
  const repo = join(root, "app");
  const worktree = join(repo, ".worktrees", "feat");
  mkdirSync(join(repo, ".git", "worktrees", "feat"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(
    join(worktree, ".git"),
    `gitdir: ${join(repo, ".git", "worktrees", "feat").replace(/\\/g, "/")}\n`,
  );
  expect(
    projectRoot(meta("w", worktree, { repo: "app", worktree: "feat" })),
  ).toEqual({ root: repo, name: "app" });
  const plain = join(root, "plain");
  expect(projectRoot(meta("p", plain))).toEqual({ root: plain, name: "plain" });
  // An old bridge sends no repo: the list reads it from the path, and so does the root.
  expect(projectRoot(meta("o", worktree))).toEqual({ root: repo, name: "app" });
});

test("the frame goes out when a device connects and when the project roots change, not with every list", async () => {
  const withIcon = project("with-icon", { "icon.svg": SVG });
  const without = project("without", {});
  const reads: string[] = [];
  const svc = await started(
    new ProjectIcons((dir) => {
      reads.push(dir);
      return readProjectIcon(dir);
    }),
  );
  const live: ClientMessage[] = [];
  svc.subscribe((frame) => live.push(frame));
  const icons = (frames: ClientMessage[]) =>
    frames.filter((frame) => frame.t === "projectIcons");
  // Nothing is listed yet: nothing to send, now or in a replay.
  expect(icons(svc.replay())).toEqual([]);

  const icon: ProjectIcon = {
    type: "image/svg+xml",
    data: Buffer.from(SVG).toString("base64"),
  };
  svc.registerCollabSession(meta("a", withIcon), () => {});
  const expectedOne: ProjectIconsFrame = {
    t: "projectIcons",
    projects: [{ root: withIcon, name: "with-icon", icon }],
  };
  expect(icons(live)).toEqual([expectedOne]);
  // A device that connects now gets it in its replay, after the list.
  const replay = svc.replay();
  expect(icons(replay)).toEqual([expectedOne]);
  expect(replay.findIndex((f) => f.t === "projectIcons")).toBeGreaterThan(
    replay.findIndex((f) => f.t === "sessions"),
  );

  // A second session in the same project lists again but names no new root.
  const second = svc.registerCollabSession(meta("b", withIcon), () => {});
  // A restarted omp re-registers its session, renamed: the list goes again.
  const first = svc.registerCollabSession(
    meta("a", withIcon, { title: "renamed" }),
    () => {},
  );
  expect(live.filter((f) => f.t === "sessions").length).toBeGreaterThan(2);
  expect(icons(live)).toHaveLength(1);
  expect(reads).toEqual([withIcon]);

  // A new root: the whole set again, the root without an icon listed bare.
  const third = svc.registerCollabSession(meta("c", without), () => {});
  const expectedTwo: ProjectIconsFrame = {
    t: "projectIcons",
    projects: [
      { root: withIcon, name: "with-icon", icon },
      { root: without, name: "without" },
    ],
  };
  expect(icons(live)).toEqual([expectedOne, expectedTwo]);
  expect(icons(svc.replay())).toEqual([expectedTwo]);

  // The last session of a project goes: its root leaves the set.
  third.close();
  expect(icons(live)).toEqual([expectedOne, expectedTwo, expectedOne]);
  second.close();
  first.close();
  expect(icons(live)).toHaveLength(4);
  expect(icons(live)[3]).toEqual({ t: "projectIcons", projects: [] });
});

test("an agent without a reader sends no project icons", async () => {
  const svc = await started();
  const live: ClientMessage[] = [];
  svc.subscribe((frame) => live.push(frame));
  svc.registerCollabSession(
    meta("a", project("quiet", { "icon.svg": SVG })),
    () => {},
  );
  expect(live.filter((f) => f.t === "sessions")).toHaveLength(2);
  expect(live.some((f) => f.t === "projectIcons")).toBe(false);
  expect(svc.replay().some((f) => f.t === "projectIcons")).toBe(false);
});
