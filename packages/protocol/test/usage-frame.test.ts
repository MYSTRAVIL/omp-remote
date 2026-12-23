import { expect, test } from "bun:test";
import { z } from "zod";
import { ClientMessage, SealedFrame, UsageFrame } from "../src/frames";

/** `UsageFrame` as phone apps up to 0.5.2 parse it, copied from their source. */
const OldUsageFrame = z.object({
  t: z.literal("usage"),
  checkedAt: z.number(),
  reports: z.array(
    z.object({
      provider: z.string(),
      fetchedAt: z.number(),
      limits: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          usedFraction: z.number(),
          resetsAt: z.number().optional(),
          windowMs: z.number().optional(),
          status: z.string().optional(),
        }),
      ),
    }),
  ),
  error: z.string().optional(),
});

const OLD = {
  t: "usage" as const,
  checkedAt: 5,
  reports: [
    {
      provider: "anthropic",
      fetchedAt: 4,
      limits: [
        { id: "anthropic:7d", label: "Claude 7 Day", usedFraction: 0.4 },
      ],
    },
  ],
};
const ACCOUNT = {
  id: "anthropic:69*",
  provider: "anthropic",
  hint: "fi*",
  plan: "Max 20x",
  fetchedAt: 4,
  limits: [{ id: "anthropic:7d", label: "Week", used: 0.4, windowMs: 6 }],
  resets: [{ count: 1, clears: ["anthropic:7d"], expiresAt: 9 }],
};

test("an app from before accounts reads a new agent's usage frame as it reads an old one", () => {
  expect(OldUsageFrame.parse({ ...OLD, accounts: [ACCOUNT] })).toEqual(OLD);
});

test("the phone takes a usage frame with and without accounts, and drops fields it does not know", () => {
  for (const schema of [ClientMessage, SealedFrame]) {
    expect(schema.parse(OLD)).toEqual(OLD);
    const later = {
      ...OLD,
      accounts: [
        {
          ...ACCOUNT,
          region: "eu",
          limits: ACCOUNT.limits.map((limit) => ({ ...limit, soft: true })),
          resets: ACCOUNT.resets.map((reset) => ({ ...reset, kind: "gift" })),
        },
      ],
    };
    expect(schema.parse(later)).toEqual({ ...OLD, accounts: [ACCOUNT] });
  }
});

test("an account whose used share is out of range is refused", () => {
  const over = { ...ACCOUNT, limits: [{ ...ACCOUNT.limits[0], used: 1.5 }] };
  expect(UsageFrame.safeParse({ ...OLD, accounts: [over] }).success).toBe(
    false,
  );
});
