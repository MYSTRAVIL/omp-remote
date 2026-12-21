import {
  type Scheduler,
  type UsageFrame,
  type UsageLimit,
  type UsageReport,
  defaultScheduler,
} from "@omp-remote/protocol";
import { z } from "zod";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";

/** How often the host asks omp for plan usage. omp caches its own reports for
 *  about as long, so asking more often returns the same numbers. */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** How long one `omp usage` run may take before it is killed. */
const USAGE_TIMEOUT_MS = 60_000;

/** The part of `omp usage --json` the phone shows. Unknown keys are dropped. */
const OmpLimit = z.object({
  id: z.string(),
  label: z.string(),
  window: z
    .object({
      label: z.string().optional(),
      durationMs: z.number().optional(),
      resetsAt: z.number().optional(),
    })
    .optional(),
  amount: z.object({
    usedFraction: z.number().optional(),
    used: z.number().optional(),
    limit: z.number().optional(),
  }),
  status: z.string().optional(),
});
const OmpUsage = z.object({
  reports: z.array(
    z.object({
      provider: z.string(),
      fetchedAt: z.number(),
      limits: z.array(OmpLimit),
    }),
  ),
});

/**
 * A limit's label with its window's (`omp pass (5 Hour)`), as omp's own
 * `omp usage` titles it (`shownWindowLabel`): the label alone when the window
 * has none, a generic one, or one the label already names.
 */
function windowedLabel(label: string, window: string | undefined): string {
  if (!window) return label;
  const lower = window.toLowerCase();
  if (
    lower === "quota window" ||
    lower === "allowance" ||
    label.toLowerCase().includes(lower)
  )
    return label;
  return `${label} (${window})`;
}

/**
 * Parse `omp usage --json` output into the reports a `usage` frame carries.
 * A limit with no usable amount is skipped. Limits of one report that share
 * a label (omp pass: both `omp pass`) are told apart by their windows'
 * labels. Throws on output that is not omp's usage JSON.
 */
export function parseOmpUsage(stdout: string): UsageReport[] {
  const parsed = OmpUsage.parse(JSON.parse(stdout));
  return parsed.reports.map((report) => {
    const shown = report.limits.flatMap((limit) => {
      const { usedFraction, used, limit: cap } = limit.amount;
      const fraction =
        usedFraction ??
        (used !== undefined && cap !== undefined && cap > 0
          ? used / cap
          : undefined);
      return fraction === undefined || !Number.isFinite(fraction)
        ? []
        : [{ limit, fraction }];
    });
    const labels = new Map<string, number>();
    for (const { limit } of shown)
      labels.set(limit.label, (labels.get(limit.label) ?? 0) + 1);
    return {
      provider: report.provider,
      fetchedAt: report.fetchedAt,
      limits: shown.map(
        ({ limit, fraction }): UsageLimit => ({
          id: limit.id,
          label:
            (labels.get(limit.label) ?? 0) > 1
              ? windowedLabel(limit.label, limit.window?.label)
              : limit.label,
          usedFraction: Math.max(0, fraction),
          ...(limit.window?.resetsAt === undefined
            ? {}
            : { resetsAt: limit.window.resetsAt }),
          ...(limit.window?.durationMs === undefined
            ? {}
            : { windowMs: limit.window.durationMs }),
          ...(limit.status === undefined ? {} : { status: limit.status }),
        }),
      ),
    };
  });
}

/** Run `omp usage --json --redact` and return its stdout. */
async function runOmpUsage(ompBin: string): Promise<string> {
  const proc = Bun.spawn([ompBin, "usage", "--json", "--redact"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: USAGE_TIMEOUT_MS,
    windowsHide: true,
  });
  const [stdout, code] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`omp usage exited with ${code}`);
  return stdout;
}

export interface UsageTrackerOptions {
  /** The omp executable (the agent config's `ompBin`). */
  ompBin: string;
  /** Receives every new reading, including failed refreshes. */
  publish(frame: UsageFrame): void;
  scheduler?: Scheduler;
  now?: () => number;
  diagnostic?: AgentDiagnosticSink;
  /** Replaces the `omp usage` run (tests). */
  run?: (ompBin: string) => Promise<string>;
}

/**
 * Polls omp for this machine's provider plan usage and publishes it as a
 * `usage` frame. omp owns the provider credentials and refreshes them; the
 * host never reads a token. A failed run keeps the last good reports and
 * adds an `error`.
 */
export class UsageTracker {
  readonly #opts: UsageTrackerOptions;
  readonly #scheduler: Scheduler;
  readonly #now: () => number;
  readonly #diagnostic: AgentDiagnosticSink;
  readonly #run: (ompBin: string) => Promise<string>;
  #reports: UsageReport[] = [];
  #inFlight: Promise<void> | undefined;
  #cancel: (() => void) | undefined;

  constructor(opts: UsageTrackerOptions) {
    this.#opts = opts;
    this.#scheduler = opts.scheduler ?? defaultScheduler;
    this.#now = opts.now ?? Date.now;
    this.#diagnostic = opts.diagnostic ?? noAgentDiagnostic;
    this.#run = opts.run ?? runOmpUsage;
  }

  /** Refresh now, then every {@link USAGE_REFRESH_MS}. */
  start(): void {
    if (this.#cancel) return;
    void this.refresh();
    this.#cancel = this.#scheduler.setInterval(
      () => void this.refresh(),
      USAGE_REFRESH_MS,
    );
  }

  stop(): void {
    this.#cancel?.();
    this.#cancel = undefined;
  }

  /** Run `omp usage` once and publish the result; joins a run in progress. */
  refresh(): Promise<void> {
    this.#inFlight ??= this.#refresh().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  async #refresh(): Promise<void> {
    let error: string | undefined;
    try {
      this.#reports = parseOmpUsage(await this.#run(this.#opts.ompBin));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      this.#diagnostic({ event: "usage_failed", code: "omp-usage-failed" });
    }
    this.#opts.publish({
      t: "usage",
      checkedAt: this.#now(),
      reports: this.#reports,
      ...(error === undefined ? {} : { error }),
    });
  }
}
