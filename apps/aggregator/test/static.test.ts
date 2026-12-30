import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PairingBroker } from "../src/pairing";
import { AggregatorServer } from "../src/server";
import { serveStatic } from "../src/static";
import { tempMachineStore } from "./helpers/machines";

let root: string;
let outside: string;

beforeAll(async () => {
  outside = await mkdtemp(join(tmpdir(), "omp-static-"));
  root = join(outside, "dist");
  await Bun.write(join(root, "index.html"), "<!doctype html>shell");
  await writeFile(join(root, "main.js"), "console.log(1)");
  await writeFile(join(root, "sw.js"), "self");
  await writeFile(join(root, "version.json"), '{"build":"abc1234"}');
  await writeFile(join(outside, "secret.txt"), "nope");
});
afterAll(() => rm(outside, { recursive: true, force: true }));

const get = (path: string, method = "GET") =>
  serveStatic(root, new Request(`http://x${path}`, { method }), path);

test("/ and unknown routes serve the shell", async () => {
  for (const path of ["/", "/machines/box"]) {
    const res = await get(path);
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe("<!doctype html>shell");
  }
});

test("assets are served with their content type", async () => {
  const res = await get("/main.js");
  expect(res?.status).toBe(200);
  expect(res?.headers.get("content-type")).toContain("javascript");
  expect(res?.headers.get("cache-control")).toBeNull();
});

test("the shell, service worker and build id are never cached", async () => {
  for (const path of ["/", "/sw.js", "/version.json"])
    expect((await get(path))?.headers.get("cache-control")).toBe("no-cache");
});

test("every response carries the CSP, frame-ancestors and nosniff", async () => {
  for (const path of ["/", "/main.js", "/sw.js", "/missing.js", "/../x.txt"]) {
    const res = await get(path);
    expect(res?.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = new Map(
      (res?.headers.get("content-security-policy") ?? "")
        .split(";")
        .map((d) => d.trim().split(/\s+/))
        .map(([name = "", ...sources]) => [name, sources]),
    );
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    // No inline or eval'd script: only the libsodium wasm compile is allowed.
    expect(csp.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
  }
});

test("a page a reply embeds runs apart from the app: no origin, framed only by it", async () => {
  await writeFile(join(root, "embed-page.html"), "<!doctype html>embed");
  const csp =
    (await get("/embed-page.html"))?.headers.get("content-security-policy") ??
    "";
  const directives = csp.split("; ");
  expect(directives).toContain("sandbox allow-scripts allow-forms");
  expect(directives).toContain("frame-ancestors 'self'");
  // The app's own files stay out of its reach.
  expect(csp).not.toMatch(/(default|script|style)-src[^;]*'self'/);
});

test("a missing asset is a 404, not the shell", async () => {
  expect((await get("/missing.js"))?.status).toBe(404);
});

test("a missing file under /assets/ or /fonts/ is a 404, never the shell", async () => {
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "assets", "index-live.js"), "live()");
  const live = await get("/assets/index-live.js");
  expect(live?.status).toBe(200);
  expect(await live?.text()).toBe("live()");
  for (const path of [
    "/assets/index-pruned.js",
    "/assets/index-pruned.css",
    "/assets/no-extension",
    "/assets/",
    "/assets/sub/dir",
    "/fonts/gone",
    "/fonts/gone.woff2",
  ]) {
    const res = await get(path);
    expect(res?.status).toBe(404);
    expect(res?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res?.text()).not.toContain("shell");
  }
  // A route that merely starts with the same letters still gets the shell.
  expect((await get("/assetsfoo"))?.status).toBe(200);
});

test("paths outside webRoot are refused", async () => {
  for (const path of [
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/%2e%2e%2fsecret.txt",
    "/..%5csecret.txt",
    "/%00",
  ]) {
    const res = await get(path);
    expect(res?.status).toBe(404);
  }
});

test("only GET and HEAD are handled", async () => {
  expect(await get("/", "POST")).toBeUndefined();
  const head = await get("/main.js", "HEAD");
  expect(head?.status).toBe(200);
  expect(await head?.text()).toBe("");
});

test("the server serves the PWA for unclaimed GETs and keeps API routes", async () => {
  const server = new AggregatorServer({
    port: 0,
    machines: await tempMachineStore(),
    pairing: new PairingBroker(),
    webRoot: root,
  });
  server.start();
  try {
    const base = `http://127.0.0.1:${server.boundPort}`;
    const shell = await fetch(`${base}/machines/box`);
    expect(await shell.text()).toBe("<!doctype html>shell");
    // /pair/result is still the pairing route, not the shell.
    const pair = await fetch(`${base}/pair/result`, {
      method: "POST",
      body: "{}",
    });
    expect(pair.status).toBe(400);
  } finally {
    server.stop();
  }
});
