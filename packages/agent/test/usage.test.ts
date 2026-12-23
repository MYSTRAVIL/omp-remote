import { expect, test } from "bun:test";
import { type Scheduler, UsageFrame } from "@omp-remote/protocol";
import { UsageTracker, parseOmpUsage } from "../src/usage";

/** `omp usage --json --redact` as omp 18 prints it, trimmed to two limits. */
const OMP_OUTPUT = JSON.stringify({
  generatedAt: 1_791_507_141_152,
  reports: [
    {
      provider: "anthropic",
      fetchedAt: 1_791_507_141_133,
      limits: [
        {
          id: "anthropic:5h",
          label: "Claude 5 Hour",
          scope: { provider: "anthropic", windowId: "5h", shared: true },
          window: {
            id: "5h",
            label: "5 Hour",
            durationMs: 18_000_000,
            resetsAt: 1_791_507_600_242,
          },
          amount: { used: 23, limit: 100, usedFraction: 0.23, unit: "percent" },
          status: "ok",
        },
        {
          id: "codex:credits",
          label: "Credits",
          amount: { used: 30, limit: 120 },
        },
        { id: "x:none", label: "No amount", amount: {} },
      ],
      metadata: {
        accountId: "69*",
        email: "my*",
        subscriptionPlan: "Claude Max 20x",
        headersUpdatedAt: 1_791_507_100_000,
      },
    },
  ],
  accountsWithoutUsage: [],
});

test("omp's report keeps each limit's fraction, reset and window, and skips one with no amount", () => {
  expect(parseOmpUsage(OMP_OUTPUT)).toEqual([
    {
      provider: "anthropic",
      fetchedAt: 1_791_507_141_133,
      limits: [
        {
          id: "anthropic:5h",
          label: "Claude 5 Hour",
          usedFraction: 0.23,
          resetsAt: 1_791_507_600_242,
          windowMs: 18_000_000,
          status: "ok",
        },
        { id: "codex:credits", label: "Credits", usedFraction: 0.25 },
      ],
    },
  ]);
});

test("limits of one report that share a label are told apart by their windows (omp pass)", () => {
  const limit = (id: string, window: string, usedFraction: number) => ({
    id: `stencil:${id}`,
    label: "omp pass",
    scope: { provider: "stencil", windowId: id, shared: true },
    window: { id, label: window },
    amount: { used: usedFraction * 100, limit: 100, usedFraction },
    status: "ok",
  });
  const output = JSON.stringify({
    reports: [
      {
        provider: "stencil",
        fetchedAt: 7,
        limits: [limit("5h", "5 Hour", 0.4), limit("7d", "Weekly", 0.1)],
      },
      // A label the report holds once stays as omp wrote it.
      {
        provider: "anthropic",
        fetchedAt: 7,
        limits: [
          {
            id: "anthropic:5h",
            label: "Claude 5 Hour",
            window: { label: "5 Hour" },
            amount: { usedFraction: 0.2 },
          },
        ],
      },
    ],
  });
  expect(
    parseOmpUsage(output).map((report) => report.limits.map((l) => l.label)),
  ).toEqual([["omp pass (5 Hour)", "omp pass (Weekly)"], ["Claude 5 Hour"]]);
});

const manual: Scheduler = {
  setTimer: () => () => {},
  setInterval: () => () => {},
};

test("a failed run keeps the last good reports and says why", async () => {
  const frames: UsageFrame[] = [];
  const outputs: (() => Promise<string>)[] = [
    async () => OMP_OUTPUT,
    async () => {
      throw new Error("omp usage exited with 1");
    },
  ];
  const tracker = new UsageTracker({
    ompBin: "omp",
    publish: (frame) => frames.push(frame),
    scheduler: manual,
    now: () => 5,
    extras: () => ({}),
    run: () => {
      const next = outputs.shift();
      if (next === undefined) throw new Error("unexpected run");
      return next();
    },
  });
  await tracker.refresh();
  await tracker.refresh();
  expect(frames).toHaveLength(2);
  expect(frames[1]).toEqual({
    t: "usage",
    checkedAt: 5,
    reports: frames[0]?.reports ?? [],
    accounts: frames[0]?.accounts ?? [],
    error: "omp usage exited with 1",
  });
  expect(frames[1]?.reports[0]?.limits).toHaveLength(2);
  expect(frames[1]?.accounts?.[0]?.limits).toHaveLength(2);
});

test("a refresh asked for while one runs joins it instead of running omp again", async () => {
  let runs = 0;
  const gate = Promise.withResolvers<string>();
  const frames: UsageFrame[] = [];
  const tracker = new UsageTracker({
    ompBin: "omp",
    publish: (frame) => frames.push(frame),
    scheduler: manual,
    extras: () => ({}),
    run: () => {
      runs += 1;
      return gate.promise;
    },
  });
  const first = tracker.refresh();
  const second = tracker.refresh();
  gate.resolve(OMP_OUTPUT);
  await Promise.all([first, second]);
  expect(runs).toBe(1);
  expect(frames).toHaveLength(1);
});

test("a frame carries each account with the user's name and size for it, never a full email", async () => {
  const frames: UsageFrame[] = [];
  const tracker = new UsageTracker({
    ompBin: "omp",
    publish: (frame) => frames.push(UsageFrame.parse(frame)),
    scheduler: manual,
    extras: () => ({
      names: { "myself@example.com": "work" },
      sizes: { "myself@example.com": { size: 3400, plan: "Max 20x" } },
    }),
    run: async () => OMP_OUTPUT,
  });
  await tracker.refresh();
  expect(frames[0]?.accounts).toEqual([
    {
      id: "anthropic:69*",
      provider: "anthropic",
      name: "work",
      plan: "Max 20x",
      hint: "my*",
      size: 3400,
      fetchedAt: 1_791_507_141_133,
      servedAt: 1_791_507_100_000,
      limits: [
        {
          id: "anthropic:5h",
          label: "5 hours",
          used: 0.23,
          resetsAt: 1_791_507_600_242,
          windowMs: 18_000_000,
        },
        { id: "codex:credits", label: "Credits", used: 0.25 },
      ],
      resets: [],
    },
  ]);
  expect(JSON.stringify(frames)).not.toContain("@");
});

test("the in-use time and a reading outlive a run whose report lost them", async () => {
  const frames: UsageFrame[] = [];
  const empty = JSON.stringify({
    reports: [
      {
        provider: "anthropic",
        fetchedAt: 1_791_507_999_000,
        limits: [],
        metadata: { accountId: "69*", email: "my*" },
      },
    ],
  });
  const outputs = [OMP_OUTPUT, empty];
  const tracker = new UsageTracker({
    ompBin: "omp",
    publish: (frame) => frames.push(frame),
    scheduler: manual,
    extras: () => ({}),
    run: async () => outputs.shift() ?? "",
  });
  await tracker.refresh();
  await tracker.refresh();
  expect(frames[1]?.accounts?.[0]).toMatchObject({
    fetchedAt: 1_791_507_141_133,
    servedAt: 1_791_507_100_000,
    limits: frames[0]?.accounts?.[0]?.limits ?? [],
  });
});
