import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";

/** A `modelPresets.<name>.modelRoles` map: a model selector per role, or
 *  `null`, which unsets the role for a session on the preset. */
export type PresetRoles = Record<string, string | null>;

/** The slice of omp's config.yml the session's roles come from. */
export interface RoleConfig {
  modelRoles: Record<string, string>;
  /** The preset new sessions start on (`/modelpreset switch` sets it). */
  modelPreset?: string;
  modelPresets: Record<string, PresetRoles>;
}

/** Copies a preset's role map into `into`: a selector sets a role, `null`
 *  unsets it (omp's `copyPresetModelRoles`). */
function overlay(into: Record<string, string>, roles: PresetRoles): void {
  for (const [role, value] of Object.entries(roles)) {
    if (value === null) delete into[role];
    else if (value.trim() !== "") into[role] = value;
  }
}

/** The roles of a session `model_preset` entry: selectors and `null`s only,
 *  as omp's `getModelPreset` reads them. */
function entryRoles(roles: unknown): PresetRoles | undefined {
  if (typeof roles !== "object" || roles === null) return undefined;
  const out: PresetRoles = {};
  for (const [role, value] of Object.entries(roles))
    if (value === null || (typeof value === "string" && value.trim() !== ""))
      out[role] = value;
  return out;
}

/**
 * The model roles a session runs on (omp 19.6+): `modelRoles` from config,
 * overlaid by the roles of the preset the session is on, then by the
 * session's own edits of them. The preset is the one the session's branch
 * last recorded (a `model_preset` entry; `preset: null` when it left its
 * preset), else config `modelPreset`, the one a new session starts on. A
 * preset config does not define, with no edits of the session's own,
 * decides nothing (omp's `sessionModelPresetInEffect`). `branch` is read
 * only when config defines presets.
 */
export function sessionModelRoles(
  config: RoleConfig,
  branch: () => readonly SessionEntry[],
): Record<string, string> {
  const roles = { ...config.modelRoles };
  if (Object.keys(config.modelPresets).length === 0) return roles;
  const recorded = branch().findLast((entry) => entry.type === "model_preset");
  if (recorded?.type === "model_preset" && recorded.preset === null)
    return roles;
  const name =
    recorded?.type === "model_preset" && typeof recorded.preset === "string"
      ? recorded.preset
      : config.modelPreset;
  if (name === undefined) return roles;
  const preset = config.modelPresets[name];
  const edits =
    recorded?.type === "model_preset" ? entryRoles(recorded.roles) : undefined;
  if (preset) overlay(roles, preset);
  if (edits) overlay(roles, edits);
  return roles;
}

/** `modelPresets` from config.yml: each preset's `modelRoles`. A preset
 *  omp's `parseModelPreset` refuses (no `modelRoles` mapping, a role that is
 *  no selector) is left out: omp never applies it. */
export function readModelPresets(value: unknown): Record<string, PresetRoles> {
  const out: Record<string, PresetRoles> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [name, preset] of Object.entries(value)) {
    if (typeof preset !== "object" || preset === null) continue;
    if (!("modelRoles" in preset)) continue;
    const raw: unknown = preset.modelRoles;
    const roles = entryRoles(raw);
    if (
      roles === undefined ||
      Object.keys(roles).length !== Object.keys(raw ?? {}).length
    )
      continue;
    out[name] = roles;
  }
  return out;
}
