/**
 * Keeps `bun test` away from this machine's live omp-remote install.
 *
 * Tests point `OMP_REMOTE_STATE_DIR` and `OMP_REMOTE_IPC_PATH` at temp paths
 * and put the old values back after each test. A test that times out keeps
 * running after that, so the rest of its writes go wherever the old values
 * point. Unset, that is the live `~/.omp-remote` and the live host-agent's
 * endpoint: on 2026-12-06 a doctor test that timed out under load deleted the
 * live `ipc-token`, and every omp session started before was refused once the
 * agent restarted on the new one.
 *
 * This preload points both at a sandbox owned by the test process before any
 * test file loads, so every value a test puts back is the sandbox. Its
 * `afterAll` runs once, after the last test file, and removes the sandbox.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "omp-remote-test-state-"));
process.env.OMP_REMOTE_STATE_DIR = join(sandbox, "state");
process.env.OMP_REMOTE_IPC_PATH =
  process.platform === "win32"
    ? `\\\\.\\pipe\\${basename(sandbox)}`
    : join(sandbox, "agent.sock");
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));
