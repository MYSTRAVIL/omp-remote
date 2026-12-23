/**
 * The two scripts that run on the box (`deploy-web.sh`, `deploy-aggregator.sh`),
 * run for real under bash against a scratch directory standing in for the box
 * (`OMP_DEPLOY_ROOT`). `systemctl` and `sleep` are shell functions from a
 * `BASH_ENV` file; the aggregator is a loopback server whose answer follows
 * the "binary" the symlink points at. No real service, host or port is used.
 *
 * Skipped where bash cannot make a symlink (Windows without the privilege):
 * the scripts' whole point is an atomic symlink flip.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Server } from "bun";

// Each run starts bash and the tools it calls: slow on a loaded Windows PC.
setDefaultTimeout(60_000);

const SCRIPTS = dirname(import.meta.path);

/** Git Bash on Windows (`bash` there may be WSL's); `bash` elsewhere. */
function findBash(): string | undefined {
  if (process.platform !== "win32") return Bun.which("bash") ?? undefined;
  const git = Bun.which("git");
  if (git === null) return undefined;
  const bash = join(dirname(dirname(git)), "bin", "bash.exe");
  return existsSync(bash) ? bash : undefined;
}

/** A path as bash takes it: `/c/dir` for `C:\dir` (GNU tar reads `C:` as a host). */
function posix(path: string): string {
  return path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

const bash = findBash();
const baseEnv: Record<string, string> = {
  ...(process.env as Record<string, string>),
  // Git Bash makes symlinks only as `.lnk` files the tools below understand.
  MSYS: "winsymlinks:lnk",
};

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function runBash(
  args: string[],
  env: Record<string, string>,
  stdin?: Uint8Array,
): Promise<Ran> {
  if (bash === undefined) throw new Error("no bash");
  const proc = Bun.spawn([bash, ...args], {
    env: { ...baseEnv, ...env },
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function canMakeSymlinks(): Promise<boolean> {
  if (bash === undefined) return false;
  const dir = await mkdtemp(join(tmpdir(), "omp-deploy-probe-"));
  try {
    const probe = `cd "$1" && mkdir real && ln -sfnT "$1/real" link && mv -T link live && [ -L live ] && [ "$(basename "$(readlink -f live)")" = real ]`;
    const ran = await runBash(["-c", probe, "probe", posix(dir)], {});
    return ran.code === 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const symlinks = await canMakeSymlinks();
if (!symlinks)
  console.warn(
    "deploy-scripts.test: skipped, this bash cannot make symlinks (Windows without the symlink privilege, or no bash)",
  );
const scripts = describe.skipIf(!symlinks);

const SHIM = `
sleep() { :; }
systemctl() {
  case "$1" in
    restart)
      echo "restart -> $(basename "$(dirname "$(readlink -f "$OMP_DEPLOY_ROOT/usr/local/lib/omp-remote/omp-remote-aggregator")")")" >> "$OMP_TEST_LOG"
      cat "$OMP_DEPLOY_ROOT/usr/local/lib/omp-remote/omp-remote-aggregator" > "$OMP_TEST_STATE" 2>/dev/null || : > "$OMP_TEST_STATE"
      ;;
    is-active)
      [ "$(cat "$OMP_TEST_STATE" 2>/dev/null)" != crash ] || { [ "$2" = --quiet ] || echo failed; return 3; }
      [ "$2" = --quiet ] || echo active
      ;;
  esac
}
`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A scratch directory standing in for the box. */
interface Box {
  path(rel: string): string;
  /** Run bash on the box; `$1` is the box's root. */
  sh(script: string): Promise<Ran>;
  /** Make `link` (relative to the box) point at `target`. */
  link(link: string, target: string): Promise<void>;
  /** The name of the directory `link` ends at, "" when it is no link. */
  target(link: string): Promise<string>;
  /** Write a file; `ageDays` backdates its folder, which orders the releases. */
  file(rel: string, content: string, ageDays?: number): Promise<void>;
  names(rel: string): Promise<string[]>;
  read(rel: string): Promise<string>;
  /** Pipe a script of this folder to `bash -s`, as ssh does. */
  run(
    script: string,
    args: string[],
    env?: Record<string, string>,
  ): Promise<Ran>;
  /** What the fake service runs now: the content of the binary it started. */
  running(): Promise<string>;
  /** Start the fake service on a binary with this content. */
  setRunning(content: string): Promise<void>;
  /** The restarts systemctl saw, with the release each one started. */
  restarts(): Promise<string[]>;
  stopServer(): void;
}

async function newBox(): Promise<Box> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "omp-deploy-box-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const base = posix(dir);
  const shim = join(dir, "shim.sh");
  await writeFile(shim, SHIM);
  const state = join(dir, "service-state");
  const log = join(dir, "systemctl.log");
  await writeFile(state, "");
  await writeFile(log, "");

  /** Answers like the aggregator the "binary" in `state` stands for. */
  let server: Server<undefined> | undefined = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const running = await Bun.file(state).text();
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/auth/login/options")
        return new Response("{}", {
          status: running === "auth500" ? 500 : 200,
        });
      return new Response("", { status: 404 });
    },
  });
  cleanups.push(() => server?.stop(true));
  const port = server.port;

  const box: Box = {
    path: (rel) => join(dir, rel),
    async sh(script) {
      return runBash(["-c", script, "sh", base], { OMP_DEPLOY_ROOT: base });
    },
    async link(link, target) {
      const ran = await box.sh(
        `mkdir -p "$(dirname "$1/${link}")"; ln -sfnT "$1/${target}" "$1/${link}"`,
      );
      if (ran.code !== 0) throw new Error(ran.err);
    },
    async target(link) {
      const ran = await box.sh(
        `[ -L "$1/${link}" ] && basename "$(readlink -f "$1/${link}")" || true`,
      );
      return ran.out.trim();
    },
    async file(rel, content, ageDays = 0) {
      await mkdir(dirname(box.path(rel)), { recursive: true });
      await writeFile(box.path(rel), content);
      if (ageDays > 0) {
        const when = new Date(Date.now() - ageDays * 86_400_000);
        await utimes(dirname(box.path(rel)), when, when);
      }
    },
    names: async (rel) => (await readdir(box.path(rel))).sort(),
    // Through bash: Bun cannot follow the symlinks Git Bash makes on Windows.
    async read(rel) {
      return (await box.sh(`cat "$1/${rel}"`)).out;
    },
    async run(script, args, env = {}) {
      return runBash(
        ["-s", "--", ...args],
        {
          OMP_DEPLOY_ROOT: base,
          OMP_DEPLOY_PORT: String(port),
          BASH_ENV: posix(shim),
          OMP_TEST_STATE: posix(state),
          OMP_TEST_LOG: posix(log),
          ...env,
        },
        await Bun.file(join(SCRIPTS, script)).bytes(),
      );
    },
    running: () => Bun.file(state).text(),
    setRunning: async (content) => {
      await writeFile(state, content);
    },
    restarts: async () =>
      (await readFile(log, "utf8")).split("\n").filter(Boolean),
    stopServer() {
      server?.stop(true);
      server = undefined;
    },
  };
  return box;
}

/** A gzip tarball of a flat dist/ in the box's temp folder, as the driver uploads one. */
async function dist(box: Box, name: string, files: Record<string, string>) {
  const dir = box.path(`staging-${name}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files))
    await writeFile(join(dir, file), content);
  const tarball = box.path(`${name}.tgz`);
  const proc = Bun.spawnSync(["tar", "-czf", tarball, "-C", dir, "."], {
    windowsHide: true,
  });
  if (!proc.success) throw new Error(proc.stderr.toString());
  return posix(tarball);
}

scripts("deploy-web.sh", () => {
  const WEB = "deploy-web.sh";

  async function deploy(
    box: Box,
    id: string,
    files: Record<string, string>,
    ...rest: string[]
  ): Promise<Ran> {
    const tarball = await dist(box, id, files);
    return box.run(WEB, [id, tarball, ...rest]);
  }

  test("the first deploy keeps the directory nginx served as a release, then serves a symlink to the new one", async () => {
    const box = await newBox();
    await box.file("var/www/omp-remote/index.html", "legacy app");
    const ran = await deploy(box, "aaa1111", { "index.html": "build one" });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("DEPLOYED build=aaa1111");
    expect(await box.target("var/www/omp-remote")).toBe("aaa1111");
    expect(await box.read("var/www/omp-remote/index.html")).toBe("build one");
    const releases = await box.names("var/www/omp-remote-releases");
    expect(releases).toContain("aaa1111");
    const legacy = releases.find((name) => name.startsWith("legacy-"));
    expect(legacy).toBeDefined();
    expect(
      await box.read(`var/www/omp-remote-releases/${legacy}/index.html`),
    ).toBe("legacy app");
  });

  test("a later deploy flips to the new release and leaves the previous one whole, for a rollback", async () => {
    const box = await newBox();
    await deploy(box, "aaa1111", { "index.html": "build one" });
    const tarball = box.path("bbb2222.tgz");
    const ran = await deploy(box, "bbb2222", { "index.html": "build two" });
    expect(ran.code).toBe(0);
    expect(await box.target("var/www/omp-remote")).toBe("bbb2222");
    expect(await box.read("var/www/omp-remote/index.html")).toBe("build two");
    expect(
      await box.read("var/www/omp-remote-releases/aaa1111/index.html"),
    ).toBe("build one");
    // Nothing half-made stays, and the upload is gone.
    const names = await box.names("var/www/omp-remote-releases");
    expect(names.filter((n) => n.startsWith("."))).toEqual([]);
    expect(existsSync(tarball)).toBe(false);
    expect((await box.names("var/www")).some((n) => n.includes(".next"))).toBe(
      false,
    );
  });

  test("deploying the same build again does not overwrite the release that is live", async () => {
    const box = await newBox();
    await deploy(box, "aaa1111", { "index.html": "first" });
    const ran = await deploy(box, "aaa1111", { "index.html": "second" });
    expect(ran.code).toBe(0);
    expect(
      await box.read("var/www/omp-remote-releases/aaa1111/index.html"),
    ).toBe("first");
    const now = await box.target("var/www/omp-remote");
    expect(now).toStartWith("aaa1111-");
    expect(await box.read("var/www/omp-remote/index.html")).toBe("second");
  });

  test("an upload that cannot be unpacked, or is missing, leaves the live release in place", async () => {
    const box = await newBox();
    await deploy(box, "aaa1111", { "index.html": "build one" });
    const before = await box.names("var/www/omp-remote-releases");

    await box.file("broken.tgz", "this is not a tarball");
    const broken = await box.run(WEB, [
      "bbb2222",
      posix(box.path("broken.tgz")),
    ]);
    expect(broken.code).not.toBe(0);
    const missing = await box.run(WEB, [
      "ccc3333",
      posix(box.path("nothing.tgz")),
    ]);
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("tarball not found");

    expect(await box.target("var/www/omp-remote")).toBe("aaa1111");
    expect(await box.read("var/www/omp-remote/index.html")).toBe("build one");
    // No new release, no staging leftovers; the broken upload is removed.
    expect(await box.names("var/www/omp-remote-releases")).toEqual(before);
    expect(existsSync(box.path("broken.tgz"))).toBe(false);
  });

  test("a preview deploy changes nothing of the live app", async () => {
    const box = await newBox();
    await deploy(box, "aaa1111", { "index.html": "live build" });
    const liveReleases = await box.names("var/www/omp-remote-releases");

    const ran = await deploy(
      box,
      "bbb2222",
      { "index.html": "preview build" },
      "5",
      "preview",
    );
    expect(ran.code).toBe(0);
    expect(await box.target("var/www/omp-remote")).toBe("aaa1111");
    expect(await box.read("var/www/omp-remote/index.html")).toBe("live build");
    expect(await box.names("var/www/omp-remote-releases")).toEqual(
      liveReleases,
    );
    expect(await box.target("var/www/omp-remote-preview/preview")).toBe(
      "bbb2222",
    );
    expect(
      await box.read("var/www/omp-remote-preview/preview/index.html"),
    ).toBe("preview build");
  });

  test("an unknown target is refused before anything is touched", async () => {
    const box = await newBox();
    const tarball = await dist(box, "aaa1111", { "index.html": "x" });
    const ran = await box.run(WEB, ["aaa1111", tarball, "5", "staging"]);
    expect(ran.code).not.toBe(0);
    expect(ran.err).toContain("unknown target");
    expect(existsSync(box.path("var"))).toBe(false);
  });

  test("only the newest releases stay, hidden staging folders and the live one aside", async () => {
    const box = await newBox();
    for (const [i, name] of ["r1", "r2", "r3", "r4", "r5", "r6"].entries())
      await box.file(
        `var/www/omp-remote-releases/${name}/index.html`,
        name,
        10 - i,
      );
    const ran = await deploy(box, "new0000", { "index.html": "new" }, "3");
    expect(ran.code).toBe(0);
    expect(await box.names("var/www/omp-remote-releases")).toEqual([
      "new0000",
      "r5",
      "r6",
    ]);
    expect(await box.target("var/www/omp-remote")).toBe("new0000");
  });
});

scripts("deploy-aggregator.sh", () => {
  const AGG = "deploy-aggregator.sh";
  const LIB = "usr/local/lib/omp-remote";
  const BIN = "omp-remote-aggregator";

  /** The release the service symlink points into. */
  async function live(box: Box): Promise<string> {
    const ran = await box.sh(
      `[ -L "$1/${LIB}/${BIN}" ] && basename "$(dirname "$(readlink -f "$1/${LIB}/${BIN}")")" || true`,
    );
    return ran.out.trim();
  }

  /** A box whose service runs the release `name`, whose "binary" says `content`. */
  async function running(box: Box, name: string, content: string) {
    await box.file(`${LIB}/releases/${name}/${BIN}`, content, 5);
    await box.link(`${LIB}/${BIN}`, `${LIB}/releases/${name}/${BIN}`);
    await box.setRunning(content);
  }

  async function upload(box: Box, content: string) {
    await box.file("upload/binary", content);
    return posix(box.path("upload/binary"));
  }

  async function deploy(box: Box, id: string, content: string, keep?: string) {
    const binary = await upload(box, content);
    return box.run(AGG, [id, binary, ...(keep ? [keep] : [])]);
  }

  test("a healthy build becomes live after one restart; the previous release stays for a rollback", async () => {
    const box = await newBox();
    await running(box, "old1111", "healthy-old");
    const ran = await deploy(box, "new2222", "healthy-new");
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("DEPLOYED aggregator build=new2222");
    expect(ran.out).toContain("auth/login/options=200");
    expect(await live(box)).toBe("new2222");
    expect(await box.running()).toBe("healthy-new");
    // The restart came after the flip, and was the only one.
    expect(await box.restarts()).toEqual(["restart -> new2222"]);
    expect(await box.read(`${LIB}/releases/old1111/${BIN}`)).toBe(
      "healthy-old",
    );
    // The uploaded file is gone.
    expect(existsSync(box.path("upload/binary"))).toBe(false);
  });

  for (const [why, content, port] of [
    ["is not running", "crash", "open"],
    ["answers the sign-in ceremony with an error", "auth500", "open"],
    ["never listens", "healthy-deaf", "closed"],
  ] as const)
    test(`a build that ${why} is rolled back: the old release is live and running again`, async () => {
      const box = await newBox();
      await running(box, "old1111", "healthy-old");
      if (port === "closed") box.stopServer();
      const ran = await deploy(box, "new2222", content);

      expect(ran.code).toBe(1);
      expect(ran.err).toContain("rolling back");
      expect(ran.out).not.toContain("DEPLOYED");
      expect(await live(box)).toBe("old1111");
      expect(await box.read(`${LIB}/${BIN}`)).toBe("healthy-old");
      // Restarted onto the new build, then onto the old one.
      expect(await box.restarts()).toEqual([
        "restart -> new2222",
        "restart -> old1111",
      ]);
      expect(await box.running()).toBe("healthy-old");
      expect(existsSync(box.path("upload/binary"))).toBe(false);
    });

  test("deploying a build whose sha is the live release does not overwrite it, so a failed one rolls back to it", async () => {
    const box = await newBox();
    await running(box, "same111", "healthy-first");
    const ran = await deploy(box, "same111", "crash");
    expect(ran.code).toBe(1);
    expect(await live(box)).toBe("same111");
    expect(await box.read(`${LIB}/releases/same111/${BIN}`)).toBe(
      "healthy-first",
    );
    expect(await box.running()).toBe("healthy-first");
  });

  test("a hand-deployed binary is kept as a release, and a failed first deploy goes back to it", async () => {
    const box = await newBox();
    await box.file(`${LIB}/${BIN}`, "healthy-by-hand");
    const ran = await deploy(box, "new2222", "crash");
    expect(ran.code).toBe(1);
    const back = await live(box);
    expect(back).toStartWith("legacy-");
    expect(await box.read(`${LIB}/${BIN}`)).toBe("healthy-by-hand");
    expect(await box.running()).toBe("healthy-by-hand");
  });

  test("a missing upload changes and restarts nothing", async () => {
    const box = await newBox();
    await running(box, "old1111", "healthy-old");
    const ran = await box.run(AGG, ["new2222", posix(box.path("gone"))]);
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("binary not found");
    expect(await live(box)).toBe("old1111");
    expect(await box.restarts()).toEqual([]);
  });

  test("only the newest releases stay once a build is live", async () => {
    const box = await newBox();
    for (const [i, name] of ["r1", "r2", "r3", "r4"].entries())
      await box.file(`${LIB}/releases/${name}/${BIN}`, "healthy", 10 - i);
    await box.link(`${LIB}/${BIN}`, `${LIB}/releases/r4/${BIN}`);
    const ran = await deploy(box, "new2222", "healthy-new", "2");
    expect(ran.code).toBe(0);
    expect(await box.names(`${LIB}/releases`)).toEqual(["new2222", "r4"]);
    expect(await live(box)).toBe("new2222");
  });
});
