import type { AccountFact } from "@mystravil/omp-usage";
import { UsageFrame, type UsageReport } from "@omp-remote/protocol";
import { z } from "zod";

export const MACHINE_USAGE_KEY = "omp-remote.usage.machines";

const StoredUsage = z.record(z.string().min(1), UsageFrame);

/** A machine whose last `omp usage` run failed. */
export interface UsageFailure {
  machineId: string;
  error: string;
  checkedAt: number;
}

export interface UsageOverview {
  /** Each account once, over all machines. `viewUsage` says what to draw. */
  accounts: AccountFact[];
  /** The newest reading among them, and the machine that sent it. */
  newest?: { machineId: string; fetchedAt: number };
  failures: UsageFailure[];
}

/** The slice of `Storage` the cache needs. */
export interface UsageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** One machine's reading of one account. */
interface Reading {
  machineId: string;
  account: AccountFact;
}

/**
 * The accounts of an agent from before `UsageFrame.accounts`: only what its
 * reports hold, so omp's own limit labels, and no plan, saved reset or
 * identity.
 */
function reportedAccounts(reports: readonly UsageReport[]): AccountFact[] {
  return reports.map(({ provider, fetchedAt, limits }) => ({
    id: provider,
    provider,
    fetchedAt,
    limits: limits.map(({ usedFraction, status, windowMs, ...limit }) => ({
      ...limit,
      used: Math.min(1, Math.max(0, usedFraction)),
      ...(windowMs !== undefined && windowMs > 0 ? { windowMs } : {}),
      ...(status === "exhausted" ? { exhausted: true } : {}),
    })),
    resets: [],
  }));
}

/**
 * omp's mask of the account's id or email, the part of a fact's id that every
 * machine signed in to the account shares (`an*`, or `an*9*` where another
 * identity on the machine starts alike). Undefined for an id that only counts
 * within its machine. `-2` ends the id of a second account with the same mask.
 */
function identityMask({ id, provider }: AccountFact): string | undefined {
  const mask = id.slice(provider.length + 1).replace(/\*-\d+$/, "*");
  return mask.includes("*") ? mask : undefined;
}

/**
 * A machine's accounts. One without an identity goes by its place among those
 * of its provider: machines mostly share their logins, in the same order.
 */
function readingsOf(
  machineId: string,
  accounts: readonly AccountFact[],
): Reading[] {
  const unidentified = new Map<string, number>();
  return accounts.map((account) => {
    if (identityMask(account) !== undefined) return { machineId, account };
    const n = (unidentified.get(account.provider) ?? 0) + 1;
    unidentified.set(account.provider, n);
    return {
      machineId,
      account: { ...account, id: `${account.provider}:${n}` },
    };
  });
}

/**
 * Whether two masks can hide the same text. Only the part before the first
 * `*` can tell them apart: what a longer mask shows further in, the shorter
 * one hides. An unknown mask fits every other.
 */
function masksAgree(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return true;
  const [x = "", y = ""] = [a, b].map((mask) =>
    mask.toLowerCase().split("*", 1).join(),
  );
  return x.startsWith(y) || y.startsWith(x);
}

/** A known id. Two accounts can share a short mask; their emails then differ. */
function isSame(group: readonly Reading[], account: AccountFact): boolean {
  return (
    group.some((other) => other.account.id === account.id) &&
    group.every((other) => masksAgree(other.account.hint, account.hint))
  );
}

/** An id that may be another mask of the same one, with nothing else against it. */
function isAlike(group: readonly Reading[], account: AccountFact): boolean {
  const mask = identityMask(account);
  return group.every(({ account: other }) => {
    const known = identityMask(other);
    return (
      other.provider === account.provider &&
      mask !== undefined &&
      known !== undefined &&
      masksAgree(known, mask) &&
      masksAgree(other.hint, account.hint) &&
      (other.plan === undefined ||
        account.plan === undefined ||
        other.plan === account.plan)
    );
  });
}

/**
 * Adds one machine's readings to the accounts found so far. A reading joins an
 * account only when neither has another match, and an account takes one
 * reading per machine: showing an account twice is better than showing one
 * account's figures as another's.
 */
function addMachine(groups: Reading[][], readings: readonly Reading[]): void {
  const open = new Set(groups);
  const left = new Set(readings);
  for (const matches of [isSame, isAlike]) {
    const fits = [...left].map((reading) => ({
      reading,
      groups: [...open].filter((group) => matches(group, reading.account)),
    }));
    for (const { reading, groups: matching } of fits) {
      const [group] = matching;
      if (group === undefined || matching.length > 1) continue;
      if (fits.filter((fit) => fit.groups.includes(group)).length > 1) continue;
      group.push(reading);
      open.delete(group);
      left.delete(reading);
    }
  }
  for (const reading of left) groups.push([reading]);
}

/** Whether `a` is the reading to show: one with limits, then the newest. */
function isBetter(a: AccountFact, b: AccountFact): boolean {
  const [x, y] = [a.limits.length > 0, b.limits.length > 0];
  return x === y ? (a.fetchedAt ?? 0) > (b.fetchedAt ?? 0) : x;
}

/**
 * Merge every machine's last reading into one list of accounts. Machines
 * signed in to the same account report the same numbers, so it shows once,
 * from the newest reading, and is never added up. The user's name for it, its
 * measured size and when it last served a request may come from any of them.
 *
 * An agent that sends no `accounts` cannot say which ones it means: its
 * reading of a provider shows only when no other agent reports that provider.
 */
export function mergeUsage(
  readings: ReadonlyMap<string, UsageFrame>,
): UsageOverview {
  const failures: UsageFailure[] = [];
  const identified = new Set<string>();
  for (const [machineId, frame] of readings) {
    if (frame.error !== undefined)
      failures.push({
        machineId,
        error: frame.error,
        checkedAt: frame.checkedAt,
      });
    for (const { provider } of frame.accounts ?? []) identified.add(provider);
  }
  const groups: Reading[][] = [];
  for (const [machineId, frame] of readings)
    addMachine(
      groups,
      readingsOf(
        machineId,
        frame.accounts ??
          reportedAccounts(frame.reports).filter(
            ({ provider }) => !identified.has(provider),
          ),
      ),
    );

  let newest: UsageOverview["newest"];
  const ids = new Set<string>();
  const accounts = groups.map((group) => {
    const best = group.reduce((a, b) =>
      isBetter(b.account, a.account) ? b : a,
    );
    const { fetchedAt } = best.account;
    if (fetchedAt !== undefined && fetchedAt > (newest?.fetchedAt ?? 0))
      newest = { machineId: best.machineId, fetchedAt };
    // The first machine's id, so it stays when another reading is newer.
    const id = group[0]?.account.id ?? best.account.id;
    const account = { ...best.account, id };
    for (let n = 2; ids.has(account.id); n++) account.id = `${id}-${n}`;
    ids.add(account.id);
    for (const { account: other } of group) {
      account.name ??= other.name;
      // A size counts for the plan it was measured on.
      if (other.plan === account.plan) account.size ??= other.size;
      if ((other.servedAt ?? 0) > (account.servedAt ?? 0))
        account.servedAt = other.servedAt;
    }
    return account;
  });
  return { accounts, ...(newest ? { newest } : {}), failures };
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
