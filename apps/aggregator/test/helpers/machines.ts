import { afterAll } from "bun:test";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineStore } from "../../src/machine-store";

/**
 * A machine store at a fresh temp path. Nothing touches the disk until a token
 * is issued. The dir goes when the caller's scope ends: the test file for a
 * call at its top level, the test for a call inside one (Bun runs an
 * `afterAll` registered in a test when that test ends).
 */
export function tempMachineStore(): Promise<MachineStore> {
  const dir = join(tmpdir(), `omp-machines-${randomBytes(6).toString("hex")}`);
  afterAll(() => rm(dir, { recursive: true, force: true }));
  return MachineStore.load(join(dir, "machines.json"));
}
