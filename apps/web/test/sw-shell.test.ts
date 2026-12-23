import { expect, test } from "bun:test";
import { join } from "node:path";
import { PREFS_CACHE, SHELL_CACHE_PREFIX } from "../src/core/sw-caches";

/**
 * The real `src/sw.ts`, bundled as `build.ts` bundles it and run against fake
 * browser globals: the install, activate and fetch handlers as a phone's browser
 * would call them. The build-time constants are parameters of the bundle.
 */
const ORIGIN = "https://app.example.test";
const SHELL_ASSETS = ["/assets/index-b2.js", "/assets/index-b2.css"];
const LAZY_ASSETS = ["/assets/katex-9f.js"];
const FIXED_SHELL = [
  "/",
  "/index.html",
  "/icon.svg",
  "/manifest.webmanifest",
  "/appearance-init.js",
];

const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, "../src/sw.ts")],
  target: "browser",
  define: {
    __OMP_BUILD_ID__: "BUILD_ID",
    __OMP_ASSETS__: "ASSETS",
    __OMP_LAZY_ASSETS__: "LAZY",
  },
});
if (!bundle.success) throw new Error("the service worker does not bundle");
const code = await (bundle.outputs[0]?.text() ?? "");

/** A `Request` that, as in a worker, takes a path relative to the origin. */
class WorkerRequest extends Request {
  constructor(input: string | Request, init?: RequestInit) {
    super(
      typeof input === "string" ? new URL(input, ORIGIN).href : input,
      init,
    );
  }
}

/** Cache Storage: a `put` that can run out of room, an `addAll` that is all or nothing, `match` over every cache. */
class FakeCache {
  readonly entries = new Map<string, Response>();
  full = false;
  constructor(private readonly network: Network) {}

  async addAll(requests: Request[]): Promise<void> {
    const fetched: [string, Response][] = [];
    for (const request of requests) {
      const response = await this.network.fetch(request);
      if (!response.ok)
        throw new TypeError(`${request.url}: ${response.status}`);
      fetched.push([request.url, response]);
    }
    for (const [url, response] of fetched) this.entries.set(url, response);
  }

  async put(request: Request, response: Response): Promise<void> {
    if (this.full) throw new DOMException("quota", "QuotaExceededError");
    this.entries.set(request.url, response);
  }

  async match(
    request: Request | string,
    options?: { ignoreSearch?: boolean },
  ): Promise<Response | undefined> {
    const key = (url: string): string => {
      const parsed = new URL(url, ORIGIN);
      return options?.ignoreSearch
        ? parsed.origin + parsed.pathname
        : parsed.href;
    };
    const wanted = key(typeof request === "string" ? request : request.url);
    for (const [url, response] of this.entries)
      if (key(url) === wanted) return response.clone();
    return undefined;
  }
}

class FakeStorage {
  readonly stores = new Map<string, FakeCache>();
  constructor(private readonly network: Network) {}
  async open(name: string): Promise<FakeCache> {
    const store = this.stores.get(name) ?? new FakeCache(this.network);
    this.stores.set(name, store);
    return store;
  }
  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }
  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
  async match(
    request: Request,
    options?: { ignoreSearch?: boolean },
  ): Promise<Response | undefined> {
    for (const store of this.stores.values()) {
      const hit = await store.match(request, options);
      if (hit) return hit;
    }
    return undefined;
  }
}

/** The network: serves `routes`, or fails as a phone with no signal does. */
class Network {
  offline = false;
  readonly routes = new Map<string, number | string>();
  readonly requested: string[] = [];
  /** How each request asked the browser's HTTP cache to take part. */
  readonly cacheModes: RequestCache[] = [];
  async fetch(input: Request | string): Promise<Response> {
    const request =
      typeof input === "string" ? new WorkerRequest(input) : input;
    this.requested.push(new URL(request.url).pathname);
    this.cacheModes.push(request.cache);
    if (this.offline) throw new TypeError("Failed to fetch");
    const route = this.routes.get(new URL(request.url).pathname);
    if (typeof route === "number") return new Response("", { status: route });
    return new Response(route ?? "", {
      status: route === undefined ? 404 : 200,
    });
  }
}

interface Handlers {
  install: (event: unknown) => void;
  activate: (event: unknown) => void;
  fetch: (event: unknown) => void;
}

/** One worker of build `buildId`, running in the browser `storage`, `network` belong to. */
function startWorker(
  buildId: string,
  storage: FakeStorage,
  network: Network,
  shell = SHELL_ASSETS,
) {
  const handlers = new Map<string, (event: unknown) => void>();
  const log: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    skipWaiting: async () => {
      log.push("skipWaiting");
    },
    clients: {
      claim: async () => {
        log.push(`claim (caches: ${[...storage.stores.keys()].join(", ")})`);
      },
    },
    registration: {},
    navigator: {},
  };
  const silent = { info() {}, warn() {}, error() {}, log() {} };
  new Function(
    "self",
    "caches",
    "fetch",
    "Request",
    "console",
    "BUILD_ID",
    "ASSETS",
    "LAZY",
    code,
  )(
    self,
    storage,
    (request: Request | string) => network.fetch(request),
    WorkerRequest,
    silent,
    buildId,
    shell,
    LAZY_ASSETS,
  );

  /** Fire a lifecycle event; resolves when what the worker passed to `waitUntil` has. */
  async function lifecycle(type: "install" | "activate"): Promise<void> {
    const pending: Promise<unknown>[] = [];
    handlers.get(type)?.({
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    await Promise.all(pending);
  }

  /** A fetch event: the response the worker gives, or undefined when it leaves the request to the network. */
  async function request(
    url: string,
    init: { method?: string } = {},
  ): Promise<Response | undefined> {
    let responded: Promise<Response> | undefined;
    handlers.get("fetch")?.({
      request: new WorkerRequest(url, init),
      respondWith: (p: Promise<Response>) => {
        responded = p;
      },
    });
    return responded;
  }

  return {
    log,
    install: () => lifecycle("install"),
    activate: () => lifecycle("activate"),
    request,
  };
}

/** A browser with a network serving every shell file as "<name> of build <id>". */
function browser(buildId: string) {
  const network = new Network();
  const storage = new FakeStorage(network);
  const serve = (id: string): void => {
    for (const path of [
      ...FIXED_SHELL,
      ...SHELL_ASSETS,
      "/icons/icon-192.png",
      "/icons/badge-96.png",
    ])
      network.routes.set(path, `${path} of build ${id}`);
    network.routes.set("/assets/katex-9f.js", "katex");
  };
  serve(buildId);
  return { network, storage, serve };
}

const text = async (response: Response | undefined): Promise<string> =>
  response ? await response.text() : "(left to the network)";

test("installing precaches the whole shell fresh from the network, under this build's cache name, and then takes over", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();

  const cache = storage.stores.get(`${SHELL_CACHE_PREFIX}b2`);
  const cached = [...(cache?.entries.keys() ?? [])].map(
    (url) => new URL(url).pathname,
  );
  for (const path of [...FIXED_SHELL, ...SHELL_ASSETS])
    expect(cached).toContain(path);
  // Nothing the browser's HTTP cache kept from an older build is copied in.
  expect(network.requested).toEqual(cached);
  expect(new Set(network.cacheModes)).toEqual(new Set(["reload"]));
  expect(worker.log).toEqual(["skipWaiting"]);
});

test("a precache that fails to complete does not replace the working version", async () => {
  const { network, storage, serve } = browser("b1");
  const working = startWorker("b1", storage, network);
  await working.install();
  await working.activate();
  expect(await text(await working.request("/"))).toBe("/ of build b1");

  // Build b2 is published with a file the server lost, and the phone installs it.
  serve("b2");
  network.routes.delete("/assets/index-b2.css");
  const broken = startWorker("b2", storage, network);
  await expect(broken.install()).rejects.toThrow();
  expect(broken.log).not.toContain("skipWaiting");

  // The user still gets build b1's shell, also with no signal.
  network.offline = true;
  expect(await text(await working.request("/"))).toBe("/ of build b1");
  expect(await text(await working.request("/index.html"))).toBe(
    "/index.html of build b1",
  );
  expect(storage.stores.get(`${SHELL_CACHE_PREFIX}b2`)?.entries.size).toBe(0);

  // Likewise when the phone loses its signal during the install.
  const dropped = startWorker("b2", storage, network);
  await expect(dropped.install()).rejects.toThrow();
  expect(dropped.log).toEqual([]);
});

test("activating drops the shells of earlier builds and nothing else", async () => {
  const { network, storage } = browser("b2");
  for (const name of [
    `${SHELL_CACHE_PREFIX}b0`,
    `${SHELL_CACHE_PREFIX}b1`,
    `${SHELL_CACHE_PREFIX}b2`,
    PREFS_CACHE,
    "another-feature-cache",
  ])
    await storage.open(name);
  const prefs = await storage.open(PREFS_CACHE);
  await prefs.put(
    new WorkerRequest("/__prefs/notify-detail"),
    new Response("session"),
  );

  const worker = startWorker("b2", storage, network);
  await worker.activate();

  expect([...storage.stores.keys()].sort()).toEqual(
    [`${SHELL_CACHE_PREFIX}b2`, PREFS_CACHE, "another-feature-cache"].sort(),
  );
  // The user's notification choices survived the update.
  expect(await text(await prefs.match("/__prefs/notify-detail"))).toBe(
    "session",
  );
  // Open apps are taken over once the old shells are gone, not before.
  expect(worker.log).toEqual([
    `claim (caches: ${[...storage.stores.keys()].join(", ")})`,
  ]);
});

test("with no signal the app still opens, also from a notification's /?open= link", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();
  await worker.activate();
  network.offline = true;

  expect(await text(await worker.request("/"))).toBe("/ of build b2");
  expect(await text(await worker.request("/?open=m1%3As1"))).toBe(
    "/ of build b2",
  );
  expect(await text(await worker.request("/index.html"))).toBe(
    "/index.html of build b2",
  );
  expect(await text(await worker.request("/manifest.webmanifest"))).toBe(
    "/manifest.webmanifest of build b2",
  );
});

test("a built asset comes from the cache without touching the network", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();
  await worker.activate();
  network.requested.length = 0;
  // The network has a newer file under the same name: the cached one is the build's.
  network.routes.set("/assets/index-b2.js", "something else");

  expect(await text(await worker.request("/assets/index-b2.js"))).toBe(
    "/assets/index-b2.js of build b2",
  );
  expect(network.requested).toEqual([]);
});

test("the live stream and the account, pairing and push calls are never answered from the cache", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();
  await worker.activate();

  // A shell path with a write method is not the shell.
  expect(await worker.request("/", { method: "POST" })).toBeUndefined();
  expect(
    await worker.request("/index.html", { method: "PUT" }),
  ).toBeUndefined();
  // Paths the app calls on its own origin, and the build announcement.
  for (const path of [
    "/auth/session",
    "/auth/login/options",
    "/pair/claim",
    "/push/vapid",
    "/version.json",
    "/sw.js",
    "/ws",
  ])
    expect(await worker.request(path)).toBeUndefined();
  expect(
    await worker.request("/auth/login/options", { method: "POST" }),
  ).toBeUndefined();
  // Another origin's file of the same name.
  expect(await worker.request("https://other.example.test/")).toBeUndefined();
  expect(
    await worker.request("https://other.example.test/icon.svg"),
  ).toBeUndefined();
  expect(
    await worker.request("https://other.example.test/assets/katex-9f.js"),
  ).toBeUndefined();
});

test("a file only some replies need is kept when first used, then served with no signal", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();
  await worker.activate();
  const katex = "/assets/katex-9f.js";

  expect(await text(await worker.request(katex))).toBe("katex");
  network.offline = true;
  expect(await text(await worker.request(katex))).toBe("katex");
  expect(network.requested.filter((path) => path === katex)).toEqual([katex]);
  // Kept in this build's cache, so the next update drops it with the rest.
  expect(
    storage.stores
      .get(`${SHELL_CACHE_PREFIX}b2`)
      ?.entries.has(`${ORIGIN}${katex}`),
  ).toBe(true);
});

test("a lazy file that failed to load is not kept, and a full cache still gives the page its file", async () => {
  const { network, storage } = browser("b2");
  const worker = startWorker("b2", storage, network);
  await worker.install();
  await worker.activate();
  const katex = "/assets/katex-9f.js";

  // The server answers 404, as when a deploy removed the file: the next load asks again.
  network.routes.set(katex, 404);
  const failed = await worker.request(katex);
  expect(failed?.status).toBe(404);
  network.routes.set(katex, "katex");
  expect(await text(await worker.request(katex))).toBe("katex");

  // A browser out of room for the file.
  const second = browser("b2");
  const other = startWorker("b2", second.storage, second.network);
  await other.install();
  await other.activate();
  const store = await second.storage.open(`${SHELL_CACHE_PREFIX}b2`);
  store.full = true;
  expect(await text(await other.request(katex))).toBe("katex");
});
