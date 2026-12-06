import { expect, test } from "bun:test";
import type { Scheduler, UsageFrame } from "@omp-remote/protocol";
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
      metadata: { accountId: "69*", email: "my*" },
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
    error: "omp usage exited with 1",
  });
  expect(frames[1]?.reports[0]?.limits).toHaveLength(2);
});

test("a refresh asked for while one runs joins it instead of running omp again", async () => {
  let runs = 0;
  const gate = Promise.withResolvers<string>();
  const frames: UsageFrame[] = [];
  const tracker = new UsageTracker({
    ompBin: "omp",
    publish: (frame) => frames.push(frame),
    scheduler: manual,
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
