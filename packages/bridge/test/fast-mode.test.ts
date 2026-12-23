import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Frame } from "@omp-remote/protocol";
import {
  type IpcConn,
  IpcServer,
  resolveIpcToken,
} from "@omp-remote/protocol/ipc";
import { FastMode, loadOmpServiceTiers } from "../src/fast-mode";
import ompRemoteBridge from "../src/index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Tiers = Record<string, string>;
/** The fields omp's service-tier rules read of a model. */
interface FakeModel {
  id: string;
  name: string;
  provider: string;
  api: string;
  identity: { class: string };
}

const CLAUDE: FakeModel = {
  id: "claude",
  name: "Claude",
  provider: "anthropic",
  api: "anthropic-messages",
  identity: { class: "anthropic" },
};
/** Its provider is not named like its family, `openai`. */
const CODEX: FakeModel = {
  id: "gpt",
  name: "GPT",
  provider: "openai-codex",
  api: "openai-codex-responses",
  identity: { class: "openai" },
};
/** A Claude model on a host without the fast tier. */
const BEDROCK: FakeModel = { ...CLAUDE, provider: "amazon-bedrock" };
const LOCAL: FakeModel = {
  id: "llama",
  name: "Llama",
  provider: "local",
  api: "openai-completions",
  identity: { class: "unknown" },
};

const ENV_KEYS = [
  "OMP_REMOTE_IPC_PATH",
  "OMP_REMOTE_STATE_DIR",
  "OMP_REMOTE_MODE",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const stateDir = await mkdtemp(join(tmpdir(), "omp-remote-fast-state-"));
const token = await resolveIpcToken({ OMP_REMOTE_STATE_DIR: stateDir });
afterAll(() => rm(stateDir, { recursive: true, force: true }));

let server: IpcServer | undefined;
let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
  await server?.close();
  server = undefined;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** An IPC server standing in for the host-agent. `next` takes the oldest
 *  frame of type `t` not taken yet that matches, or waits for it. */
async function listen() {
  const name = `omp-remote-fast-${Math.random().toString(36).slice(2)}`;
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${name}`
      : join(tmpdir(), `${name}.sock`);
  server = new IpcServer({ token });
  const seen: Frame[] = [];
  const waiters = new Set<() => void>();
  let conn: IpcConn | undefined;
  server.onConnection((c) => {
    conn = c;
    c.onFrame((frame) => {
      seen.push(frame);
      for (const wake of [...waiters]) wake();
    });
  });
  await server.listen(path);
  const next = async <T extends Frame["t"]>(
    t: T,
    match: (f: Extract<Frame, { t: T }>) => boolean,
  ): Promise<Extract<Frame, { t: T }>> => {
    const is = (f: Frame): f is Extract<Frame, { t: T }> => f.t === t;
    for (;;) {
      const at = seen.findIndex((f) => is(f) && match(f));
      const [found] = at < 0 ? [] : seen.splice(0, at + 1).slice(-1);
      if (found && is(found)) return found;
      const woken = Promise.withResolvers<void>();
      waiters.add(woken.resolve);
      await woken.promise;
      waiters.delete(woken.resolve);
    }
  };
  return { path, next, send: (frame: Frame) => conn?.send(frame) };
}

/** The bridge against a fake omp session; `desk` is what the desk switches,
 *  and `tick` lets the bridge's timers run. */
async function loadBridge(mode: "feed" | "collab", path: string) {
  process.env.OMP_REMOTE_IPC_PATH = path;
  process.env.OMP_REMOTE_STATE_DIR = stateDir;
  process.env.OMP_REMOTE_MODE = mode === "collab" ? "collab" : "";
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  const desk: { model: FakeModel; tiers: Tiers } = { model: CLAUDE, tiers: {} };
  const timers = new Map<number, () => void>();
  let handle = 0;
  const pi = {
    setLabel: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool: noop,
    registerFlag: noop,
    getSessionName: () => undefined,
    getThinkingLevel: () => "medium",
    setThinkingLevel: noop,
    // As omp's: only the families that have a tier set are in the map.
    getServiceTiers: () => ({ ...desk.tiers }),
    setServiceTier: (family: string, tier: string | undefined) => {
      const { [family]: _old, ...rest } = desk.tiers;
      desk.tiers = tier === undefined ? rest : { ...rest, [family]: tier };
    },
    getCommands: () => [],
  };
  const ctx = {
    cwd: join(tmpdir(), "project"),
    hasUI: true,
    sessionManager: {
      getSessionId: () => "s1",
      getSessionFile: () => undefined,
      getHeader: () => ({}),
      getBranch: () => [],
    },
    models: {
      current: () => desk.model,
      list: () => [],
      resolve: () => undefined,
    },
    isIdle: () => true,
    getContextUsage: () => undefined,
    getAsyncJobSnapshot: () => undefined,
    setInterval: (run: () => void) => {
      handle += 1;
      timers.set(handle, run);
      return handle;
    },
    clearTimer: (id: number) => timers.delete(id),
  };
  // Test fake: only the slice of omp's extension API the bridge touches.
  ompRemoteBridge(pi as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("no omp in this test")),
  );
  const fire = async (name: string): Promise<void> => {
    // Test fake: the bridge reads only the fields `ctx` defines above.
    const c = ctx as unknown as ExtensionContext;
    await Promise.all((handlers.get(name) ?? []).map((h) => h({}, c)));
  };
  shutdown = () => fire("session_shutdown");
  await fire("session_start");
  const tick = (): void => {
    for (const run of [...timers.values()]) run();
  };
  return { desk, tick, timers };
}

test("a model has fast mode when omp can run it on the priority tier of its family, and off leaves a tier that is not fast", async () => {
  let tiers: Tiers = {};
  const api = {
    getServiceTiers: () => tiers,
    setServiceTier: (family: string, tier: string | undefined) => {
      tiers = tier === undefined ? {} : { [family]: tier };
    },
  };
  // Test fake: the two calls of omp's API that fast mode makes.
  const fast = new FastMode(api as unknown as ExtensionAPI);
  // The slice of omp's `Model` its tier rules read.
  const model = (m: FakeModel) => m as unknown as Parameters<FastMode["on"]>[0];
  expect(fast.on(model(CLAUDE))).toBeUndefined();
  await fast.ready();

  expect(fast.on(undefined)).toBeUndefined();
  expect(fast.on(model(LOCAL))).toBeUndefined();
  expect(fast.set(model(LOCAL), true)).toBe(false);
  tiers = { anthropic: "priority" };
  expect(fast.on(model(BEDROCK))).toBeUndefined();
  expect(fast.on(model(CLAUDE))).toBe(true);
  expect(fast.on(model(CODEX))).toBe(false);
  tiers = { openai: "ultrafast" };
  expect(fast.on(model(CODEX))).toBe(true);
  tiers = { openai: "flex" };
  expect(fast.on(model(CODEX))).toBe(false);
  expect(fast.set(model(CODEX), false)).toBe(true);
  expect(tiers).toEqual({ openai: "flex" });
  expect(fast.set(model(CODEX), true)).toBe(true);
  expect(tiers).toEqual({ openai: "priority" });
});

test("without omp's rules no model has fast mode, and nothing throws", async () => {
  const api = { getServiceTiers: () => ({}), setServiceTier: () => {} };
  // Test fakes, as above.
  const fast = new FastMode(api as unknown as ExtensionAPI, () =>
    Promise.reject(new Error("omp does not serve it")),
  );
  await fast.ready();
  const model = CLAUDE as unknown as Parameters<FastMode["on"]>[0];
  expect(fast.on(model)).toBeUndefined();
  expect(Object.keys(await loadOmpServiceTiers())).toContain(
    "realizesServiceTierSetting",
  );
});

test("in Collab mode the catalog tells the fast mode, follows the desk's switch and a model of another provider, and leaves it out for a model with none", async () => {
  const ipc = await listen();
  const omp = await loadBridge("collab", ipc.path);
  const hello = await ipc.next("hello", () => true);
  expect(hello.capabilities).toContain("serviceTier");
  await ipc.next("modelCatalog", (c) => c.currentFast === false);

  // `/fast` at the desk: omp raises no event for it.
  omp.desk.tiers = { anthropic: "priority" };
  omp.tick();
  await ipc.next("modelCatalog", (c) => c.currentFast === true);

  omp.desk.model = CODEX;
  omp.tick();
  const codex = await ipc.next(
    "modelCatalog",
    (c) => c.currentId === "openai-codex/gpt",
  );
  expect(codex.currentFast).toBe(false);

  omp.desk.model = LOCAL;
  omp.tick();
  const local = await ipc.next(
    "modelCatalog",
    (c) => c.currentId === "local/llama",
  );
  expect(local).not.toHaveProperty("currentFast");
  await shutdown?.();
  expect(omp.timers.size).toBe(0);
});

test.each(["collab", "feed"] as const)(
  "in %s mode the phone's switch sets the tier of the model's family and shows at once; a model without fast mode refuses it",
  async (mode) => {
    const ipc = await listen();
    const omp = await loadBridge(mode, ipc.path);
    omp.desk.model = CODEX;
    omp.tick();
    await ipc.next("modelCatalog", (c) => c.currentId === "openai-codex/gpt");

    ipc.send({ t: "serviceTier", sessionId: "s1", enabled: true });
    if (mode === "feed") await ipc.next("state", (s) => s.fastMode === true);
    await ipc.next("modelCatalog", (c) => c.currentFast === true);
    expect(omp.desk.tiers).toEqual({ openai: "priority" });
    ipc.send({ t: "serviceTier", sessionId: "s1", enabled: false });
    await ipc.next("modelCatalog", (c) => c.currentFast === false);
    expect(omp.desk.tiers).toEqual({});

    omp.desk.model = LOCAL;
    ipc.send({
      t: "serviceTier",
      sessionId: "s1",
      enabled: true,
      clientId: "c1",
    });
    expect(await ipc.next("controlError", () => true)).toEqual({
      t: "controlError",
      sessionId: "s1",
      action: "serviceTier",
      code: "control-failed",
      message: "This model has no fast mode.",
      clientId: "c1",
    });
    expect(omp.desk.tiers).toEqual({});
  },
);
