import type { MachineNode } from "../../../core/session-tree";

/** A machine Settings offers launch defaults for. */
export interface SettingsMachine {
  machineId: string;
  label: string;
}

/** Machines Settings offers defaults for: the workspace's, then those paired here but offline. */
export function settingsMachines(
  tree: readonly MachineNode[],
  paired: ReadonlyMap<string, string> | undefined,
): SettingsMachine[] {
  const machines = tree.map(({ machineId, label }) => ({ machineId, label }));
  const listed = new Set(machines.map((machine) => machine.machineId));
  for (const [machineId, label] of paired ?? [])
    if (!listed.has(machineId)) machines.push({ machineId, label });
  return machines;
}
