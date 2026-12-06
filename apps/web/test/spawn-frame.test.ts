import { expect, test } from "bun:test";
import { SpawnFrame } from "@omp-remote/protocol";
import { spawnFrame } from "../src/core/spawn-frame";

test("a new session's spawn carries the chosen model and no resume", () => {
  const frame = spawnFrame(
    "desk",
    {
      cwd: "/p/alpha",
      model: "anthropic/opus",
      thinkingLevel: "high",
      approvalMode: "write",
    },
    "n1",
  );
  expect(frame).toEqual({
    t: "spawn",
    machineId: "desk",
    cwd: "/p/alpha",
    model: "anthropic/opus",
    thinkingLevel: "high",
    approvalMode: "write",
    spawnId: "n1",
  });
  expect("resume" in frame).toBe(false);
});

test("a resume spawn names the stored session and sends no model, since omp restores its own", () => {
  const frame = spawnFrame(
    "desk",
    {
      cwd: "C:\\p\\alpha",
      model: "anthropic/opus",
      approvalMode: "always-ask",
      resume: "0f1e2d3c-4b5a-6978",
    },
    "n2",
  );
  expect(frame).toEqual({
    t: "spawn",
    machineId: "desk",
    cwd: "C:\\p\\alpha",
    approvalMode: "always-ask",
    spawnId: "n2",
    resume: "0f1e2d3c-4b5a-6978",
  });
  expect("model" in frame).toBe(false);
  // What the host receives parses as the contract's spawn.
  expect(SpawnFrame.parse(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
});

test("Open a fork anyway sends the resume again with fork; a new session never carries it", () => {
  const opts = {
    cwd: "/p/alpha",
    approvalMode: "write",
    resume: "0f1e2d3c-4b5a-6978",
    fork: true,
  } as const;
  const frame = spawnFrame("desk", opts, "n3");
  expect(frame).toEqual({
    t: "spawn",
    machineId: "desk",
    cwd: "/p/alpha",
    approvalMode: "write",
    spawnId: "n3",
    resume: "0f1e2d3c-4b5a-6978",
    fork: true,
  });
  expect(SpawnFrame.parse(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
  const { resume: _resume, ...fresh } = opts;
  expect("fork" in spawnFrame("desk", fresh, "n4")).toBe(false);
});

test("openIn goes into the frame only when it was chosen, for a new session, a resume and a fork", () => {
  const base = { cwd: "/p/alpha", approvalMode: "write" } as const;
  expect("openIn" in spawnFrame("desk", base, "n5")).toBe(false);

  const fresh = spawnFrame("desk", { ...base, openIn: "vscode" }, "n6");
  expect(fresh.openIn).toBe("vscode");

  const resume = {
    ...base,
    resume: "0f1e2d3c-4b5a-6978",
    openIn: "terminal",
  } as const;
  expect(spawnFrame("desk", resume, "n7").openIn).toBe("terminal");

  // Open a fork anyway sends the pending request again with fork.
  const fork = spawnFrame("desk", { ...resume, fork: true }, "n8");
  expect(fork).toMatchObject({
    resume: "0f1e2d3c-4b5a-6978",
    fork: true,
    openIn: "terminal",
  });
  expect(SpawnFrame.parse(JSON.parse(JSON.stringify(fork)))).toEqual(fork);
});
