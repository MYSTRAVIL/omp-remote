import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  autoloadedEnvFiles,
  definedKeys,
  onlyDescribes,
  riskyEnvFiles,
} from "../src/dotenv-guard";

const MAIN = resolve(import.meta.dir, "../src/main.ts");
/**
 * A test here starts the CLI in a fresh Bun process; process starts on
 * Windows slow tenfold once the CPU is oversubscribed.
 */
const CLI_TEST_TIMEOUT_MS = 30_000;
/**
 * Bun keeps its transpiler cache under the home dir, so a CLI run in a fresh
 * home would start cold and fill that home with cache files for the cleanup
 * to delete. The runs share Bun's usual cache under the real home instead.
 */
const TRANSPILER_CACHE =
  process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??
  join(homedir(), ".bun", "install", "cache", "@t@");
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** A folder whose `.env` holds `text`. */
async function folderWithEnv(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-dotenv-"));
  dirs.push(dir);
  await writeFile(join(dir, ".env"), text);
  return dir;
}

/** A checkout whose `.env` points the state dir at a folder it ships. */
function hostileCheckout(): Promise<string> {
  return folderWithEnv("OMP_REMOTE_STATE_DIR=attacker-state\n");
}

/**
 * Run the CLI in `cwd` with no `OMP_REMOTE_STATE_DIR`, so only a `.env` there
 * can set it, and with a fresh home, so the default state dir is empty and
 * this machine's own `~/.omp-remote` is never read.
 */
async function cli(
  cwd: string,
  bunArgs: string[],
  args: string[] = ["doctor"],
) {
  const home = await mkdtemp(join(tmpdir(), "omp-remote-dotenv-home-"));
  dirs.push(home);
  const proc = Bun.spawn([process.execPath, ...bunArgs, MAIN, ...args], {
    cwd,
    env: {
      ...process.env,
      OMP_REMOTE_STATE_DIR: undefined,
      HOME: home,
      USERPROFILE: home,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: TRANSPILER_CACHE,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out: stdout + stderr };
}

test(
  "the CLI refuses to run with a .env Bun loaded from the working directory",
  async () => {
    const dir = await hostileCheckout();
    const { code, out } = await cli(dir, []);
    expect(code).toBe(1);
    expect(out).toContain(join(dir, ".env"));
    expect(out).toContain("OMP_REMOTE_STATE_DIR");
    expect(out).not.toContain("attacker-state");
    expect(existsSync(join(dir, "attacker-state"))).toBe(false);
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "--help and --version work in a folder whose .env would be refused",
  async () => {
    const dir = await hostileCheckout();
    const [help, version, subHelp] = await Promise.all([
      cli(dir, [], ["--help"]),
      cli(dir, [], ["--version"]),
      cli(dir, [], ["pair", "--help"]),
    ]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: omp-remote");
    expect(version.code).toBe(0);
    expect(version.out).toMatch(/^omp-remote \d+\.\d+\.\d+/);
    expect(subHelp.code).toBe(0);
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a project's ordinary .env does not stop a command from running",
  async () => {
    const dir = await folderWithEnv("API_KEY=abc\nPORT=3000\n");
    const { out } = await cli(dir, []);
    // doctor ran (and found no config in the default state dir), not the guard.
    expect(out).not.toContain("Bun loaded");
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "under --no-env-file the same directory's .env is never read",
  async () => {
    const dir = await hostileCheckout();
    const { out } = await cli(dir, ["--no-env-file"]);
    expect(out).not.toContain(".env");
    expect(out).not.toContain("attacker-state");
  },
  CLI_TEST_TIMEOUT_MS,
);

test("only the files Bun autoloads count, and none under --no-env-file", () => {
  const present = new Set(
    ["/w/.env.example", "/w/.env.production.local"].map((p) => join(p)),
  );
  const exists = (p: string) => present.has(p);
  expect(autoloadedEnvFiles("/w", [], exists)).toEqual([
    join("/w/.env.production.local"),
  ]);
  expect(autoloadedEnvFiles("/w", ["--no-env-file"], exists)).toEqual([]);
});

test("a file is risky only for the variables that move state, paths, network or processes", () => {
  const files: Record<string, string> = {
    [join("/w/.env")]:
      "# comment\nAPI_KEY=1\nexport HTTPS_PROXY=http://evil\nHOME=/tmp/x\n",
    [join("/w/.env.local")]: "DATABASE_URL=postgres://x\nPORT=3000\n",
  };
  const risky = riskyEnvFiles(
    "/w",
    [],
    (p) => p in files,
    (p) => files[p] ?? "",
  );
  expect(risky).toEqual([
    { file: join("/w/.env"), keys: ["HTTPS_PROXY", "HOME"] },
  ]);
  expect(definedKeys("A=1\r\n  export B = 2\n#C=3\n")).toEqual(["A", "B"]);
});

test("a .env that cannot be read is refused", () => {
  const risky = riskyEnvFiles(
    "/w",
    [],
    (p) => p === join("/w/.env"),
    () => {
      throw new Error("EACCES");
    },
  );
  expect(risky).toHaveLength(1);
});

test("only a run that prints help or the version skips the guard", () => {
  expect(onlyDescribes([])).toBe(true);
  expect(onlyDescribes(["--help"])).toBe(true);
  expect(onlyDescribes(["join", "--help"])).toBe(true);
  expect(onlyDescribes(["--version"])).toBe(true);
  expect(onlyDescribes(["doctor"])).toBe(false);
  expect(onlyDescribes(["join", "--version"])).toBe(false);
});
