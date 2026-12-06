import type { NativeSelectItem } from "@mystravil/hardpoint";
import {
  ApprovalMode,
  SpawnTarget,
  SpawnThinkingLevel,
} from "@omp-remote/protocol";

/** Every effort New session offers; "" leaves the level to omp. */
export type EffortChoice = "" | SpawnThinkingLevel;

export const EFFORT_LABELS: Record<EffortChoice, string> = {
  "": "omp default",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  auto: "Auto",
};

/** The efforts New session and Settings > New sessions offer, omp's default first. */
export const EFFORT_CHOICES: readonly NativeSelectItem<EffortChoice>[] = [
  "" as const,
  ...SpawnThinkingLevel.options,
].map((level) => ({ value: level, label: EFFORT_LABELS[level] }));

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  "always-ask": "Always ask",
  write: "Write mode",
  yolo: "Allow all tools (yolo)",
};

/** The approval modes New session and Settings > New sessions offer. */
export const APPROVAL_CHOICES: readonly NativeSelectItem<ApprovalMode>[] =
  ApprovalMode.options.map((mode) => ({
    value: mode,
    label: APPROVAL_MODE_LABELS[mode],
  }));

export const SPAWN_TARGET_LABELS: Record<SpawnTarget, string> = {
  terminal: "Terminal",
  vscode: "VS Code",
};

/** Open in's choices: every target, those the machine cannot open in off. */
export function openInChoices(
  available: readonly SpawnTarget[],
): NativeSelectItem<SpawnTarget>[] {
  return SpawnTarget.options.map((target) => ({
    value: target,
    label: SPAWN_TARGET_LABELS[target],
    disabled: !available.includes(target),
  }));
}
