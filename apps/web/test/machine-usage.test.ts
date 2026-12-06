import { expect, test } from "bun:test";
import type { UsageFrame, UsageReport } from "@omp-remote/protocol";
import {
  MACHINE_USAGE_KEY,
  MachineUsage,
  USAGE_STALE_MS,
  mergeUsage,
} from "../src/core/machine-usage";
import { AppStore } from "../src/core/store";

const NOW = 1_791_507_141_000;

function report(
  provider: string,
  fetchedAt: number,
  used: number,
): UsageReport {
  return {
    provider,
    fetchedAt,
    limits: [{ id: `${provider}:5h`, label: "5 Hour", usedFraction: used }],
  };
}

function frame(reports: UsageReport[], error?: string): UsageFrame {
  return {
    t: "usage",
    checkedAt: NOW,
    reports,
    ...(error === undefined ? {} : { error }),
  };
}

test("one account seen from two machines shows once, from the newest reading, never summed", () => {
  const overview = mergeUsage(
    new Map([
      ["desk", frame([report("anthropic", NOW - 60_000, 0.4)])],
      ["laptop", frame([report("anthropic", NOW - 1_000, 0.42)])],
    ]),
    NOW,
  );
  expect(overview.accounts).toHaveLength(1);
  expect(overview.accounts[0]).toMatchObject({
    key: "anthropic",
    name: "Claude",
    machineId: "laptop",
    stale: false,
  });
  expect(overview.accounts[0]?.limits[0]?.usedFraction).toBe(0.42);
});

test("a second account of one provider on a machine is listed apart, and an old reading is stale", () => {
  const overview = mergeUsage(
    new Map([
      [
        "desk",
        frame([
          report("anthropic", NOW, 0.1),
          report("anthropic", NOW - USAGE_STALE_MS - 1, 0.9),
          report("openai-codex", NOW, 0.3),
        ]),
      ],
    ]),
    NOW,
  );
  expect(overview.accounts.map((a) => [a.key, a.name, a.stale])).toEqual([
    ["anthropic", "Claude", false],
    ["anthropic#2", "Claude 2", true],
    ["openai-codex", "Codex", false],
  ]);
});

test("a failed check is reported with its machine while its last reading still shows", () => {
  const overview = mergeUsage(
    new Map([
      [
        "desk",
        frame([report("anthropic", NOW, 0.5)], "omp usage exited with 1"),
      ],
    ]),
    NOW,
  );
  expect(overview.accounts).toHaveLength(1);
  expect(overview.failures).toEqual([
    { machineId: "desk", error: "omp usage exited with 1", checkedAt: NOW },
  ]);
});

test("the store keeps each machine's usage frame on the device and forgets a forgotten machine", () => {
  const saved = new Map<string, string>();
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value);
    },
  };
  const store = new AppStore(
    () => NOW,
    undefined,
    undefined,
    undefined,
    new MachineUsage(storage),
  );
  store.applyFrame("desk", frame([report("anthropic", NOW, 0.25)]));
  expect(accounts(store).map((a) => a.machineId)).toEqual(["desk"]);

  // A reload paints the last reading before the machine answers.
  const reloaded = new AppStore(
    () => NOW,
    undefined,
    undefined,
    undefined,
    new MachineUsage(storage),
  );
  expect(accounts(reloaded)).toHaveLength(1);

  reloaded.forgetMachine("desk");
  expect(accounts(reloaded)).toEqual([]);
  expect(JSON.parse(saved.get(MACHINE_USAGE_KEY) ?? "null")).toEqual({});
});

/** The accounts the store's usage shows; none while it is pending. */
function accounts(store: AppStore) {
  const usage = store.usage();
  return usage.state === "ready" ? usage.value.accounts : [];
}
