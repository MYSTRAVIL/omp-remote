import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "@omp-remote/protocol";
import type { CollabSessionSink } from "../src/collab";
import { CollabController } from "../src/collab/controller";
import type { GuestSocketFactory } from "../src/collab/guest";

const root = mkdtempSync(join(tmpdir(), "omp-collab-worktree-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const socketFactory: GuestSocketFactory = () => ({
  send: () => {},
  close: () => {},
  onOpen: () => {},
  onClose: () => {},
  onMessage: () => {},
  onError: () => {},
  ping: () => {},
  onPong: () => {},
});

function fakeLink(): string {
  const secret = crypto.getRandomValues(new Uint8Array(48));
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  return `${roomId}.${Buffer.from(secret).toString("base64url")}`;
}

test("a session in a linked worktree is registered with its repo and worktree", async () => {
  const repo = join(root, "YouTube");
  const worktree = join(repo, ".worktrees", "hm-all-day");
  mkdirSync(join(repo, ".git", "worktrees", "hm-all-day"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(
    join(worktree, ".git"),
    `gitdir: ${join(repo, ".git", "worktrees", "hm-all-day").replace(/\\/g, "/")}\n`,
  );
  const plain = join(root, "plain");
  mkdirSync(join(plain, ".git"), { recursive: true });

  const metas = new Map<string, SessionMeta>();
  const service: CollabSessionSink = {
    registerCollabSession(meta) {
      metas.set(meta.id, meta);
      return {
        emit: () => {},
        snapshot: () => {},
        answer: () => {},
        close: () => {},
        retainToolOutput: () => false,
        reachable: () => {},
        relinking: () => {},
      };
    },
    hasIpcSession: () => false,
  };
  const hostAt = (id: string, cwd: string) => ({
    instanceId: id,
    generation: 1,
    sessionId: `s-${id}`,
    cwd,
    model: "opus",
    sessionName: null,
    pid: 1,
    startedAt: 0,
  });
  const controller = new CollabController({
    service,
    listHosts: async () => [hostAt("wt", worktree), hostAt("main", plain)],
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => false,
  });
  await controller.refresh();

  expect(metas.get("s-wt")).toMatchObject({
    project: "hm-all-day",
    repo: "YouTube",
    worktree: "hm-all-day",
  });
  const main = metas.get("s-main");
  expect(main?.project).toBe("plain");
  expect(main?.repo).toBeUndefined();
  expect(main?.worktree).toBeUndefined();
});
