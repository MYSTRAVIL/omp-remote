import { expect, test } from "bun:test";
import type { AccountFact } from "@mystravil/omp-usage";
import type { UsageFrame, UsageReport } from "@omp-remote/protocol";
import {
  MACHINE_USAGE_KEY,
  MachineUsage,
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

/** A frame of an agent from before `accounts`. */
function oldFrame(reports: UsageReport[], error?: string): UsageFrame {
  return {
    t: "usage",
    checkedAt: NOW,
    reports,
    ...(error === undefined ? {} : { error }),
  };
}

/** A Claude account as omp's redacted output gives it. */
function account(overrides: Partial<AccountFact> = {}): AccountFact {
  return {
    id: "anthropic:69*",
    provider: "anthropic",
    plan: "Max 20x",
    hint: "fi*",
    fetchedAt: NOW,
    limits: [{ id: "anthropic:7d", label: "Week", used: 0.4 }],
    resets: [],
    ...overrides,
  };
}

function frame(...accounts: AccountFact[]): UsageFrame {
  return { t: "usage", checkedAt: NOW, reports: [], accounts };
}

const used = (value: number): Pick<AccountFact, "limits"> => ({
  limits: [{ id: "anthropic:7d", label: "Week", used: value }],
});

/** The merged accounts as `[id, used share]`. */
const shown = (machines: Record<string, UsageFrame>) =>
  mergeUsage(new Map(Object.entries(machines))).accounts.map((a) => [
    a.id,
    a.limits[0]?.used,
  ]);

test("one account on two machines shows once: the newest reading, the name and size of whoever knows them, the latest use", () => {
  const overview = mergeUsage(
    new Map([
      [
        "desk",
        frame(
          account({
            ...used(0.4),
            fetchedAt: NOW - 60_000,
            servedAt: NOW - 5_000,
            name: "first",
            size: 3400,
          }),
        ),
      ],
      ["laptop", frame(account({ ...used(0.42), servedAt: NOW - 90_000 }))],
    ]),
  );
  expect(overview.accounts).toEqual([
    account({
      ...used(0.42),
      servedAt: NOW - 5_000,
      name: "first",
      size: 3400,
    }),
  ]);
  expect(overview.newest).toEqual({ machineId: "laptop", fetchedAt: NOW });
});

test("a size measured on the plan the account had before does not count for the new one", () => {
  const { accounts } = mergeUsage(
    new Map([
      ["desk", frame(account({ plan: "Pro", size: 300, fetchedAt: 1 }))],
      ["laptop", frame(account())],
    ]),
  );
  expect(accounts).toEqual([account()]);
});

test("a machine whose fetch gave no limits does not hide another's reading of the account", () => {
  expect(
    shown({
      desk: frame(account({ fetchedAt: NOW - 60_000 })),
      laptop: frame(account({ limits: [] })),
    }),
  ).toEqual([["anthropic:69*", 0.4]]);
});

test("two machines on different accounts of one provider show both", () => {
  expect(
    shown({
      desk: frame(account(used(0.1))),
      laptop: frame(
        account({ ...used(0.2), id: "anthropic:b2*", hint: "se*" }),
      ),
    }),
  ).toEqual([
    ["anthropic:69*", 0.1],
    ["anthropic:b2*", 0.2],
  ]);
});

test("different accounts whose short masks are equal stay apart by their emails, each under its own id", () => {
  expect(
    shown({
      desk: frame(account(used(0.1))),
      laptop: frame(account({ ...used(0.2), hint: "se*" })),
    }),
  ).toEqual([
    ["anthropic:69*", 0.1],
    ["anthropic:69*-2", 0.2],
  ]);
});

test("an account under a short and a longer mask is one, whichever machine comes first", () => {
  // The desk has two accounts whose ids start alike, so omp shows more of each.
  const desk = frame(
    account({ ...used(0.1), id: "anthropic:69*9*", hint: "fi*" }),
    account({ ...used(0.2), id: "anthropic:69*7*", hint: "se*" }),
  );
  const laptop = frame(
    account({ ...used(0.3), hint: "se*", fetchedAt: NOW + 1 }),
  );
  expect(shown({ desk, laptop })).toEqual([
    ["anthropic:69*9*", 0.1],
    ["anthropic:69*7*", 0.3],
  ]);
  expect(shown({ laptop, desk })).toEqual([
    ["anthropic:69*", 0.3],
    ["anthropic:69*9*", 0.1],
  ]);
});

test("the plan tells a longer mask's accounts apart when the emails start alike too", () => {
  const desk = frame(
    account({ ...used(0.1), id: "anthropic:69*9*", plan: "Pro" }),
    account({ ...used(0.2), id: "anthropic:69*7*" }),
  );
  expect(
    shown({
      desk,
      laptop: frame(account({ ...used(0.3), fetchedAt: NOW + 1 })),
    }),
  ).toEqual([
    ["anthropic:69*9*", 0.1],
    ["anthropic:69*7*", 0.3],
  ]);
});

test("a mask that fits two accounts of another machine joins neither, and two of one machine never merge", () => {
  const desk = frame(
    account({ ...used(0.1), id: "anthropic:69*9*" }),
    account({ ...used(0.2), id: "anthropic:69*7*" }),
  );
  expect(shown({ desk })).toHaveLength(2);
  expect(shown({ desk, laptop: frame(account(used(0.3))) })).toEqual([
    ["anthropic:69*9*", 0.1],
    ["anthropic:69*7*", 0.2],
    ["anthropic:69*", 0.3],
  ]);
});

test("an id that only counts within its machine is no identity: such accounts go by their place", () => {
  const pass = (id: string, value: number, fetchedAt: number): AccountFact => ({
    id,
    provider: "stencil",
    fetchedAt,
    ...used(value),
    resets: [],
  });
  expect(
    shown({
      desk: frame(pass("stencil:7", 0.1, NOW), pass("stencil:9", 0.2, NOW)),
      laptop: frame(pass("stencil:3", 0.3, NOW + 1)),
    }),
  ).toEqual([
    ["stencil:1", 0.3],
    ["stencil:2", 0.2],
  ]);
});

test("agents that send only reports: one account per place and provider, from the newest reading", () => {
  const overview = mergeUsage(
    new Map([
      [
        "desk",
        oldFrame([
          report("anthropic", NOW - 60_000, 0.4),
          report("anthropic", NOW, 0.9),
        ]),
      ],
      ["laptop", oldFrame([report("anthropic", NOW - 1_000, 0.42)])],
    ]),
  );
  expect(overview.accounts).toEqual([
    {
      id: "anthropic:1",
      provider: "anthropic",
      fetchedAt: NOW - 1_000,
      limits: [{ id: "anthropic:5h", label: "5 Hour", used: 0.42 }],
      resets: [],
    },
    {
      id: "anthropic:2",
      provider: "anthropic",
      fetchedAt: NOW,
      limits: [{ id: "anthropic:5h", label: "5 Hour", used: 0.9 }],
      resets: [],
    },
  ]);
});

test("an old report over its cap reads as full and used up", () => {
  const [old] = mergeUsage(
    new Map([
      [
        "desk",
        oldFrame([
          {
            provider: "anthropic",
            fetchedAt: NOW,
            limits: [
              {
                id: "a",
                label: "5 Hour",
                usedFraction: 1.2,
                status: "exhausted",
                windowMs: 5,
                resetsAt: NOW,
              },
            ],
          },
        ]),
      ],
    ]),
  ).accounts;
  expect(old?.limits).toEqual([
    {
      id: "a",
      label: "5 Hour",
      used: 1,
      exhausted: true,
      windowMs: 5,
      resetsAt: NOW,
    },
  ]);
});

test("an identified account replaces an old agent's of the same provider, even a newer one; other providers stay", () => {
  expect(
    shown({
      old: oldFrame([
        report("anthropic", NOW + 1, 0.9),
        report("openai-codex", NOW, 0.3),
      ]),
      desk: frame(account(used(0.1))),
    }),
  ).toEqual([
    ["openai-codex:1", 0.3],
    ["anthropic:69*", 0.1],
  ]);
});

test("a failed check is reported with its machine while its last reading still shows", () => {
  const overview = mergeUsage(
    new Map([
      [
        "desk",
        oldFrame([report("anthropic", NOW, 0.5)], "omp usage exited with 1"),
      ],
    ]),
  );
  expect(overview.accounts).toHaveLength(1);
  expect(overview.failures).toEqual([
    { machineId: "desk", error: "omp usage exited with 1", checkedAt: NOW },
  ]);
});

/** Device storage, and what it holds. */
function memoryStorage() {
  const saved = new Map<string, string>();
  return {
    saved,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value);
    },
  };
}

const storeOn = (storage: ReturnType<typeof memoryStorage>) =>
  new AppStore(
    () => NOW,
    undefined,
    undefined,
    undefined,
    new MachineUsage(storage),
  );

test("the store keeps each machine's usage frame on the device and forgets a forgotten machine", () => {
  const storage = memoryStorage();
  const store = storeOn(storage);
  store.applyFrame("desk", frame(account()));
  expect(accounts(store)).toEqual([account()]);

  // A reload paints the last reading before the machine answers.
  const reloaded = storeOn(storage);
  expect(accounts(reloaded)).toEqual([account()]);

  reloaded.forgetMachine("desk");
  expect(accounts(reloaded)).toEqual([]);
  expect(JSON.parse(storage.saved.get(MACHINE_USAGE_KEY) ?? "null")).toEqual(
    {},
  );
});

test("readings an earlier app stored still show; ones it cannot read are dropped", () => {
  const storage = memoryStorage();
  storage.saved.set(
    MACHINE_USAGE_KEY,
    JSON.stringify({ desk: oldFrame([report("anthropic", NOW, 0.25)]) }),
  );
  expect(accounts(storeOn(storage)).map((a) => a.limits[0]?.used)).toEqual([
    0.25,
  ]);

  for (const unreadable of [
    '{"desk":{"t":"usage","accounts":[{"id":1}]}}',
    '{"desk":[]}',
    "{not json",
  ]) {
    storage.saved.set(MACHINE_USAGE_KEY, unreadable);
    const store = storeOn(storage);
    expect(accounts(store)).toEqual([]);
    store.applyFrame("desk", frame(account()));
    expect(accounts(store)).toHaveLength(1);
  }
});

/** The accounts the store's usage shows; none while it is pending. */
function accounts(store: AppStore) {
  const usage = store.usage();
  return usage.state === "ready" ? usage.value.accounts : [];
}
