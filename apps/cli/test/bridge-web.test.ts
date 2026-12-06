import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneBridgeBackups, uninstallBridge } from "../src/service/bridge";
import { renderLinuxUnit, serviceSearchPath } from "../src/service/linux";
import { renderWindowsService } from "../src/service/windows";
import { ensureWebApp, webAppStale } from "../src/web-app";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-remote-bridge-"));
  roots.push(dir);
  return dir;
}

/** A bridge with `backups` unix-second suffixes beside it. */
function bridgeWith(...backups: number[]): { dest: string; dir: string } {
  const dir = temp();
  const dest = join(dir, "omp-remote-bridge.ts");
  writeFileSync(dest, "// bridge");
  for (const at of backups)
    writeFileSync(`${dest}.bak-${at}`, `// bridge ${at}`);
  writeFileSync(join(dir, "other-extension.ts"), "// not ours");
  return { dest, dir };
}

test("only the newest two bridge backups stay; other files are never touched", async () => {
  const { dest, dir } = bridgeWith(100, 300, 200, 400);
  const removed = await pruneBridgeBackups(dest);
  expect(removed.map((p) => p.split(/[\\/]/).pop()).sort()).toEqual([
    "omp-remote-bridge.ts.bak-100",
    "omp-remote-bridge.ts.bak-200",
  ]);
  expect(readdirSync(dir).sort()).toEqual([
    "omp-remote-bridge.ts",
    "omp-remote-bridge.ts.bak-300",
    "omp-remote-bridge.ts.bak-400",
    "other-extension.ts",
  ]);
});

test("uninstalling removes the bridge and leaves one backup", async () => {
  const { dest, dir } = bridgeWith(100, 200, 300);
  expect(await uninstallBridge(dest)).toBe(true);
  expect(readdirSync(dir).sort()).toEqual([
    "omp-remote-bridge.ts.bak-300",
    "other-extension.ts",
  ]);
  expect(await uninstallBridge(dest)).toBe(false);
});

test("Linux: the service PATH names where bun and omp were found, then the system's", () => {
  const search = serviceSearchPath({
    bun: "/home/ada/.bun/bin/bun",
    omp: "/home/ada/.local/bin/omp",
  });
  expect(search).toEqual([
    "/home/ada/.bun/bin",
    "/home/ada/.local/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]);
  const { content } = renderLinuxUnit({
    bunPath: "/home/ada/.bun/bin/bun",
    cliEntry: "/home/ada/omp-remote/apps/cli/src/main.ts",
    stateDir: "/home/ada/.omp-remote",
    home: "/home/ada",
    searchPath: search,
  });
  expect(content).toContain(
    'Environment="PATH=/home/ada/.bun/bin:/home/ada/.local/bin:/usr/local/bin:/usr/bin:/bin"',
  );
});

test("a web build older than its sources is stale; a missing one too", async () => {
  const dir = temp();
  const src = join(dir, "src");
  mkdirSync(src);
  const source = join(src, "main.ts");
  const index = join(dir, "index.html");
  writeFileSync(source, "x");
  writeFileSync(index, "<html>");
  const at = (path: string, seconds: number) =>
    utimesSync(path, seconds, seconds);
  at(source, 1000);
  at(index, 2000);
  expect(await webAppStale(index, [src])).toBe(false);
  // A pull touches a source after the build.
  at(source, 3000);
  expect(await webAppStale(index, [src])).toBe(true);
  expect(await webAppStale(join(dir, "nope.html"), [src])).toBe(true);
});

test("a failed rebuild of a stale web build warns and serves the existing build; a forced rebuild, or a missing build, still throws", async () => {
  const root = temp();
  const index = join(root, "index.html");
  writeFileSync(index, "<html>");
  const printed: string[] = [];
  const failing = {
    root,
    stale: async () => true,
    build: async () => 1,
  };
  const ensure = (force: boolean) =>
    ensureWebApp({
      webRoot: undefined,
      print: (text) => printed.push(text),
      force,
      checkoutBuild: failing,
    });
  await ensure(false);
  expect(printed.join("\n")).toContain("Serving the existing build");
  await expect(ensure(true)).rejects.toThrow("building the web app failed");
  rmSync(index);
  await expect(ensure(false)).rejects.toThrow("building the web app failed");
});

test("with agent.collab on, the service starts the agent in Collab mode so phone-started omp sessions inherit it", () => {
  const linux = {
    bunPath: "/home/ada/.bun/bin/bun",
    cliEntry: "/home/ada/omp-remote/apps/cli/src/main.ts",
    stateDir: "/home/ada/.omp-remote",
    home: "/home/ada",
  };
  expect(renderLinuxUnit(linux).content).not.toContain("OMP_REMOTE_MODE");
  expect(renderLinuxUnit({ ...linux, collab: true }).content).toContain(
    'Environment="OMP_REMOTE_MODE=collab"',
  );
  const home = "C:\\Users\\Ada";
  const windows = {
    bunPath: "C:\\bun\\bun.exe",
    cliEntry: "C:\\src\\omp-remote\\apps\\cli\\src\\main.ts",
    stateDir: `${home}\\.omp-remote`,
    logPath: `${home}\\.omp-remote\\omp-remote.log`,
    home,
    appData: `${home}\\AppData\\Roaming`,
  };
  const supervisor = (collab: boolean) =>
    renderWindowsService({ ...windows, collab }).files[0]?.content ?? "";
  expect(supervisor(false)).not.toContain("OMP_REMOTE_MODE");
  expect(supervisor(true)).toContain('set "OMP_REMOTE_MODE=collab"');
});
