import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  SpawnFailure,
  type SpawnFallback,
  type SpawnHandle,
  type SpawnOptions,
  type TerminalCommand,
  spawnSession,
} from "../src/spawn";
import {
  EXISTING_WINDOW_MS,
  NEW_WINDOW_MS,
  launchHandlerPath,
  requestVsCodeLaunch,
} from "../src/vscode-launch";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const T0 = 1_794_700_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A request file as the launch request contract defines it, read the way a
 *  VS Code window reads it. */
const Request = z.strictObject({
  v: z.literal(1),
  id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  requester: z.literal("omp-remote"),
  cwd: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  newWindow: z.boolean(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
type Request = z.infer<typeof Request>;

/** omp-manager's launch handler file in `root`, with `fields` over a valid one. */
function writeHandler(root: string, fields: Record<string, unknown> = {}) {
  writeFileSync(
    launchHandlerPath(root),
    JSON.stringify({
      v: 1,
      extension: "mystravil.omp-manager",
      version: "0.4.0",
      launcher: process.execPath,
      updatedAt: T0,
      ...fields,
    }),
  );
}

/** A temp omp agent dir, with a valid launch handler unless told otherwise. */
function agentDir(handler = true): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-vscode-"));
  roots.push(root);
  if (handler) writeHandler(root);
  return root;
}

const requestDir = (root: string) => join(root, "vscode-launch");

/** Every file left in `root`'s request directory. */
function leftovers(root: string): string[] {
  const dir = requestDir(root);
  return existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : [];
}

/**
 * The VS Code side: on every tick of the fake clock it reads the requests in
 * `root` and claims, with an exclusive create, each unclaimed one `claims`
 * picks. `seen` holds every request it read, in the order it first saw them.
 */
function fakeWindows(
  root: string,
  claims: (request: Request, now: number) => boolean,
) {
  const seen: Request[] = [];
  const claimed: string[] = [];
  const tick = (now: number) => {
    if (!existsSync(requestDir(root))) return;
    for (const name of readdirSync(requestDir(root))) {
      if (!name.endsWith(".json")) continue;
      const request = Request.parse(
        JSON.parse(readFileSync(join(requestDir(root), name), "utf8")),
      );
      expect(name).toBe(`${request.id}.json`);
      if (!seen.some((r) => r.id === request.id)) seen.push(request);
      const claim = join(requestDir(root), `${request.id}.claim`);
      if (existsSync(claim) || !claims(request, now)) continue;
      writeFileSync(
        claim,
        JSON.stringify({ by: "omp-manager", pid: 1, at: now }),
        { flag: "wx" },
      );
      claimed.push(request.id);
    }
  };
  return { seen, claimed, tick };
}

/** A clock that moves only while the code under test waits: each `sleep`
 *  advances it, then lets the windows act. */
function fakeClock(onTick: (now: number) => void) {
  let now = T0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      onTick(now);
    },
  };
}

/** A launcher double that records each launch and what the request
 *  directory held at that moment; `fails` picks the launches that reject. */
function recordingLauncher(
  root: string,
  fails: (command: TerminalCommand) => boolean = () => false,
) {
  const launched: {
    command: TerminalCommand;
    cwd: string;
    env: NodeJS.ProcessEnv;
    files: string[];
  }[] = [];
  const launch = async (
    command: TerminalCommand,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): Promise<SpawnHandle> => {
    launched.push({ command, cwd, env, files: leftovers(root) });
    if (fails(command)) throw new Error("ENOENT");
    return { pid: 1, kill: () => {} };
  };
  return { launched, launch };
}

const NEW_WINDOW = { command: process.execPath, args: ["--new-window", "/"] };
const TERMINAL = {
  command: "x-terminal-emulator",
  args: ["-e", "omp", "--approval-mode", "yolo"],
};

/** A phone spawn into VS Code on a Linux host (`/` is a directory on every
 *  host, so this runs on Windows too). */
function vscodeSpawn(
  root: string,
  extra: Partial<SpawnOptions> = {},
): SpawnOptions {
  return {
    cwd: "/",
    approvalMode: "yolo",
    spawnId: "nonce-1",
    env: {},
    platform: "linux",
    posixTerminal: "/usr/bin/x-terminal-emulator",
    openIn: "vscode",
    agentDir: root,
    ...extra,
  };
}

test("an open window that claims within 1.5 s takes the launch: no new window opens and no file is left", async () => {
  const root = agentDir();
  const windows = fakeWindows(
    root,
    (request, now) => !request.newWindow && now >= request.createdAt + 300,
  );
  const clock = fakeClock(windows.tick);
  const { launched, launch } = recordingLauncher(root);
  const outcome = await requestVsCodeLaunch({
    agentDir: root,
    cwd: "/proj",
    args: ["--approval-mode", "yolo"],
    env: {},
    launch,
    ...clock,
  });
  expect(outcome).toBe("existing-window");
  expect(launched).toEqual([]);
  expect(windows.seen).toEqual([
    {
      v: 1,
      id: expect.stringMatching(UUID),
      requester: "omp-remote",
      cwd: "/proj",
      args: ["--approval-mode", "yolo"],
      env: {},
      newWindow: false,
      createdAt: T0,
      expiresAt: T0 + EXISTING_WINDOW_MS,
    },
  ]);
  expect(windows.claimed).toEqual(windows.seen.map((r) => r.id));
  expect(clock.now()).toBeLessThan(T0 + EXISTING_WINDOW_MS);
  expect(leftovers(root)).toEqual([]);
});

test("unclaimed, request A is claimed and deleted, a new window opens once for request B, and B's claim ends it", async () => {
  const root = agentDir();
  const { launched, launch } = recordingLauncher(root);
  // Only the window the launcher opens claims, once it has started.
  const windows = fakeWindows(
    root,
    (request) => request.newWindow && launched.length === 1,
  );
  const clock = fakeClock(windows.tick);
  const outcome = await requestVsCodeLaunch({
    agentDir: root,
    cwd: "/proj",
    args: ["--approval-mode", "yolo"],
    env: {},
    launch,
    ...clock,
  });
  expect(outcome).toBe("new-window");
  const [a, b] = windows.seen;
  expect(a?.newWindow).toBe(false);
  expect(b).toMatchObject({
    newWindow: true,
    cwd: "/proj",
    args: ["--approval-mode", "yolo"],
    createdAt: T0 + EXISTING_WINDOW_MS,
    expiresAt: T0 + EXISTING_WINDOW_MS + NEW_WINDOW_MS,
  });
  expect(b?.id).not.toBe(a?.id);
  // A and its claim were gone before the window was asked for; B waited.
  expect(launched).toEqual([
    {
      command: { command: process.execPath, args: ["--new-window", "/proj"] },
      cwd: "/proj",
      env: {},
      files: [`${b?.id}.json`],
    },
  ]);
  expect(windows.claimed).toEqual(windows.seen.slice(1).map((r) => r.id));
  expect(clock.now()).toBeLessThan(T0 + EXISTING_WINDOW_MS + NEW_WINDOW_MS);
  expect(leftovers(root)).toEqual([]);
});

test("when nobody claims request B the terminal opens omp, and no file is left", async () => {
  const root = agentDir();
  const windows = fakeWindows(root, () => false);
  const clock = fakeClock(windows.tick);
  const { launched, launch } = recordingLauncher(root);
  const result = await spawnSession(vscodeSpawn(root, { launch, ...clock }));
  expect(result).toEqual({ route: "terminal-fallback", fallback: "unclaimed" });
  expect(launched.map((l) => l.command)).toEqual([NEW_WINDOW, TERMINAL]);
  expect(launched[1]?.env.OMP_REMOTE_SPAWN_ID).toBe("nonce-1");
  expect(windows.seen.map((r) => r.newWindow)).toEqual([false, true]);
  expect(clock.now()).toBe(T0 + EXISTING_WINDOW_MS + NEW_WINDOW_MS);
  expect(leftovers(root)).toEqual([]);
});

test("a window that claims request A as it expires wins the race: no new window opens", async () => {
  const root = agentDir();
  const windows = fakeWindows(
    root,
    (request, now) => !request.newWindow && now >= request.expiresAt,
  );
  const clock = fakeClock(windows.tick);
  const { launched, launch } = recordingLauncher(root);
  const result = await spawnSession(vscodeSpawn(root, { launch, ...clock }));
  expect(result).toEqual({ route: "vscode-window" });
  expect(launched).toEqual([]);
  // Only request A was ever written.
  expect(windows.claimed).toEqual(windows.seen.map((r) => r.id));
  expect(windows.seen).toHaveLength(1);
  expect(leftovers(root)).toEqual([]);
});

test("a window that claims request B as it expires wins the race: the terminal stays shut", async () => {
  const root = agentDir();
  const windows = fakeWindows(
    root,
    (request, now) => request.newWindow && now >= request.expiresAt,
  );
  const clock = fakeClock(windows.tick);
  const { launched, launch } = recordingLauncher(root);
  const result = await spawnSession(vscodeSpawn(root, { launch, ...clock }));
  expect(result).toEqual({ route: "vscode-new-window" });
  expect(launched.map((l) => l.command)).toEqual([NEW_WINDOW]);
  expect(windows.seen.map((r) => r.newWindow)).toEqual([false, true]);
  expect(windows.claimed).toEqual(windows.seen.slice(1).map((r) => r.id));
  expect(leftovers(root)).toEqual([]);
});

test("without a valid launch handler the terminal opens omp at once and no request is written", async () => {
  const cases: [string, (root: string) => void, SpawnFallback][] = [
    ["no file", () => {}, "handler-missing"],
    [
      "not JSON",
      (root) => writeFileSync(launchHandlerPath(root), "{"),
      "handler-invalid",
    ],
    [
      "another version",
      (root) => writeHandler(root, { v: 2 }),
      "handler-invalid",
    ],
    [
      "a field missing",
      (root) => writeHandler(root, { extension: undefined }),
      "handler-invalid",
    ],
    [
      "a relative launcher",
      (root) => writeHandler(root, { launcher: "Code.exe" }),
      "handler-invalid",
    ],
    [
      "a launcher that does not exist",
      (root) => writeHandler(root, { launcher: join(root, "Code.exe") }),
      "handler-invalid",
    ],
    [
      "a launcher that is a folder",
      (root) => writeHandler(root, { launcher: root }),
      "handler-invalid",
    ],
  ];
  for (const [label, setUp, fallback] of cases) {
    const root = agentDir(false);
    setUp(root);
    const clock = fakeClock(() => {});
    const { launched, launch } = recordingLauncher(root);
    const result = await spawnSession(vscodeSpawn(root, { launch, ...clock }));
    expect({ label, result }).toEqual({
      label,
      result: { route: "terminal-fallback", fallback },
    });
    expect(launched.map((l) => l.command)).toEqual([TERMINAL]);
    expect(clock.now()).toBe(T0);
    expect(existsSync(requestDir(root))).toBe(false);
  }
});

test("the request carries omp's arguments, the agent's OMP_REMOTE_* variables and the spawn id; the launcher runs without ELECTRON_RUN_AS_NODE or the spawn id", async () => {
  const root = agentDir();
  const { launched, launch } = recordingLauncher(root);
  const windows = fakeWindows(root, (request) => request.newWindow);
  const clock = fakeClock(windows.tick);
  const env = {
    OMP_REMOTE_MODE: "collab",
    OMP_REMOTE_STATE_DIR: "/state",
    PATH: "/bin",
    ELECTRON_RUN_AS_NODE: "1",
  };
  const result = await spawnSession(
    vscodeSpawn(root, {
      model: "anthropic/claude-sonnet-5",
      thinkingLevel: "high",
      approvalMode: "write",
      env,
      launch,
      ...clock,
    }),
  );
  expect(result).toEqual({ route: "vscode-new-window" });
  for (const request of windows.seen) {
    expect(request.env).toEqual({
      OMP_REMOTE_MODE: "collab",
      OMP_REMOTE_STATE_DIR: "/state",
      OMP_REMOTE_SPAWN_ID: "nonce-1",
    });
    // The arguments the terminal would pass omp, its own approval mode included.
    expect(request.args).toEqual([
      "--model",
      "anthropic/claude-sonnet-5",
      "--thinking",
      "high",
      "--approval-mode",
      "write",
    ]);
    // Named by the agent, never by the phone.
    expect(request.id).toMatch(UUID);
  }
  expect(launched.map((l) => l.env)).toEqual([
    { OMP_REMOTE_MODE: "collab", OMP_REMOTE_STATE_DIR: "/state", PATH: "/bin" },
  ]);
});

test("a VS Code launcher that does not start hands the launch to the terminal at once, leaving no file", async () => {
  const root = agentDir();
  const windows = fakeWindows(root, () => false);
  const clock = fakeClock(windows.tick);
  const { launched, launch } = recordingLauncher(
    root,
    (command) => command.command === process.execPath,
  );
  const result = await spawnSession(vscodeSpawn(root, { launch, ...clock }));
  expect(result).toEqual({
    route: "terminal-fallback",
    fallback: "launcher-failed",
  });
  expect(launched.map((l) => l.command)).toEqual([NEW_WINDOW, TERMINAL]);
  // No 40 s wait for a window that is not coming.
  expect(clock.now()).toBe(T0 + EXISTING_WINDOW_MS);
  expect(leftovers(root)).toEqual([]);
});

test("a request that cannot be written hands the launch to the terminal", async () => {
  const root = agentDir();
  // A file where the request directory belongs.
  writeFileSync(requestDir(root), "");
  const { launched, launch } = recordingLauncher(root);
  const result = await spawnSession(
    vscodeSpawn(root, { launch, ...fakeClock(() => {}) }),
  );
  expect(result).toEqual({
    route: "terminal-fallback",
    fallback: "request-failed",
  });
  expect(launched.map((l) => l.command)).toEqual([TERMINAL]);
  expect(readdirSync(root).sort()).toEqual(
    ["vscode-launch", "vscode-launch-handler.json"].sort(),
  );
});

test("a VS Code spawn checks what the phone sent before writing any request", async () => {
  const root = agentDir();
  const { launched, launch } = recordingLauncher(root);
  const clock = fakeClock(() => {});
  await expect(
    spawnSession(vscodeSpawn(root, { model: "x&calc", launch, ...clock })),
  ).rejects.toThrow();
  await expect(
    spawnSession(vscodeSpawn(root, { cwd: "proj", launch, ...clock })),
  ).rejects.toThrow(SpawnFailure);
  expect(launched).toEqual([]);
  expect(existsSync(requestDir(root))).toBe(false);
});

test("a host with no terminal still opens in VS Code, and fails only when it must fall back", async () => {
  const root = agentDir();
  const { launched, launch } = recordingLauncher(root);
  const windows = fakeWindows(root, (request) => !request.newWindow);
  const opened = await spawnSession(
    vscodeSpawn(root, {
      posixTerminal: null,
      launch,
      ...fakeClock(windows.tick),
    }),
  );
  expect(opened).toEqual({ route: "vscode-window" });
  const failure = await spawnSession(
    vscodeSpawn(root, {
      posixTerminal: null,
      launch,
      ...fakeClock(() => {}),
    }),
  ).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(SpawnFailure);
  expect(failure instanceof SpawnFailure ? failure.code : "").toBe(
    "no-terminal",
  );
  expect(launched.map((l) => l.command)).toEqual([NEW_WINDOW]);
  expect(leftovers(root)).toEqual([]);
  // The terminal route refuses at once, as before.
  await expect(
    spawnSession(
      vscodeSpawn(root, { openIn: "terminal", posixTerminal: null, launch }),
    ),
  ).rejects.toThrow(SpawnFailure);
});
