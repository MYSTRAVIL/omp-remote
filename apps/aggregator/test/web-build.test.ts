import { afterEach, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerControl } from "@omp-remote/protocol";
import { AggregatorServer } from "../src/server";
import { tempMachineStore } from "./helpers/machines";

let server: AggregatorServer | undefined;
const sockets: WebSocket[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  // Stopped first: the watches let go of the directories before they go.
  server?.stop();
  server = undefined;
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

const machines = await tempMachineStore();

/** A fresh directory, holding the web root so its parent is the test's own. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-web-build-"));
  dirs.push(dir);
  return dir;
}

/** Write `version.json` into `dir` as `apps/web/build.ts` does. */
function writeBuild(dir: string, build: string): Promise<void> {
  return writeFile(join(dir, "version.json"), JSON.stringify({ build }));
}

/** Directory links: a junction on Windows needs no privilege. */
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

/**
 * Point the directory link `link` at `target` the way a deploy flips its
 * release symlink: a new link renamed over the old one, one atomic rename(2).
 * Windows cannot rename a junction over another (EPERM), so there the old
 * junction is removed and a new one made. That is not atomic, but the server
 * sees the same thing: the link's entry replaced in its parent.
 */
async function flip(link: string, target: string): Promise<void> {
  if (process.platform === "win32") {
    await unlink(link);
    await symlink(target, link, LINK_TYPE);
    return;
  }
  await symlink(target, `${link}.next`, LINK_TYPE);
  await rename(`${link}.next`, link);
}

function start(webRoot: string): string {
  server = new AggregatorServer({ machines, port: 0, webRoot });
  server.start();
  return `ws://127.0.0.1:${server.boundPort}`;
}

function control(data: unknown): ServerControl | undefined {
  if (typeof data !== "string") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return undefined;
  }
  const parsed = ServerControl.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

interface Phone {
  ws: WebSocket;
  /** Every web build it heard, in order. */
  builds: string[];
  /** Resolves once it has heard `build`. */
  heard(build: string): Promise<void>;
}

/**
 * A `/client` socket recording every web build it hears. It listens before it
 * opens, so the build sent as it opens is never missed.
 */
async function dialPhone(base: string): Promise<Phone> {
  const ws = new WebSocket(`${base}/client`);
  sockets.push(ws);
  const builds: string[] = [];
  const waiting: { build: string; resolve: () => void }[] = [];
  ws.addEventListener("message", (e) => {
    const msg = control(e.data);
    if (msg?.type !== "webBuild") return;
    builds.push(msg.build);
    for (const wait of waiting) if (wait.build === msg.build) wait.resolve();
  });
  const opened = Promise.withResolvers<void>();
  ws.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  return {
    ws,
    builds,
    heard: (build) => {
      if (builds.includes(build)) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ build, resolve });
      return promise;
    },
  };
}

/** Ping and await the pong: everything the server sent `ws` before has arrived. */
function roundTrip(ws: WebSocket): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  ws.addEventListener("message", (e) => {
    if (control(e.data)?.type === "pong") resolve();
  });
  ws.send(JSON.stringify({ type: "ping" }));
  return promise;
}

test("an opening client hears the build served; a rebuild reaches every open client once", async () => {
  const root = join(await tempDir(), "dist");
  await mkdir(root);
  await writeBuild(root, "aaa1111");
  const base = start(root);
  const one = await dialPhone(base);
  const two = await dialPhone(base);
  await Promise.all([one.heard("aaa1111"), two.heard("aaa1111")]);

  await writeBuild(root, "bbb2222");
  await Promise.all([one.heard("bbb2222"), two.heard("bbb2222")]);
  // Whatever the first rewrite's events still set off is sent before a later
  // build, so that one closes the record.
  await writeBuild(root, "ccc3333");
  await Promise.all([one.heard("ccc3333"), two.heard("ccc3333")]);
  expect(one.builds).toEqual(["aaa1111", "bbb2222", "ccc3333"]);
  expect(two.builds).toEqual(["aaa1111", "bbb2222", "ccc3333"]);

  // A client that opens later hears only the build served now.
  const late = await dialPhone(base);
  await late.heard("ccc3333");
  await roundTrip(late.ws);
  expect(late.builds).toEqual(["ccc3333"]);
});

test("a symlink flip of webRoot reaches open clients, and rebuilds in the new release do too", async () => {
  const dir = await tempDir();
  const releaseA = join(dir, "release-a");
  const releaseB = join(dir, "release-b");
  const live = join(dir, "live");
  await mkdir(releaseA);
  await mkdir(releaseB);
  await writeBuild(releaseA, "aaa1111");
  await writeBuild(releaseB, "bbb2222");
  await symlink(releaseA, live, LINK_TYPE);
  const phone = await dialPhone(start(live));
  await phone.heard("aaa1111");

  await flip(live, releaseB);
  await phone.heard("bbb2222");
  // The server now watches the release the link names: a write there is
  // heard, which a watch left on release-a would never see.
  await writeBuild(releaseB, "ccc3333");
  await phone.heard("ccc3333");
  expect(phone.builds).toEqual(["aaa1111", "bbb2222", "ccc3333"]);
});

test("without a valid version.json nothing is announced, and that is logged once", async () => {
  // The log is the sign the server has read the file and found no build.
  const warned = Promise.withResolvers<void>();
  const warn = spyOn(console, "warn").mockImplementation(() =>
    warned.resolve(),
  );
  try {
    const root = join(await tempDir(), "dist");
    await mkdir(root);
    await writeFile(join(root, "version.json"), "not json");
    const phone = await dialPhone(start(root));
    await warned.promise;
    expect(String(warn.mock.calls[0]?.[0])).toContain("version.json");
    await roundTrip(phone.ws);
    expect(phone.builds).toEqual([]);

    // Still no build: not worth a second word. The first build named is
    // announced.
    await writeFile(join(root, "version.json"), '{"build":""}');
    await writeBuild(root, "aaa1111");
    await phone.heard("aaa1111");
    expect(phone.builds).toEqual(["aaa1111"]);

    // Once a build is known, a file gone mid-rebuild is not worth a word either.
    await rm(join(root, "version.json"));
    await writeBuild(root, "bbb2222");
    await phone.heard("bbb2222");
    expect(phone.builds).toEqual(["aaa1111", "bbb2222"]);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test("a server without a webRoot announces no build", async () => {
  server = new AggregatorServer({ machines, port: 0 });
  server.start();
  const phone = await dialPhone(`ws://127.0.0.1:${server.boundPort}`);
  await roundTrip(phone.ws);
  expect(phone.builds).toEqual([]);
});
