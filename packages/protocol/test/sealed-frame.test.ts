import { expect, test } from "bun:test";
import type { SealedFrame as SealedFrameType } from "../src/frames";
import {
  AnyFrame,
  AwayPolicyFrame,
  ClientMessage,
  ControlAckFrame,
  ControlFrame,
  DownlinkFrame,
  HistoryFrame,
  PROJECT_ICON_MAX_BYTES,
  ProjectIconsFrame,
  SealedFrame,
  SessionsFrame,
  SpawnErrorFrame,
  SpawnFrame,
  ToolOutputErrorFrame,
  ToolOutputFrame,
  TranscriptPageFrame,
  TranscriptTrimmedFrame,
  UplinkFrame,
  UsageFrame,
  isDownlinkFrame,
} from "../src/frames";

test("no frame tag is shared across directions, so isDownlinkFrame is sound", () => {
  const tags = (u: typeof UplinkFrame | typeof DownlinkFrame): string[] =>
    u.options.map((o) => o.shape.t.value);
  const down = tags(DownlinkFrame);
  const agentToPhone = [
    SessionsFrame.shape.t.value,
    HistoryFrame.shape.t.value,
    UsageFrame.shape.t.value,
    AwayPolicyFrame.shape.t.value,
    ProjectIconsFrame.shape.t.value,
    ToolOutputFrame.shape.t.value,
    ToolOutputErrorFrame.shape.t.value,
    TranscriptTrimmedFrame.shape.t.value,
    TranscriptPageFrame.shape.t.value,
    SpawnErrorFrame.shape.t.value,
    ControlAckFrame.shape.t.value,
    ...tags(UplinkFrame),
  ];
  expect(agentToPhone.filter((t) => down.includes(t))).toEqual([]);
  expect(isDownlinkFrame({ t: "sync" })).toBe(true);
  expect(isDownlinkFrame({ t: "sessions", sessions: [] })).toBe(false);
  expect(isDownlinkFrame({ t: "history", cwd: "/x", entries: [] })).toBe(false);
  expect(isDownlinkFrame({ t: "historyRequest", cwd: "/x" })).toBe(true);
});

test("awayPolicy is an agent frame the sealed channel and a client carry, never a command", () => {
  const frame = { t: "awayPolicy", awaySec: 600 } as const;
  expect(ClientMessage.safeParse(frame).success).toBe(true);
  expect(SealedFrame.safeParse(frame).success).toBe(true);
  expect(isDownlinkFrame(frame)).toBe(false);
  expect(UplinkFrame.safeParse(frame).success).toBe(false);
  expect(
    AwayPolicyFrame.safeParse({ t: "awayPolicy", awaySec: -1 }).success,
  ).toBe(false);
  expect(
    AwayPolicyFrame.safeParse({ t: "awayPolicy", awaySec: 86_401 }).success,
  ).toBe(false);
});

test("projectIcons is an agent frame a device and the sealed channel carry, holding whole base64 up to the cap", () => {
  const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const frame: ProjectIconsFrame = {
    t: "projectIcons",
    projects: [
      {
        root: "C:\\code\\omp-remote",
        name: "omp-remote",
        icon: { type: "image/svg+xml", data: svg },
      },
      { root: "/home/u/plain", name: "plain" },
    ],
  };
  expect(ClientMessage.safeParse(frame).success).toBe(true);
  expect(SealedFrame.safeParse(frame).success).toBe(true);
  expect(isDownlinkFrame(frame)).toBe(false);
  // Never on the bridge's loopback: no bridge decoder ever sees it.
  expect(UplinkFrame.safeParse(frame).success).toBe(false);
  expect(AnyFrame.safeParse(frame).success).toBe(false);

  const icon = (type: string, data: string) =>
    ProjectIconsFrame.safeParse({
      t: "projectIcons",
      projects: [{ root: "/r", name: "r", icon: { type, data } }],
    }).success;
  const cap = "A".repeat(Math.ceil(PROJECT_ICON_MAX_BYTES / 3) * 4);
  expect(icon("image/png", cap)).toBe(true);
  expect(icon("image/png", `${cap}AAAA`)).toBe(false);
  expect(icon("image/png", "")).toBe(false);
  // Not whole base64: a quote or a cut group could break out of a CSS url().
  expect(icon("image/png", 'QUJD")')).toBe(false);
  expect(icon("image/png", "QUJ")).toBe(false);
  expect(icon("image/gif", svg)).toBe(false);
  expect(
    ProjectIconsFrame.safeParse({
      t: "projectIcons",
      projects: [{ root: "", name: "r" }],
    }).success,
  ).toBe(false);
});

test("every control frame may carry the phone's id, and only the sealed channel carries its ack", () => {
  const controls: ControlFrame[] = [
    { t: "interrupt", sessionId: "s1" },
    { t: "serviceTier", sessionId: "s1", enabled: true },
    { t: "setModel", sessionId: "s1", model: "m" },
    { t: "setThinkingLevel", sessionId: "s1", level: "high" },
    { t: "compact", sessionId: "s1" },
    { t: "closeSession", sessionId: "s1" },
    {
      t: "interactionReply",
      sessionId: "s1",
      id: "q1",
      response: { kind: "approval", decision: "deny" },
    },
    {
      t: "spawn",
      machineId: "m1",
      cwd: "/x/p",
      approvalMode: "write",
      spawnId: "n1",
    },
    { t: "prompt", sessionId: "s1", text: "hi", mode: "steer" },
    {
      t: "setMode",
      sessionId: "s1",
      request: { mode: "goal", action: "enter", objective: "ship it" },
    },
    { t: "renameSession", sessionId: "s1", name: "Release prep" },
    { t: "cancelJob", sessionId: "s1", jobId: "job-1" },
    {
      t: "rewindTo",
      sessionId: "s1",
      target: { entry: "e1" },
      summarize: true,
      stop: true,
    },
    { t: "rewindCancel", sessionId: "s1" },
    {
      t: "agentChat",
      sessionId: "s1",
      agentId: "0-Scout",
      text: "Check the tail too.",
    },
  ];
  for (const frame of controls)
    expect(ControlFrame.parse({ ...frame, clientId: "c1" })).toEqual({
      ...frame,
      clientId: "c1",
    });
  // Every ControlFrame variant is covered above.
  expect(new Set(controls.map((frame) => frame.t))).toEqual(
    new Set(ControlFrame.options.map((o) => o.shape.t.value)),
  );

  const ack = { t: "controlAck", clientId: "c1" };
  expect(SealedFrame.safeParse(ack).success).toBe(true);
  expect(ClientMessage.safeParse(ack).success).toBe(true);
  // Never on the bridge IPC, whose older decoders drop a socket on it.
  expect(AnyFrame.safeParse(ack).success).toBe(false);
  expect(isDownlinkFrame({ t: "controlAck", clientId: "c1" })).toBe(false);
  expect(
    SealedFrame.safeParse({ t: "replayStart", controlAcks: true }).success,
  ).toBe(true);
});

test("a history request or answer without a cwd is the all-projects form, and an entry may name its folder", () => {
  expect(isDownlinkFrame({ t: "historyRequest" })).toBe(true);
  const entry = {
    sessionId: "0f1e2d3c-4b5a",
    cwd: "/x/p",
    startedAt: 1,
    lastActiveAt: 2,
  };
  expect(
    HistoryFrame.safeParse({ t: "history", entries: [entry] }).success,
  ).toBe(true);
  expect(
    SessionsFrame.safeParse({
      t: "sessions",
      sessions: [],
      historyAllProjects: true,
    }).success,
  ).toBe(true);
});

test("a resume id admits only a session-store id, since it reaches a command line", () => {
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
    spawnId: "n1",
  };
  expect(
    SpawnFrame.safeParse({
      ...spawn,
      resume: "01a0d1e9-4d45-73ae-88a8-9cebec95ea51",
    }).success,
  ).toBe(true);
  for (const resume of ["", "abc", "01a0d1e9 & calc", "../../etc", "-rf"])
    expect(SpawnFrame.safeParse({ ...spawn, resume }).success).toBe(false);
});

test("a held resume: the phone may ask for a fork, and the host's refusal reaches only the phone", () => {
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
    spawnId: "n1",
    resume: "01a0d1e9-4d45-73ae-88a8-9cebec95ea51",
  } as const;
  expect(SpawnFrame.parse({ ...spawn, fork: true })).toEqual({
    ...spawn,
    fork: true,
  });
  expect(SpawnFrame.safeParse({ ...spawn, fork: false }).success).toBe(false);
  // An older phone sends no flag.
  expect(SpawnFrame.parse(spawn).fork).toBeUndefined();
  for (const code of ["resume-live", "resume-held"]) {
    const refused = { t: "spawnError", spawnId: "n1", code };
    expect(SealedFrame.safeParse(refused).success).toBe(true);
    expect(ClientMessage.safeParse(refused).success).toBe(true);
    expect(AnyFrame.safeParse(refused).success).toBe(false);
  }
  expect(
    SpawnErrorFrame.safeParse({ t: "spawnError", spawnId: "n1", code: "x" })
      .success,
  ).toBe(false);
});

test("the sealed channel contract carries snapshots, uplink, and downlink frames", () => {
  const frames: SealedFrameType[] = [
    {
      t: "sessions",
      sessions: [
        {
          id: "s1",
          cwd: "/x/p",
          project: "p",
          model: "m",
          title: "T",
          pid: 3,
          startedAt: 0,
        },
      ],
    },
    {
      t: "msg",
      sessionId: "s1",
      phase: "update",
      msgId: "m1",
      role: "assistant",
      text: "hi",
    },
    {
      t: "tool",
      sessionId: "s1",
      phase: "start",
      callId: "c1",
      name: "read",
      status: "running",
      preview: "",
    },
    {
      t: "state",
      sessionId: "s1",
      model: "m",
      contextPct: 1,
      streaming: true,
      title: "T",
    },
    { t: "prompt", sessionId: "s1", text: "go", mode: "steer" },
    { t: "interrupt", sessionId: "s1" },
    {
      t: "spawn",
      machineId: "m1",
      cwd: "/x/p",
      model: "opus",
      approvalMode: "yolo",
      spawnId: "spawn-nonce-1",
    },
    {
      t: "spawn",
      machineId: "m1",
      cwd: "/x/p",
      approvalMode: "write",
      spawnId: "spawn-nonce-2",
    },
    { t: "sync" },
    { t: "attention", sessionId: "s1", reason: "idle" },
    { t: "attention", sessionId: "s1", reason: "approval" },
    {
      t: "controlError",
      sessionId: "s1",
      action: "prompt",
      code: "prompt-control-unavailable",
      message:
        "Queue and Steer are unavailable until this OMP session loads the remote bridge.",
    },
  ];
  for (const f of frames) {
    const parsed = SealedFrame.safeParse(f);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual(f);
  }
});

test("spawn is a control frame; sync is not", () => {
  const spawn = {
    t: "spawn" as const,
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "yolo" as const,
    spawnId: "spawn-nonce-3",
  };
  expect(ControlFrame.safeParse(spawn).success).toBe(true);
  expect(ControlFrame.safeParse({ t: "sync" }).success).toBe(false);
});

test("an unknown approval mode is rejected", () => {
  const bad = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "nuke",
    spawnId: "spawn-nonce-4",
  };
  expect(SpawnFrame.safeParse(bad).success).toBe(false);
});

test("spawn thinkingLevel admits only omp's levels, since it reaches a command line", () => {
  const spawn = {
    t: "spawn",
    machineId: "m1",
    cwd: "/x/p",
    approvalMode: "write",
    spawnId: "spawn-nonce-5",
  };
  expect(
    SpawnFrame.safeParse({ ...spawn, thinkingLevel: "xhigh" }).success,
  ).toBe(true);
  expect(
    SpawnFrame.safeParse({ ...spawn, thinkingLevel: "high & calc" }).success,
  ).toBe(false);
});

test("an attention frame is a uplink/client/sealed member but not a control frame", () => {
  const attn = {
    t: "attention" as const,
    sessionId: "s1",
    reason: "idle" as const,
  };
  expect(SealedFrame.safeParse(attn).success).toBe(true);
  expect(UplinkFrame.safeParse(attn).success).toBe(true);
  expect(ClientMessage.safeParse(attn).success).toBe(true);
  expect(ControlFrame.safeParse(attn).success).toBe(false);
});

test("a prompt-control error is visible but never a control frame", () => {
  const error = {
    t: "controlError" as const,
    sessionId: "s1",
    action: "prompt" as const,
    code: "prompt-control-unavailable" as const,
    message:
      "Queue and Steer are unavailable until this OMP session loads the remote bridge.",
  };
  expect(SealedFrame.safeParse(error).success).toBe(true);
  expect(UplinkFrame.safeParse(error).success).toBe(true);
  expect(ClientMessage.safeParse(error).success).toBe(true);
  expect(ControlFrame.safeParse(error).success).toBe(false);
});

test("prompt-control readiness and where a branch ends are local IPC only", () => {
  const ready = {
    t: "promptControlReady",
    sessionId: "s1",
    accepts: ["branchLeaf"],
  };
  const leaf = {
    t: "branchLeaf",
    sessionId: "s1",
    newest: ["e2"],
    leaf: ["e1", null],
  };
  for (const frame of [ready, leaf]) {
    expect(AnyFrame.parse(frame)).toMatchObject(frame);
    expect(SealedFrame.safeParse(frame).success).toBe(false);
  }
});

test("an unknown attention reason is rejected", () => {
  expect(
    UplinkFrame.safeParse({ t: "attention", sessionId: "s1", reason: "poke" })
      .success,
  ).toBe(false);
});

test("full tool output: a fetch is a read, its answer reaches only the phone, and truncated is optional", () => {
  const fetch = { t: "toolOutputFetch", sessionId: "s", callId: "c" };
  expect(DownlinkFrame.safeParse(fetch).success).toBe(true);
  expect(SealedFrame.safeParse(fetch).success).toBe(true);
  expect(ControlFrame.safeParse(fetch).success).toBe(false);
  expect(
    isDownlinkFrame({ t: "toolOutputFetch", sessionId: "s", callId: "c" }),
  ).toBe(true);

  // Agent → phone only: never on the bridge's IPC wire.
  const chunk = {
    t: "toolOutput",
    sessionId: "s",
    callId: "c",
    index: 0,
    count: 1,
    text: "all",
  };
  const expired = {
    t: "toolOutputError",
    sessionId: "s",
    callId: "c",
    code: "expired",
  };
  for (const frame of [chunk, expired]) {
    expect(SealedFrame.safeParse(frame).success).toBe(true);
    expect(ClientMessage.safeParse(frame).success).toBe(true);
    expect(AnyFrame.safeParse(frame).success).toBe(false);
  }
  expect(ToolOutputFrame.safeParse({ ...chunk, count: 0 }).success).toBe(false);

  // An older host's end frame, without the flag, still parses; a new one keeps it.
  const end = {
    t: "tool",
    sessionId: "s",
    phase: "end",
    callId: "c",
    name: "bash",
    status: "done",
    preview: "head",
  } as const;
  expect(UplinkFrame.parse(end)).toEqual(end);
  expect(UplinkFrame.parse({ ...end, truncated: true })).toEqual({
    ...end,
    truncated: true,
  });
  expect(UplinkFrame.safeParse({ ...end, truncated: false }).success).toBe(
    false,
  );
});

test("transcript paging: a fetch is a read, its marker and answer reach only the phone", () => {
  const fetch = { t: "transcriptFetch", sessionId: "s", before: "m:a" };
  expect(DownlinkFrame.safeParse(fetch).success).toBe(true);
  expect(SealedFrame.safeParse(fetch).success).toBe(true);
  expect(ControlFrame.safeParse(fetch).success).toBe(false);
  expect(
    isDownlinkFrame({ t: "transcriptFetch", sessionId: "s", before: "m:a" }),
  ).toBe(true);

  const trimmed = {
    t: "transcriptTrimmed",
    sessionId: "s",
    older: 3,
    oldest: "m:a",
  };
  const page = {
    t: "transcriptPage",
    sessionId: "s",
    before: "m:b",
    frames: [
      {
        t: "msg",
        sessionId: "s",
        phase: "end",
        msgId: "a",
        role: "user",
        text: "hi",
      },
    ],
    older: 0,
  };
  for (const frame of [trimmed, page]) {
    expect(SealedFrame.safeParse(frame).success).toBe(true);
    expect(ClientMessage.safeParse(frame).success).toBe(true);
    expect(AnyFrame.safeParse(frame).success).toBe(false);
  }
  // A trim always leaves something out; a page never carries a bridge-only frame.
  expect(
    TranscriptTrimmedFrame.safeParse({ ...trimmed, older: 0 }).success,
  ).toBe(false);
  expect(
    TranscriptPageFrame.safeParse({
      ...page,
      frames: [
        { t: "state", sessionId: "s", model: "m", streaming: false, title: "" },
      ],
    }).success,
  ).toBe(false);
});

test("an embed: its fetch is a read, and its answers reach only the phone", () => {
  const of = { sessionId: "s", msgId: "m", src: "clip.mp4#t=3", part: 0 };
  const fetch = { t: "embedFetch", ...of, offset: 0 };
  expect(DownlinkFrame.safeParse(fetch).success).toBe(true);
  expect(ControlFrame.safeParse(fetch).success).toBe(false);
  expect(DownlinkFrame.safeParse({ ...fetch, part: 2 }).success).toBe(false);
  const data = {
    t: "embedData",
    ...of,
    mimeType: "video/mp4",
    size: 3,
    offset: 0,
    data: "YWJj",
  };
  for (const frame of [data, { t: "embedError", ...of, code: "noFfmpeg" }]) {
    expect(SealedFrame.safeParse(frame).success).toBe(true);
    expect(ClientMessage.safeParse(frame).success).toBe(true);
    expect(AnyFrame.safeParse(frame).success).toBe(false);
  }
});
