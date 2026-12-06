import { expect, test } from "bun:test";
import { ipcPath, stateDir } from "../packages/protocol/src/ipc";

test("bun test never resolves this machine's live omp-remote state dir or agent endpoint", () => {
  // `{}` gives the defaults the installed agent and its bridges use.
  expect(stateDir()).not.toBe(stateDir({}));
  expect(ipcPath()).not.toBe(
    ipcPath({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
  );
});
