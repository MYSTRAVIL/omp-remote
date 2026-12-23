import type {
  ExtensionSessionModes,
  SessionModeRequest,
  SessionModeResult,
  SessionModeState,
} from "@oh-my-pi/pi-coding-agent";
import type { ModesFrame, SetModeFrame } from "@omp-remote/protocol";

/** A goal's accounting, which omp reports in `goal_updated`, not the state. */
export interface GoalUsage {
  objective: string;
  tokensUsed: number;
  timeUsedSeconds: number;
}

export type ModesPayload = Omit<ModesFrame, "t" | "sessionId">;

/** A built-in mode the phone switches. */
export type PhoneMode = SetModeFrame["request"]["mode"];

/** `ctx.sessionModes.getState()` as any omp reports it: one before 19.6 has
 *  no precise mode, so its state lacks the key the 19.6 types require. */
type OmpModeState = Omit<SessionModeState, "precise"> &
  Partial<Pick<SessionModeState, "precise">>;

/** omp's way out of precise mode, what `/precise` does while it is on. */
const PRECISE_EXIT: SessionModeRequest = { mode: "precise", action: "exit" };

/**
 * omp's settings layers, as the running omp's exported `settings` offers
 * them (the same module instance the session reads). They hold
 * `plan.enabled` and `goal.enabled`, which omp gives an extension no other
 * way to read.
 */
export interface OmpSettingsLayers {
  getGlobalSettings(): unknown;
  getProjectSettings(): unknown;
  /** Present from omp 19: calls `listener` after a layer changes (the
   *  settings screen included); returns the function that stops it. */
  onLayersChange?(listener: () => void): () => void;
}

function member(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/** What one settings layer says about `<mode>.enabled`, if it says. */
function enabledIn(layer: unknown, mode: PhoneMode): boolean | undefined {
  const enabled = member(member(layer, mode), "enabled");
  return typeof enabled === "boolean" ? enabled : undefined;
}

/**
 * The modes omp's settings turn off (`plan.enabled`, `goal.enabled`): the
 * project layer wins over the global one, and a mode neither names is on,
 * as omp's default has it. Throws when omp's settings cannot be read yet.
 */
export function modesOffBySettings(layers: OmpSettingsLayers): Set<PhoneMode> {
  const global = layers.getGlobalSettings();
  const project = layers.getProjectSettings();
  const off = new Set<PhoneMode>();
  for (const mode of ["plan", "goal"] as const) {
    if ((enabledIn(project, mode) ?? enabledIn(global, mode) ?? true) === false)
      off.add(mode);
  }
  return off;
}

/** How omp's message names the setting that keeps every extension from
 *  switching modes, as against one mode's own (`plan.enabled`,
 *  `goal.enabled`). */
const MODE_CONTROL_SETTING = "extensionHandlers.modeControl";

/**
 * Waits before each retry of a switch omp refused as `busy` (a turn, a
 * compaction or another transition running, or the session still restoring
 * its saved modes): about 16 s in all, then the refusal goes to the phone.
 * omp emits no event once a new session has restored its modes, so a timer
 * is the only signal there; idle events retry sooner.
 */
export const BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];

/** The phone's view of omp's modes: the state, plus the goal's accounting
 *  when `usage` is for the same objective; a mode in `unavailable` is marked
 *  so. */
export function modesPayload(
  state: OmpModeState | undefined,
  usage: GoalUsage | undefined,
  controllable: boolean,
  unavailable?: ReadonlySet<PhoneMode>,
): ModesPayload {
  const planOff = unavailable?.has("plan") ? { available: false } : {};
  const goalOff = unavailable?.has("goal") ? { available: false } : {};
  if (!state)
    return {
      plan: { status: "inactive", ...planOff },
      goal: { status: "inactive", ...goalOff },
      controllable,
    };
  const { status, objective, tokenBudget } = state.goal;
  const counted =
    objective !== undefined && usage?.objective === objective
      ? {
          tokensUsed: usage.tokensUsed,
          timeUsedSeconds: usage.timeUsedSeconds,
        }
      : {};
  return {
    plan: { status: state.plan.status, ...planOff },
    ...(state.precise ? { precise: { status: state.precise.status } } : {}),
    goal: {
      status,
      ...goalOff,
      ...(objective === undefined ? {} : { objective }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...counted,
    },
    controllable,
  };
}

/**
 * A request that changes nothing in `state`, so `set()` answers it without a
 * transition or an event. omp checks `extensionHandlers.modeControl` before
 * anything else, so only a disabled control refuses it as `disabled`.
 */
function noChange(state: SessionModeState): SessionModeRequest {
  switch (state.goal.status) {
    case "inactive":
      return { mode: "goal", action: "drop" };
    case "active":
      return { mode: "goal", action: "resume" };
    case "paused":
      return { mode: "goal", action: "pause" };
  }
}

function ompRequest(request: SetModeFrame["request"]): SessionModeRequest {
  if (request.mode !== "goal") return request;
  if (request.action !== "enter")
    return { mode: "goal", action: request.action };
  return { mode: "goal", action: "enter", objective: request.objective ?? "" };
}

/**
 * omp refused a switch because precise mode is on. Its modes are exclusive:
 * entering plan or goal mode, or resuming a goal, answers "Exit precise mode
 * first." until precise mode is left. Precise mode holds nothing to lose.
 */
function preciseBlocks(result: SessionModeResult): boolean {
  if (result.ok || result.code !== "conflict") return false;
  const state: OmpModeState = result.state;
  return state.precise?.status === "active";
}

export interface ModeControlHost {
  /** `ctx.sessionModes`: absent outside omp's interactive mode. */
  modes(): ExtensionSessionModes | undefined;
  emit(modes: ModesPayload): void;
  /** Tell the phone the switch it sent failed. */
  refuse(message: string, clientId: string | undefined): void;
  /** Start work on a goal omp just entered, as `/goal <objective>` does, and
   *  tell the phone when omp drops it. */
  startGoal(objective: string, clientId: string | undefined): void;
  /** Run `run` once after `ms` (its rejection contained); the returned
   *  function cancels it. */
  schedule(ms: number, run: () => Promise<void>): () => void;
  /** omp's settings layers, once omp's exports load; undefined when they
   *  cannot. Never rejects. */
  settings(): Promise<OmpSettingsLayers | undefined>;
  /** omp threw, or refused a switch for good. */
  failed(): void;
}

interface HeldRequest {
  /** The mode the phone asked to switch. */
  mode: PhoneMode;
  request: SessionModeRequest;
  clientId: string | undefined;
  /** Busy retries scheduled so far, an index into the delays. */
  retries: number;
}

/**
 * One session's built-in modes, for the phone: publishes them and applies
 * the phone's switches through `ctx.sessionModes`. A plan or goal switch omp
 * refuses while precise mode is on leaves precise mode first, then switches:
 * the phone asked for that mode, and omp lets only one be on. One switch is
 * held at a time; a newer one replaces it. A `busy` refusal (the host-agent
 * sends a phone-spawned session's start mode as soon as its bridge connects,
 * while omp may still be restoring the session) is retried on omp's idle
 * signals ({@link retry}) and on a backoff ({@link BUSY_RETRY_DELAYS_MS});
 * any other refusal, or the last busy one, reaches the phone with omp's
 * message.
 *
 * The modes omp's settings turn off (`plan.enabled`, `goal.enabled`) are
 * read from omp's settings layers, so the phone never offers them: not in
 * the first frame, nor after a session switch; a layer change (the settings
 * screen) sends the modes again. Where the layers cannot be read, a mode is
 * marked unavailable once omp refuses a switch of it as `disabled` for a
 * reason other than extension mode control, and stays so for this control's
 * life: one session, until omp starts or switches to another.
 */
export class ModeControl {
  readonly #host: ModeControlHost;
  readonly #delays: readonly number[];
  #usage: GoalUsage | undefined;
  #held: HeldRequest | undefined;
  #cancelRetry: (() => void) | undefined;
  #attempting = false;
  #attemptAgain = false;
  #stopped = false;
  /** Stops the settings watch. */
  #unwatch: (() => void) | undefined;
  /** The modes omp refused as `disabled` by their own setting; what the
   *  settings layers say is added to it on each send. */
  readonly #refused = new Set<PhoneMode>();

  constructor(host: ModeControlHost, delays = BUSY_RETRY_DELAYS_MS) {
    this.#host = host;
    this.#delays = delays;
    void this.#watchSettings();
  }

  /** Send the current modes; `controllable` asks omp with a no-op switch,
   *  which only the extension mode control setting refuses (omp checks a
   *  mode's own setting only on entering it). Never rejects: a failure goes
   *  to the host's `failed`. */
  async publish(): Promise<void> {
    try {
      const unavailable = await this.#unavailable();
      const modes = this.#host.modes();
      if (!modes) {
        this.#host.emit(modesPayload(undefined, undefined, false, unavailable));
        return;
      }
      const probe = await modes.set(noChange(modes.getState()));
      if (this.#stopped) return;
      const controllable = probe.ok || probe.code !== "disabled";
      this.#host.emit(
        modesPayload(modes.getState(), this.#usage, controllable, unavailable),
      );
    } catch {
      this.#host.failed();
    }
  }

  /** The modes omp's settings turn off: what its settings layers say, or
   *  where they cannot be read, what omp's refusals said. Never rejects. */
  async #unavailable(): Promise<ReadonlySet<PhoneMode>> {
    const layers = await this.#host.settings();
    if (!layers) return this.#refused;
    try {
      return new Set([...this.#refused, ...modesOffBySettings(layers)]);
    } catch {
      return this.#refused;
    }
  }

  /** Send the modes again when a settings layer changes. */
  async #watchSettings(): Promise<void> {
    const layers = await this.#host.settings();
    if (!layers?.onLayersChange || this.#stopped) return;
    try {
      this.#unwatch = layers.onLayersChange(() => void this.publish());
    } catch {
      this.#unwatch = undefined;
    }
  }

  /** omp's `goal_updated`: keep the goal's accounting and send the modes. */
  goalUpdated(usage: GoalUsage | undefined): Promise<void> {
    this.#usage = usage;
    return this.publish();
  }

  /** The phone's switch: replaces any held one, then is tried at once.
   *  Never rejects. */
  request(frame: SetModeFrame): Promise<void> {
    const { request, clientId } = frame;
    if (
      request.mode === "goal" &&
      request.action === "enter" &&
      !request.objective?.trim()
    ) {
      this.#host.refuse("A goal needs an objective.", clientId);
      return Promise.resolve();
    }
    this.#cancelRetry?.();
    this.#cancelRetry = undefined;
    this.#held = {
      mode: request.mode,
      request: ompRequest(request),
      clientId,
      retries: 0,
    };
    return this.#attempt();
  }

  /** omp went idle (a turn or compaction ended, a mode changed): try a
   *  switch held on a `busy` refusal now. Never rejects. */
  retry(): Promise<void> {
    return this.#attempt();
  }

  /** The session is gone: drop a held switch and its timer, and the
   *  settings watch. */
  stop(): void {
    this.#stopped = true;
    this.#held = undefined;
    this.#cancelRetry?.();
    this.#cancelRetry = undefined;
    this.#unwatch?.();
    this.#unwatch = undefined;
  }

  async #attempt(): Promise<void> {
    // One `set()` at a time: omp refuses a second one as busy.
    if (this.#attempting) {
      this.#attemptAgain = true;
      return;
    }
    const held = this.#held;
    if (!held || this.#stopped) return;
    this.#attempting = true;
    try {
      await this.#apply(held);
    } catch {
      this.#settle(held);
      this.#host.failed();
    } finally {
      this.#attempting = false;
    }
    if (this.#attemptAgain) {
      this.#attemptAgain = false;
      await this.#attempt();
    }
  }

  async #apply(held: HeldRequest): Promise<void> {
    const modes = this.#host.modes();
    if (!modes) {
      this.#settle(held);
      this.#host.refuse(
        "This omp session takes no mode switch from an extension: only an interactive session does.",
        held.clientId,
      );
      return;
    }
    let result: SessionModeResult;
    try {
      result = await modes.set(held.request);
      if (preciseBlocks(result) && this.#held === held && !this.#stopped) {
        const left = await modes.set(PRECISE_EXIT);
        // Replaced while omp answered: the newer switch is tried next.
        if (this.#held !== held || this.#stopped) return;
        result = left.ok ? await modes.set(held.request) : left;
      }
    } catch {
      if (this.#held !== held || this.#stopped) return;
      this.#settle(held);
      this.#host.failed();
      this.#host.refuse("omp failed to switch the mode.", held.clientId);
      return;
    }
    if (this.#stopped) return;
    const { request } = held;
    if (result.ok) {
      this.#settle(held);
      // omp's `/goal <objective>` enters the mode, then sends the objective
      // as the prompt that starts the work.
      const starts = request.mode === "goal" && request.action === "enter";
      if (starts && result.changed)
        this.#host.startGoal(request.objective, held.clientId);
      return;
    }
    // Replaced while omp answered: the newer switch is tried next.
    if (this.#held !== held) return;
    if (result.code === "busy") {
      // A retry is already waiting on its timer.
      if (this.#cancelRetry) return;
      const delay = this.#delays[held.retries];
      if (delay !== undefined) {
        held.retries += 1;
        this.#cancelRetry = this.#host.schedule(delay, () => {
          this.#cancelRetry = undefined;
          return this.#attempt();
        });
        return;
      }
    }
    this.#settle(held);
    this.#host.failed();
    this.#host.refuse(result.message, held.clientId);
    if (result.code !== "disabled") return;
    // The extension mode control setting stops every switch, and the probe
    // finds it; any other names this mode's own setting.
    if (!result.message.includes(MODE_CONTROL_SETTING))
      this.#refused.add(held.mode);
    await this.publish();
  }

  /** Forget `held`, unless a newer switch replaced it. */
  #settle(held: HeldRequest): void {
    if (this.#held !== held) return;
    this.#held = undefined;
    this.#cancelRetry?.();
    this.#cancelRetry = undefined;
  }
}
