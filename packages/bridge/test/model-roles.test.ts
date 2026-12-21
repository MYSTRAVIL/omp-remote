import { expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import {
  type RoleConfig,
  readModelPresets,
  sessionModelRoles,
} from "../src/model-roles";

const base = {
  modelRoles: { default: "anthropic/opus", smol: "anthropic/haiku" },
};

/** A `model_preset` entry as omp 19.6 records it on the branch. */
function presetEntry(
  preset: string | null,
  roles?: Record<string, string | null>,
): SessionEntry {
  return {
    type: "model_preset",
    id: `p-${preset}`,
    parentId: null,
    timestamp: "2026-12-15T00:00:00.000Z",
    preset,
    ...(roles ? { roles } : {}),
  };
}

const presets = readModelPresets({
  cheap: {
    modelRoles: { default: "local/qwen", smol: null, task: "@default" },
  },
  broken: { modelRoles: { default: 42 } },
  bare: "not a mapping",
});

test("config presets are read as omp applies them; one it refuses is left out", () => {
  expect(presets).toEqual({
    cheap: { default: "local/qwen", smol: null, task: "@default" },
  });
});

test("without presets the roles are config's, and the branch is never read", () => {
  const config: RoleConfig = { ...base, modelPresets: {} };
  const roles = sessionModelRoles(config, () => {
    throw new Error("branch read");
  });
  expect(roles).toEqual(base.modelRoles);
});

test("a session on a preset takes its roles over config's; null unsets one", () => {
  const config: RoleConfig = { ...base, modelPresets: presets };
  // Recorded on the branch.
  expect(sessionModelRoles(config, () => [presetEntry("cheap")])).toEqual({
    default: "local/qwen",
    task: "@default",
  });
  // Never recorded: the preset new sessions start on.
  expect(
    sessionModelRoles({ ...config, modelPreset: "cheap" }, () => []),
  ).toEqual({ default: "local/qwen", task: "@default" });
});

test("the session's own edits win over its preset; a left or unknown preset decides nothing", () => {
  const config: RoleConfig = {
    ...base,
    modelPreset: "cheap",
    modelPresets: presets,
  };
  expect(
    sessionModelRoles(config, () => [
      presetEntry("cheap"),
      presetEntry("cheap", { default: "openai/gpt", slow: "anthropic/opus" }),
    ]),
  ).toEqual({
    default: "openai/gpt",
    task: "@default",
    slow: "anthropic/opus",
  });
  // `/modelpreset clear`: config's roles, though config names a preset.
  expect(
    sessionModelRoles(config, () => [presetEntry("cheap"), presetEntry(null)]),
  ).toEqual(base.modelRoles);
  // A preset config no longer defines.
  expect(sessionModelRoles(config, () => [presetEntry("gone")])).toEqual(
    base.modelRoles,
  );
});
