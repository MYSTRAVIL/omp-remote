import { UsageFrame, type UsageLimit } from "@omp-remote/protocol";
import { z } from "zod";

export const MACHINE_USAGE_KEY = "omp-remote.usage.machines";

/** A reading older than this is shown as out of date: omp refreshes every 5 min. */
export const USAGE_STALE_MS = 15 * 60_000;

const StoredUsage = z.record(z.string().min(1), UsageFrame);

/** Display names for omp's provider ids; others show the id. */
const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "Codex",
  openai: "OpenAI",
  "google-gemini-cli": "Gemini",
  stencil: "omp pass",
};

/** One provider account, as the machine with the newest reading reports it. */
export interface UsageAccount {
  /** Provider id, with `#2`, `#3`… for further accounts of one provider. */
  key: string;
  name: string;
  /** The machine whose reading is shown. */
  machineId: string;
  fetchedAt: number;
  limits: readonly UsageLimit[];
  /** The reading is older than {@link USAGE_STALE_MS}. */
  stale: boolean;
}

/** A machine whose last `omp usage` run failed. */
export interface UsageFailure {
  machineId: string;
  error: string;
  checkedAt: number;
}

export interface UsageOverview {
  accounts: UsageAccount[];
  failures: UsageFailure[];
}

/** The slice of `Storage` the cache needs. */
export interface UsageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Merge every machine's last reading into one list of provider accounts. Two
 * machines logged in to the same account report the same numbers, so each
 * provider shows once, from the machine whose reading omp fetched last; the
 * percentages are never added up. A machine's second account of a provider
 * is keyed `provider#2`.
 */
export function mergeUsage(
  readings: ReadonlyMap<string, UsageFrame>,
  now: number,
): UsageOverview {
  const accounts = new Map<string, UsageAccount>();
  const failures: UsageFailure[] = [];
  for (const [machineId, frame] of readings) {
    if (frame.error !== undefined)
      failures.push({
        machineId,
        error: frame.error,
        checkedAt: frame.checkedAt,
      });
    const seen = new Map<string, number>();
    for (const report of frame.reports) {
      const n = (seen.get(report.provider) ?? 0) + 1;
      seen.set(report.provider, n);
      const key = n === 1 ? report.provider : `${report.provider}#${n}`;
      const current = accounts.get(key);
      if (current !== undefined && current.fetchedAt >= report.fetchedAt)
        continue;
      const base = PROVIDER_NAMES[report.provider] ?? report.provider;
      accounts.set(key, {
        key,
        name: n === 1 ? base : `${base} ${n}`,
        machineId,
        fetchedAt: report.fetchedAt,
        limits: report.limits,
        stale: now - report.fetchedAt > USAGE_STALE_MS,
      });
    }
  }
  return {
    accounts: [...accounts.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    ),
    failures,
  };
}

/**
 * Device-local copy of each machine's last `usage` frame, so the Usage view
 * has numbers on a cold load and while a machine is offline.
 */
export class MachineUsage {
  readonly #storage: UsageStorage;
  readonly #readings = new Map<string, UsageFrame>();

  constructor(storage: UsageStorage) {
    this.#storage = storage;
    try {
      const raw = storage.getItem(MACHINE_USAGE_KEY);
      if (raw === null) return;
      const parsed = StoredUsage.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const [machineId, frame] of Object.entries(parsed.data))
        this.#readings.set(machineId, frame);
    } catch {
      // Denied storage or malformed JSON: start empty.
    }
  }

  get readings(): ReadonlyMap<string, UsageFrame> {
    return this.#readings;
  }

  observe(machineId: string, frame: UsageFrame): void {
    this.#readings.set(machineId, frame);
    this.#persist();
  }

  forget(machineId: string): void {
    if (this.#readings.delete(machineId)) this.#persist();
  }

  #persist(): void {
    try {
      this.#storage.setItem(
        MACHINE_USAGE_KEY,
        JSON.stringify(Object.fromEntries(this.#readings)),
      );
    } catch {
      // The in-memory copy still serves this page load.
    }
  }
}
