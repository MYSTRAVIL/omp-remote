import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markEndedFromPhone } from "../src/vscode-ended";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-vscode-ended-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("marks the omp-manager terminal the phone ended", async () => {
  const agentDir = await tempDir();
  const key = "5b0c9e1e-7f0a-4d3c-9a43-0d2f6c1b8e77";

  markEndedFromPhone({ pid: 1, ppid: 2, vscodeTerminal: key }, agentDir, 42);

  const text = await readFile(
    join(agentDir, "vscode-launch", `${key}.ended`),
    "utf8",
  );
  expect(JSON.parse(text)).toEqual({ v: 1, at: 42 });
});

test("leaves no marker outside an omp-manager terminal or for an unsafe key", async () => {
  const agentDir = await tempDir();

  markEndedFromPhone(undefined, agentDir);
  markEndedFromPhone({ pid: 1, ppid: 2, wtSession: "wt" }, agentDir);
  markEndedFromPhone({ pid: 1, ppid: 2, vscodeTerminal: "..\\x" }, agentDir);

  expect(await readdir(agentDir)).toEqual([]);
});
