import { expect, test } from "bun:test";
import {
  type AgentDiagnostic,
  formatAgentDiagnostic,
} from "../src/diagnostics";

const NOW = new Date("2026-09-16T12:34:56.789Z");

test("formats an allowlisted timestamped control outcome", () => {
  // Simulate a contaminated object arriving across an untyped runtime boundary.
  const event = {
    event: "control_outcome",
    action: "prompt",
    sessionId: "session-1",
    mode: "steer",
    route: "ipc-prompt-control",
    outcome: "forwarded",
    execution: "unconfirmed",
    prompt: "private prompt body",
    answer: "private answer body",
    token: "secret-token",
    roomLink: "wss://relay.example/r/room#secret",
    url: "wss://relay.example/agent?token=secret-token",
    error: new Error("provider emitted private output"),
  } as unknown as AgentDiagnostic;

  const line = formatAgentDiagnostic(event, NOW);
  expect(JSON.parse(line)).toEqual({
    timestamp: "2026-09-16T12:34:56.789Z",
    level: "info",
    component: "host.control",
    event: "control_outcome",
    action: "prompt",
    sessionId: "session-1",
    mode: "steer",
    route: "ipc-prompt-control",
    outcome: "forwarded",
    execution: "unconfirmed",
  });
  expect(line).not.toContain("private prompt");
  expect(line).not.toContain("private answer");
  expect(line).not.toContain("secret-token");
  expect(line).not.toContain("room#secret");
  expect(line).not.toContain("provider emitted");
});

test("formats rotation failures with a stable code only", () => {
  expect(
    JSON.parse(
      formatAgentDiagnostic(
        { event: "log_rotation_failed", code: "io-failed" },
        NOW,
      ),
    ),
  ).toEqual({
    timestamp: "2026-09-16T12:34:56.789Z",
    level: "warn",
    component: "host.log",
    event: "log_rotation_failed",
    code: "io-failed",
  });
});

test("formats suppressed client rejections as known codes and counts only", () => {
  // Simulate a contaminated object arriving across an untyped runtime boundary.
  const event = {
    event: "client_frame_rejections_suppressed",
    suppressedCount: { malformed: 9_999, replayed: 2, "epoch-e1": 1 },
    epoch: "epoch-e2",
  } as unknown as AgentDiagnostic;

  const line = formatAgentDiagnostic(event, NOW);
  expect(JSON.parse(line)).toEqual({
    timestamp: "2026-09-16T12:34:56.789Z",
    level: "warn",
    component: "host.client",
    event: "client_frame_rejections_suppressed",
    suppressedCount: { malformed: 9_999, replayed: 2 },
  });
});

test("device changes are logged as counts and tags only, a store that cannot be read as a warning", () => {
  // Simulate a contaminated object arriving across an untyped runtime boundary.
  const event = {
    event: "uplink_devices",
    devices: 2,
    added: ["SFhpZZ8SgOe6rOLbDIiQsg"],
    removed: [],
    keys: { tx: "secret-key" },
  } as unknown as AgentDiagnostic;
  const line = formatAgentDiagnostic(event, NOW);
  expect(JSON.parse(line)).toEqual({
    timestamp: "2026-09-16T12:34:56.789Z",
    level: "info",
    component: "host.uplink",
    event: "uplink_devices",
    devices: 2,
    added: ["SFhpZZ8SgOe6rOLbDIiQsg"],
    removed: [],
  });
  expect(line).not.toContain("secret-key");

  expect(
    JSON.parse(
      formatAgentDiagnostic(
        { event: "uplink_devices_failed", code: "load-failed" },
        NOW,
      ),
    ),
  ).toMatchObject({ level: "warn", code: "load-failed" });
  expect(
    JSON.parse(
      formatAgentDiagnostic(
        { event: "uplink_phone_migrated", removed: 1 },
        NOW,
      ),
    ),
  ).toMatchObject({ level: "info", component: "host.uplink", removed: 1 });
});

test("a start failure carries the error's message, one line, with secrets redacted", () => {
  const secret = "Qx7_".repeat(11);
  const line = formatAgentDiagnostic(
    {
      event: "agent_start_failed",
      code: "uplink-start-failed",
      detail: [
        `connect wss://relay.example/agent?token=${secret}&v=2 failed`,
        `room wss://relay.example/r/room1#${secret}`,
        `Authorization: Bearer ${secret}`,
        `secret=hunter2 key ${secret}`,
      ].join("\n"),
    },
    NOW,
  );
  const record = JSON.parse(line);
  expect(record).toMatchObject({
    level: "warn",
    component: "host",
    event: "agent_start_failed",
    code: "uplink-start-failed",
  });
  expect(record.detail).toBe(
    "connect wss://relay.example/agent?token=[redacted]&v=2 failed room wss://relay.example/r/room1#[redacted] Authorization: Bearer [redacted] secret=[redacted] key [redacted]",
  );
  expect(line).not.toContain(secret);
  expect(line).not.toContain("hunter2");
  // A path and an OS error stay readable; a long one is cut.
  const listen = formatAgentDiagnostic(
    {
      event: "agent_start_failed",
      code: "service-start-failed",
      detail: `EACCES: permission denied, listen '/run/user/1000/omp-remote/agent.sock' ${"x ".repeat(400)}`,
    },
    NOW,
  );
  const detail: string = JSON.parse(listen).detail;
  expect(detail).toStartWith(
    "EACCES: permission denied, listen '/run/user/1000/omp-remote/agent.sock'",
  );
  expect(detail.length).toBe(300);
  // No detail, no field.
  expect(
    JSON.parse(
      formatAgentDiagnostic(
        { event: "agent_start_failed", code: "secret-unavailable" },
        NOW,
      ),
    ),
  ).not.toHaveProperty("detail");
});

test("a launched spawn's line names its route, and a VS Code spawn that fell back to the terminal warns with the reason", () => {
  const line = (event: AgentDiagnostic) =>
    JSON.parse(formatAgentDiagnostic(event, NOW));
  const base = {
    timestamp: "2026-09-16T12:34:56.789Z",
    component: "host.control",
    event: "session_spawned",
    machineId: "m1",
    outcome: "launched",
  };
  expect(
    line({
      event: "session_spawned",
      machineId: "m1",
      outcome: "launched",
      route: "vscode-new-window",
    }),
  ).toEqual({ ...base, level: "info", route: "vscode-new-window" });
  expect(
    line({
      event: "session_spawned",
      machineId: "m1",
      outcome: "launched",
      route: "terminal-fallback",
      fallback: "unclaimed",
    }),
  ).toEqual({
    ...base,
    level: "warn",
    route: "terminal-fallback",
    fallback: "unclaimed",
  });
});

test("a skipped Collab frame names its type and field at warn, with nothing in them that could be a secret", () => {
  const secret = "a".repeat(40);
  const line = JSON.parse(
    formatAgentDiagnostic(
      {
        event: "collab_frame_skipped",
        sessionId: "session-1",
        part: "entry",
        type: "custom",
        problem: `data.${secret}`,
      },
      NOW,
    ),
  );
  expect(line).toMatchObject({
    level: "warn",
    component: "host.collab",
    event: "collab_frame_skipped",
    part: "entry",
    type: "custom",
  });
  expect(line.problem).not.toContain(secret);
});
