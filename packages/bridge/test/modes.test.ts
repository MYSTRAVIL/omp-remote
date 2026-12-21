import { expect, test } from "bun:test";
import type {
  ExtensionSessionModes,
  SessionModeRequest,
  SessionModeResult,
  SessionModeState,
} from "@oh-my-pi/pi-coding-agent";
import type { SetModeFrame } from "@omp-remote/protocol";
import {
  ModeControl,
  type ModesPayload,
  type OmpSettingsLayers,
  modesPayload,
} from "../src/modes";

const INACTIVE: SessionModeState = {
  plan: { status: "inactive" },
  vibe: { status: "inactive" },
  precise: { status: "inactive" },
  goal: { status: "inactive" },
  loop: { status: "inactive" },
};

/** A fake `ctx.sessionModes` answering each `set()` with `answer`, and the
 *  host around a ModeControl retrying a busy switch after `delays`,
 *  recording what reaches the phone. */
function harness(
  answer: (request: SessionModeRequest) => SessionModeResult,
  delays?: number[],
  layers?: OmpSettingsLayers,
) {
  const requests: SessionModeRequest[] = [];
  const emitted: ModesPayload[] = [];
  const refused: [string, string | undefined][] = [];
  const goals: string[] = [];
  const timers: { ms: number; run: () => Promise<void>; cancelled: boolean }[] =
    [];
  let state = INACTIVE;
  const modes: ExtensionSessionModes = {
    getState: () => state,
    set: async (request) => {
      requests.push(request);
      const result = answer(request);
      state = result.state;
      return result;
    },
  };
  const control = new ModeControl(
    {
      modes: () => modes,
      emit: (payload) => {
        emitted.push(payload);
        for (const waiter of waiting.splice(0)) waiter.resolve();
      },
      refuse: (message, clientId) => refused.push([message, clientId]),
      startGoal: (objective) => goals.push(objective),
      schedule: (ms, run) => {
        const timer = { ms, run, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      settings: async () => layers,
      failed: () => {},
    },
    delays,
  );
  const waiting: PromiseWithResolvers<void>[] = [];
  /** Resolves on the next frame sent to the phone. */
  const nextEmit = (): Promise<void> => {
    const waiter = Promise.withResolvers<void>();
    waiting.push(waiter);
    return waiter.promise;
  };
  return { control, requests, emitted, refused, goals, timers, nextEmit };
}

const ok = (state: SessionModeState): SessionModeResult => ({
  ok: true,
  changed: true,
  state,
});
const no = (
  code: "busy" | "conflict" | "disabled" | "invalid_request",
  message: string,
): SessionModeResult => ({ ok: false, code, message, state: INACTIVE });

const goalEnter = (objective?: string, clientId?: string): SetModeFrame => ({
  t: "setMode",
  sessionId: "s1",
  request: {
    mode: "goal",
    action: "enter",
    ...(objective === undefined ? {} : { objective }),
  },
  ...(clientId === undefined ? {} : { clientId }),
});
const ACTIVE_GOAL: SessionModeState = {
  ...INACTIVE,
  goal: { status: "active", objective: "ship it", tokenBudget: 50_000 },
};

test("the modes frame carries plan and goal status, the goal's objective, budget and usage, and whether omp takes switches", async () => {
  expect(
    modesPayload(
      { ...ACTIVE_GOAL, plan: { status: "active" } },
      { objective: "ship it", tokensUsed: 1200, timeUsedSeconds: 90 },
      true,
    ),
  ).toEqual({
    plan: { status: "active" },
    precise: { status: "inactive" },
    goal: {
      status: "active",
      objective: "ship it",
      tokenBudget: 50_000,
      tokensUsed: 1200,
      timeUsedSeconds: 90,
    },
    controllable: true,
  });
  // Usage of another goal is not this one's.
  expect(
    modesPayload(
      ACTIVE_GOAL,
      { objective: "old", tokensUsed: 1, timeUsedSeconds: 1 },
      true,
    ).goal,
  ).toEqual({ status: "active", objective: "ship it", tokenBudget: 50_000 });

  // `extensionHandlers.modeControl` off: shown, not switchable.
  const off = harness(() => no("disabled", "Extension mode control is off."));
  await off.control.publish();
  expect(off.emitted).toEqual([
    {
      plan: { status: "inactive" },
      precise: { status: "inactive" },
      goal: { status: "inactive" },
      controllable: false,
    },
  ]);
  // The probe asks for the state that already holds, so it changes nothing.
  expect(off.requests).toEqual([{ mode: "goal", action: "drop" }]);

  // Not an interactive session: no `ctx.sessionModes` at all.
  const emitted: ModesPayload[] = [];
  await new ModeControl({
    modes: () => undefined,
    emit: (payload) => emitted.push(payload),
    refuse: () => {},
    startGoal: () => {},
    schedule: () => () => {},
    settings: async () => undefined,
    failed: () => {},
  }).publish();
  expect(emitted[0]?.controllable).toBe(false);
});

test("the modes frame says whether precise mode is on; an omp without precise mode leaves it out", () => {
  expect(
    modesPayload(
      { ...INACTIVE, precise: { status: "active" } },
      undefined,
      true,
    ).precise,
  ).toEqual({ status: "active" });
  // omp before 19.6 reports no precise mode at all.
  const { precise: _, ...beforePrecise } = INACTIVE;
  expect("precise" in modesPayload(beforePrecise, undefined, true)).toBe(false);
});

/**
 * omp 19.6.1's answers with precise mode on: plan and goal (enter, resume)
 * are refused as conflicts until precise mode is left, and every switch is
 * `busy` while `busy()` says a turn runs.
 */
function preciseOmp(busy: () => boolean = () => false) {
  let precise = true;
  return (request: SessionModeRequest): SessionModeResult => {
    const now: SessionModeState = {
      ...INACTIVE,
      precise: { status: precise ? "active" : "inactive" },
    };
    const entering =
      request.action === "enter" ||
      (request.mode === "goal" && request.action === "resume");
    if (precise && request.mode !== "precise" && entering)
      return {
        ok: false,
        code: "conflict",
        message: "Exit precise mode first.",
        state: now,
      };
    if (busy())
      return { ok: false, code: "busy", message: "A turn runs.", state: now };
    if (request.mode === "precise") {
      precise = false;
      return ok(INACTIVE);
    }
    return ok(
      request.mode === "plan"
        ? { ...INACTIVE, plan: { status: "active" } }
        : ACTIVE_GOAL,
    );
  };
}

test("the phone leaves precise mode with omp's own exit", async () => {
  const h = harness(preciseOmp());
  await h.control.request({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "precise", action: "exit" },
    clientId: "c1",
  });
  expect(h.requests).toEqual([{ mode: "precise", action: "exit" }]);
  expect(h.refused).toEqual([]);
});

test("a plan or goal switch omp refuses while precise mode is on leaves precise mode, then switches; a goal so entered starts work", async () => {
  const plan = harness(preciseOmp());
  await plan.control.request(PLAN_ENTER);
  expect(plan.requests).toEqual([
    { mode: "plan", action: "enter" },
    { mode: "precise", action: "exit" },
    { mode: "plan", action: "enter" },
  ]);
  expect(plan.refused).toEqual([]);

  const goal = harness(preciseOmp());
  await goal.control.request(goalEnter("ship it", "c1"));
  expect(goal.requests).toEqual([
    { mode: "goal", action: "enter", objective: "ship it" },
    { mode: "precise", action: "exit" },
    { mode: "goal", action: "enter", objective: "ship it" },
  ]);
  expect(goal.goals).toEqual(["ship it"]);
  expect(goal.refused).toEqual([]);
});

test("a switch blocked by precise mode while a turn runs waits like any busy one, and leaves precise mode once omp is idle", async () => {
  let turn = true;
  const h = harness(
    preciseOmp(() => turn),
    [10],
  );
  await h.control.request(PLAN_ENTER);
  // omp would not leave precise mode mid-turn: still on, the switch held.
  expect(h.requests).toEqual([
    { mode: "plan", action: "enter" },
    { mode: "precise", action: "exit" },
  ]);
  expect(h.refused).toEqual([]);
  expect(h.timers).toHaveLength(1);

  turn = false;
  await h.control.retry();
  expect(h.requests.slice(2)).toEqual([
    { mode: "plan", action: "enter" },
    { mode: "precise", action: "exit" },
    { mode: "plan", action: "enter" },
  ]);
  expect(h.refused).toEqual([]);
});

test("omp's refusal reaches the phone with its message and the send's clientId; a goal without an objective is refused before omp", async () => {
  const h = harness(() => no("conflict", "Exit goal mode first."));
  await h.control.request({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "plan", action: "enter" },
    clientId: "c1",
  });
  expect(h.refused).toEqual([["Exit goal mode first.", "c1"]]);
  expect(h.timers).toEqual([]);

  await h.control.request(goalEnter("   ", "c2"));
  expect(h.refused[1]?.[1]).toBe("c2");
  expect(h.requests).toHaveLength(1);
});

test("a goal omp enters starts work on its objective, as /goal <objective> does", async () => {
  const h = harness(() => ok(ACTIVE_GOAL));
  await h.control.request(goalEnter("ship it", "c1"));
  expect(h.requests).toEqual([
    { mode: "goal", action: "enter", objective: "ship it" },
  ]);
  expect(h.goals).toEqual(["ship it"]);
  expect(h.refused).toEqual([]);
});

test("a switch refused as busy while the new session restores is retried on omp's next idle signal, then after each backoff delay in turn, and omp's message reaches the phone once they run out", async () => {
  let restoring = true;
  const h = harness(
    () =>
      restoring
        ? no("busy", "The session's saved modes are still being restored.")
        : ok(ACTIVE_GOAL),
    [10, 20],
  );
  // The host-agent sends a spawn's start mode as soon as the bridge connects.
  await h.control.request(goalEnter("ship it"));
  expect(h.refused).toEqual([]);
  expect(h.timers).toHaveLength(1);

  // An idle signal before the timer: a second refusal waits on that timer.
  await h.control.retry();
  expect(h.timers).toHaveLength(1);

  restoring = false;
  await h.control.retry();
  expect(h.goals).toEqual(["ship it"]);
  expect(h.timers[0]?.cancelled).toBe(true);
  expect(h.refused).toEqual([]);

  // Never settling: the backoff ends and omp's message reaches the phone.
  restoring = true;
  await h.control.request({
    t: "setMode",
    sessionId: "s1",
    request: { mode: "plan", action: "enter" },
    clientId: "c7",
  });
  for (let i = 1; i < h.timers.length; i++) await h.timers[i]?.run();
  expect(h.timers.slice(1).map((t) => t.ms)).toEqual([10, 20]);
  expect(h.refused).toEqual([
    ["The session's saved modes are still being restored.", "c7"],
  ]);
});

test("a stopped control drops the switch held on a busy refusal: its retry is cancelled and asks omp nothing", async () => {
  const h = harness(() => no("busy", "Busy."));
  await h.control.request(goalEnter("ship it", "c1"));
  expect(h.timers).toHaveLength(1);

  h.control.stop();
  expect(h.timers[0]?.cancelled).toBe(true);
  // A timer that fired anyway, and omp's next idle signal, find nothing held.
  await h.timers[0]?.run();
  await h.control.retry();
  expect(h.requests).toHaveLength(1);
  expect(h.refused).toEqual([]);
  expect(h.goals).toEqual([]);
});

test("a newer switch replaces one held on a busy refusal", async () => {
  let busy = true;
  const h = harness((request) =>
    busy
      ? no("busy", "Busy.")
      : ok(request.mode === "plan" ? INACTIVE : ACTIVE_GOAL),
  );
  await h.control.request(goalEnter("first"));
  await h.control.request(goalEnter("second"));
  expect(h.timers[0]?.cancelled).toBe(true);
  busy = false;
  await h.control.retry();
  expect(h.goals).toEqual(["second"]);
});

const PLAN_ENTER: SetModeFrame = {
  t: "setMode",
  sessionId: "s1",
  request: { mode: "plan", action: "enter" },
  clientId: "c1",
};

test("a mode omp's settings turn off is marked unavailable once omp refuses it, at once and from then on; the other mode and the session's control stay", async () => {
  const h = harness((request) =>
    request.mode === "plan" && request.action === "enter"
      ? no("disabled", "Plan mode is disabled in settings (plan.enabled).")
      : ok(INACTIVE),
  );
  await h.control.publish();
  expect(h.emitted.at(-1)?.plan).toEqual({ status: "inactive" });

  await h.control.request(PLAN_ENTER);
  // omp's reason reaches the phone, and the modes go again with it.
  expect(h.refused).toEqual([
    ["Plan mode is disabled in settings (plan.enabled).", "c1"],
  ]);
  expect(h.emitted.at(-1)).toEqual({
    plan: { status: "inactive", available: false },
    precise: { status: "inactive" },
    goal: { status: "inactive" },
    controllable: true,
  });
  // Every later frame says so too.
  await h.control.goalUpdated(undefined);
  expect(h.emitted.at(-1)?.plan.available).toBe(false);
  expect(h.emitted.at(-1)?.goal.available).toBeUndefined();

  // A new session is a new control: nothing is known to be off.
  const next = harness(() => ok(INACTIVE));
  await next.control.publish();
  expect(next.emitted.at(-1)?.plan.available).toBeUndefined();
});

test("a switch refused because extensions may not switch modes leaves both modes available and makes the session's modes uncontrollable", async () => {
  let modeControl = true;
  const h = harness((request) =>
    modeControl && request.mode !== "plan"
      ? ok(INACTIVE)
      : no(
          "disabled",
          "Extension mode control is disabled in settings (extensionHandlers.modeControl).",
        ),
  );
  await h.control.publish();
  expect(h.emitted.at(-1)?.controllable).toBe(true);
  // Turned off at the desk since the last frame.
  modeControl = false;
  await h.control.request(PLAN_ENTER);
  expect(h.emitted.at(-1)).toEqual({
    plan: { status: "inactive" },
    precise: { status: "inactive" },
    goal: { status: "inactive" },
    controllable: false,
  });
});

/** omp's settings layers with `plan.enabled` and `goal.enabled` as given. */
function settingsLayers(
  global: Record<string, unknown>,
  project: Record<string, unknown> = {},
): OmpSettingsLayers {
  return {
    getGlobalSettings: () => global,
    getProjectSettings: () => project,
  };
}

test("a mode omp's settings turn off is unavailable in the very first frame, before any switch is asked", async () => {
  const h = harness(
    () => ok(INACTIVE),
    undefined,
    settingsLayers({ plan: { enabled: false } }),
  );
  await h.control.publish();
  expect(h.emitted).toEqual([
    {
      plan: { status: "inactive", available: false },
      precise: { status: "inactive" },
      goal: { status: "inactive" },
      controllable: true,
    },
  ]);
  // Nothing but the no-op probe asked omp: the mode was never entered.
  expect(h.requests.every((r) => r.mode === "goal")).toBe(true);
  expect(h.refused).toEqual([]);
});

test("goal.enabled off marks goal unavailable, and a mode the settings do not name stays available", async () => {
  const h = harness(
    () => ok(INACTIVE),
    undefined,
    settingsLayers({ goal: { enabled: false } }),
  );
  await h.control.publish();
  expect(h.emitted.at(-1)?.goal.available).toBe(false);
  expect(h.emitted.at(-1)?.plan.available).toBeUndefined();
});

test("the project layer wins over the global one", async () => {
  const on = harness(
    () => ok(INACTIVE),
    undefined,
    settingsLayers({ plan: { enabled: false } }, { plan: { enabled: true } }),
  );
  await on.control.publish();
  expect(on.emitted.at(-1)?.plan.available).toBeUndefined();
  const off = harness(
    () => ok(INACTIVE),
    undefined,
    settingsLayers({ plan: { enabled: true } }, { plan: { enabled: false } }),
  );
  await off.control.publish();
  expect(off.emitted.at(-1)?.plan.available).toBe(false);
});

test("settings omp has not initialised leave the modes available until omp refuses a switch", async () => {
  const unread: OmpSettingsLayers = {
    getGlobalSettings: () => {
      throw new Error("Settings not initialized.");
    },
    getProjectSettings: () => ({}),
  };
  const h = harness(
    (request) =>
      request.mode === "plan" && request.action === "enter"
        ? no("disabled", "Plan mode is disabled in settings (plan.enabled).")
        : ok(INACTIVE),
    undefined,
    unread,
  );
  await h.control.publish();
  expect(h.emitted.at(-1)?.plan.available).toBeUndefined();
  await h.control.request(PLAN_ENTER);
  expect(h.emitted.at(-1)?.plan.available).toBe(false);
});

test("a settings change sends the modes again until the control stops", async () => {
  let global: Record<string, unknown> = { plan: { enabled: false } };
  let changed: (() => void) | undefined;
  let watching = 0;
  const watched: OmpSettingsLayers = {
    getGlobalSettings: () => global,
    getProjectSettings: () => ({}),
    onLayersChange: (listener) => {
      changed = listener;
      watching += 1;
      return () => {
        watching -= 1;
        changed = undefined;
      };
    },
  };
  const h = harness(() => ok(INACTIVE), undefined, watched);
  await h.control.publish();
  expect(h.emitted.at(-1)?.plan.available).toBe(false);
  expect(watching).toBe(1);

  // Plan mode turned on at the settings screen: the phone hears of it
  // without asking.
  global = { plan: { enabled: true } };
  const sent = h.nextEmit();
  changed?.();
  await sent;
  expect(h.emitted.at(-1)?.plan.available).toBeUndefined();

  h.control.stop();
  expect(watching).toBe(0);
});
