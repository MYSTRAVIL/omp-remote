import { afterEach, expect, setSystemTime, test } from "bun:test";
import { type MsgFrame, withAttachedFiles } from "@omp-remote/protocol";
import { PromptTracker } from "../src/prompt-tracker";

const HOUR = 60 * 60 * 1000;

afterEach(() => {
  setSystemTime();
});

function userMsg(clientId: string, text: string): MsgFrame {
  return {
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId: `u-${clientId}`,
    role: "user",
    text,
    clientId,
  };
}

test("a prompt handed over is queued until omp takes it in, then a repeat gets its echo", () => {
  const tracker = new PromptTracker();
  expect(tracker.repeat("s1", "c1")).toBeUndefined();
  tracker.delivered("s1", "c1", "go");
  expect(tracker.repeat("s1", "c1")).toEqual({ kind: "queued" });
  expect(tracker.repeat("s2", "c1")).toBeUndefined();
  expect(tracker.queued()).toEqual(["c1"]);

  // omp's user message with the same words names it, oldest first.
  expect(tracker.claim("s1", "go")).toBe("c1");
  expect(tracker.claim("s1", "go")).toBeUndefined();
  expect(tracker.repeat("s1", "c1")).toEqual({
    kind: "taken",
    echo: undefined,
  });
  const echo = userMsg("c1", "go");
  tracker.echoed(echo);
  expect(tracker.repeat("s1", "c1")).toEqual({ kind: "taken", echo });
  expect(tracker.queued()).toEqual([]);
});

test("a repeat is held back for an hour from the hand-over, then goes through", () => {
  setSystemTime(1_000);
  const tracker = new PromptTracker();
  tracker.delivered("s1", "taken", "first");
  tracker.delivered("s1", "waiting", "second");
  tracker.claim("s1", "first");

  setSystemTime(1_000 + HOUR);
  expect(tracker.repeat("s1", "taken")).toEqual({
    kind: "taken",
    echo: undefined,
  });
  expect(tracker.repeat("s1", "waiting")).toEqual({ kind: "queued" });

  setSystemTime(1_000 + HOUR + 1);
  expect(tracker.repeat("s1", "taken")).toBeUndefined();
  expect(tracker.repeat("s1", "waiting")).toBeUndefined();
  // One omp has not taken in stays listed as queued: omp may still take it.
  expect(tracker.queued()).toEqual(["waiting"]);
});

test("a session's record keeps the newest 256 prompts", () => {
  const tracker = new PromptTracker();
  for (let i = 0; i <= 256; i++) tracker.delivered("s1", `c${i}`, `p${i}`);
  expect(tracker.repeat("s1", "c0")).toBeUndefined();
  expect(tracker.repeat("s1", "c1")).toEqual({ kind: "queued" });
  expect(tracker.repeat("s1", "c256")).toEqual({ kind: "queued" });
  expect(tracker.queued()).toHaveLength(256);
  // Another session keeps its own record.
  tracker.delivered("s2", "other", "x");
  expect(tracker.repeat("s2", "other")).toEqual({ kind: "queued" });
  expect(tracker.repeat("s1", "c1")).toEqual({ kind: "queued" });
});

test("a dropped session forgets the prompts omp had not taken in and keeps the ones it took", () => {
  const tracker = new PromptTracker();
  tracker.delivered("s1", "taken", "first");
  tracker.delivered("s1", "waiting", "second");
  tracker.delivered("s2", "elsewhere", "third");
  tracker.claim("s1", "first");

  tracker.drop("s1");
  expect(tracker.repeat("s1", "waiting")).toBeUndefined();
  expect(tracker.repeat("s1", "taken")).toEqual({
    kind: "taken",
    echo: undefined,
  });
  expect(tracker.repeat("s2", "elsewhere")).toEqual({ kind: "queued" });
  expect(tracker.queued()).toEqual(["elsewhere"]);
  // A resend after the drop is handed over again and waits once more.
  tracker.delivered("s1", "waiting", "second");
  expect(tracker.repeat("s1", "waiting")).toEqual({ kind: "queued" });
});

test("a refused prompt is forgotten, so its resend goes through", () => {
  const tracker = new PromptTracker();
  tracker.delivered("s1", "c1", "go");
  tracker.refused("s1", "c1");
  expect(tracker.repeat("s1", "c1")).toBeUndefined();
  expect(tracker.queued()).toEqual([]);
});

test("a prompt command is named only by the text its bridge reported it expanded to, a skill by its typed text", () => {
  const tracker = new PromptTracker();
  tracker.delivered("s1", "review", "/review src/upload.ts", true);
  tracker.delivered("s1", "fix", "/fix 12", true);
  tracker.delivered("s1", "skill", "/skill:demo be brief", true);
  tracker.expanded("s1", "review", "Review src/upload.ts for bugs.");
  tracker.expanded("s1", "fix", "Fix issue 12 now.");

  // A message typed at the desk while the commands wait names none of them.
  expect(tracker.claim("s1", "what is taking so long?")).toBeUndefined();
  // The fix was sent as a steer: its message overtakes the review's.
  expect(
    tracker.claim(
      "s1",
      // The bridge's note for an attached file is not the command's text.
      withAttachedFiles("Fix issue 12 now.", [
        {
          kind: "file",
          path: "/tmp/omp-remote-uploads/s1/a-log.txt",
          mimeType: "text/plain",
          size: 12,
        },
      ]),
    ),
  ).toBe("fix");
  expect(tracker.claim("s1", "Review src/upload.ts for bugs.")).toBe("review");
  // A skill's message keeps what the user typed.
  expect(tracker.claim("s1", "/skill:demo be brief")).toBe("skill");
  expect(tracker.queued()).toEqual([]);
});

test("a command omp never takes in is forgotten an hour after the hand-over, a plain prompt stays queued", () => {
  setSystemTime(1_000);
  const tracker = new PromptTracker();
  tracker.delivered("s1", "fix", "/fix 12", true);
  tracker.expanded("s1", "fix", "Fix issue 12 now.");
  tracker.delivered("s1", "plain", "go");

  setSystemTime(1_000 + HOUR);
  expect(tracker.queued()).toEqual(["fix", "plain"]);

  // Withdrawn at the desk, it never became a message.
  setSystemTime(1_000 + HOUR + 1);
  expect(tracker.queued()).toEqual(["plain"]);
  expect(tracker.repeat("s1", "fix")).toBeUndefined();
  // Its text, typed at the desk later, names nothing.
  expect(tracker.claim("s1", "Fix issue 12 now.")).toBeUndefined();
});
