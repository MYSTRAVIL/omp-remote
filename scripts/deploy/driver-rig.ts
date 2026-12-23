/**
 * Test rig for the deploy drivers (`deployWeb`, `deployAggregator`): a real
 * git repo for the gate, a fake `ssh` (./fake-ssh.ts), a fake public site, and
 * a fake checkout whose `build.ts` writes a small `dist/`. Everything the
 * driver does lands in one timeline, so a test can assert the order of steps.
 * Nothing here reaches a network or a real host.
 */
import { onTestFinished, spyOn } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Remote } from "./common";
import type { atCommit, requireTests } from "./worktree";

export function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  const proc = Bun.spawnSync(
    ["git", ...identity, "-c", "commit.gpgsign=false", ...args],
    { cwd, windowsHide: true },
  );
  if (!proc.success) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

/** A temp folder, removed when the test ends. */
export async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "omp-deploy-t-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** What the fake ssh logged for one call. */
export interface SshCall {
  kind: "upload" | "script" | "rm" | "other";
  host: string;
  command: string[];
  /** What the call read from stdin. */
  stdin: Uint8Array;
}

/** What the public site answers per path; an array answers one entry per request, then repeats its last. */
export type Site = Record<string, string | string[] | number>;

export interface BuildFiles {
  /** `web`: a Vite-like `dist/`; `aggregator`: the linux binary. */
  kind: "web" | "aggregator";
  /** The build exits 1 instead. */
  fails?: boolean;
  /** The commit's deploy script, as it is piped to the box. */
  script: string;
}

export interface Rig {
  /** A repo on `master` with one commit. */
  repo: string;
  /** Its HEAD. */
  commit: string;
  /** The build id the drivers derive from it. */
  sha: string;
  site: Site;
  /** Tests the commit: they pass until a test sets this. */
  testsFail: boolean;
  /** The commits the drivers asked a checkout of. */
  checkedOut: string[];
  /** The binary the fake aggregator build writes. */
  binary: Uint8Array<ArrayBuffer>;
  /** Steps in the order they ran, one line each. */
  timeline(): string[];
  calls(): SshCall[];
  remote(failing?: "upload" | "script", uploadPath?: string): Remote;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  checkout: typeof atCommit;
  tests: typeof requireTests;
  /** Use `files` for the fake checkout. */
  buildWith(files: BuildFiles): void;
}

const FAKE_SSH = join(dirname(import.meta.path), "fake-ssh.ts");
// Not valid UTF-8 and not repetitive, so a mangled upload shows.
const BINARY = new Uint8Array(
  Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256),
);

function buildScript(log: string, files: BuildFiles): string {
  const record = `appendFileSync(${JSON.stringify(log)}, "build" + (process.argv.length > 2 ? " " + process.argv.slice(2).join(" ") : "") + "\\n");`;
  const fails = files.fails ? "process.exit(1);" : "";
  const body =
    files.kind === "web"
      ? `
const preview = process.argv.includes("--preview");
const base = preview ? "/preview/" : "/";
mkdirSync("dist/assets", { recursive: true });
writeFileSync("dist/index.html", '<script src="' + base + 'assets/index-abc123.js"></script>');
writeFileSync("dist/assets/index-abc123.js", "app");
if (!preview) writeFileSync("dist/sw.js", "worker");
`
      : `
mkdirSync("dist", { recursive: true });
writeFileSync("dist/omp-remote-aggregator-bun-linux-x64", Buffer.from(${JSON.stringify(Buffer.from(BINARY).toString("base64"))}, "base64"));
`;
  return `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";\n${record}\n${fails}\n${body}`;
}

/** A rig for one test; its folders go when the test ends. */
export async function rig(): Promise<Rig> {
  const dir = await scratch();
  const repo = join(dir, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "master");
  await writeFile(join(repo, "app.txt"), "committed");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  const commit = git(repo, "rev-parse", "HEAD");
  const sha = git(repo, "rev-parse", "--short", commit);

  const log = join(dir, "timeline.log");
  appendFileSync(log, "");
  const record = (line: string): void => appendFileSync(log, `${line}\n`);
  const lines = (): string[] =>
    readFileSync(log, "utf8").split("\n").filter(Boolean);

  let files: BuildFiles = {
    kind: "web",
    script: "# deploy script of the commit\n",
  };
  const state: Rig = {
    repo,
    commit,
    sha,
    site: {},
    testsFail: false,
    checkedOut: [],
    binary: BINARY,
    timeline: () =>
      lines().map((line) => {
        if (!line.startsWith("{")) return line;
        const { kind } = JSON.parse(line) as { kind: string };
        return `ssh ${kind}`;
      }),
    calls: () =>
      lines()
        .filter((line) => line.startsWith("{"))
        .map((line) => {
          const raw = JSON.parse(line) as Omit<SshCall, "stdin"> & {
            stdin: string;
          };
          return { ...raw, stdin: readFileSync(raw.stdin) };
        }),
    remote: (failing, uploadPath) => ({
      ssh: [
        process.execPath,
        FAKE_SSH,
        "--log",
        log,
        ...(failing ? ["--fail", failing] : []),
        ...(uploadPath ? ["--path", uploadPath] : []),
      ],
      host: "box.example.test",
    }),
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      record(`fetch ${init?.method ?? "GET"} ${path}`);
      const answer = state.site[path];
      const body = Array.isArray(answer)
        ? answer.length > 1
          ? answer.shift()
          : answer[0]
        : answer;
      if (typeof body === "string") return new Response(body);
      return new Response("", { status: body ?? 404 });
    },
    checkout: async (_repoRoot, atCommitSha, use) => {
      record("checkout");
      state.checkedOut.push(atCommitSha);
      const checkout = await mkdtemp(join(dir, "checkout-"));
      const app = files.kind === "web" ? "web" : "aggregator";
      await mkdir(join(checkout, "apps", app), { recursive: true });
      await writeFile(
        join(checkout, "apps", app, "build.ts"),
        buildScript(log, files),
      );
      await mkdir(join(checkout, "scripts", "deploy"), { recursive: true });
      const name = files.kind === "web" ? "web" : "aggregator";
      await writeFile(
        join(checkout, "scripts", "deploy", `deploy-${name}.sh`),
        files.script,
      );
      return use(checkout);
    },
    tests: async () => {
      record("tests");
      if (state.testsFail) throw new Error("tests failed");
    },
    buildWith: (next) => {
      files = next;
    },
  };
  return state;
}

/** Keep a deploy's console output out of the test report, and collect it. */
export function quiet(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    spyOn(console, "log").mockImplementation((...a) => {
      out.push(a.join(" "));
    }),
    spyOn(console, "error").mockImplementation((...a) => {
      err.push(a.join(" "));
    }),
    spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    }),
  ];
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return { out, err };
}
