import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COLLAB_PROTO,
  type GuestFrame,
  packEnvelope,
  parseCollabLink,
} from "@oh-my-pi/pi-wire";
import type { UplinkFrame } from "@omp-remote/protocol";
import { connectIpc } from "@omp-remote/protocol/ipc";
import type { CollabSessionSink } from "../src/collab";
import {
  CollabController,
  type CollabHostInfo,
} from "../src/collab/controller";
import type { GuestSocketFactory } from "../src/collab/guest";
import { importRoomKey, seal } from "../src/collab/wire";
import type { AgentDiagnostic } from "../src/diagnostics";
import { AgentService } from "../src/service";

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

function fakeService(ipcSessions: Set<string> = new Set()) {
  const registered = new Set<string>();
  const closed = new Set<string>();
  const unreachable = new Set<string>();
  /** Registrations and closes in the order they happened. */
  const log: string[] = [];
  const emitted: UplinkFrame[] = [];
  const service: CollabSessionSink = {
    registerCollabSession(meta) {
      registered.add(meta.id);
      log.push(`registered:${meta.id}`);
      return {
        emit: (frame) => {
          emitted.push(frame);
          if (frame.t === "bye") log.push(`bye:${meta.id}`);
        },
        snapshot: (frames) => emitted.push(...frames),
        answer: () => {},
        relinking: () => {},
        close: () => {
          closed.add(meta.id);
          log.push(`closed:${meta.id}`);
        },
        retainToolOutput: () => false,
        reachable: (ok) => {
          if (ok) unreachable.delete(meta.id);
          else unreachable.add(meta.id);
        },
      };
    },
    hasIpcSession: (sessionId) => ipcSessions.has(sessionId),
  };
  return { service, registered, closed, unreachable, log, emitted };
}

function fakeLink(): string {
  const secret = crypto.getRandomValues(new Uint8Array(48));
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  return `${roomId}.${Buffer.from(secret).toString("base64url")}`;
}

function host(
  instanceId: string,
  sessionId = `s-${instanceId}`,
  generation = 1,
): CollabHostInfo {
  return {
    instanceId,
    generation,
    sessionId,
    cwd: "/tmp/proj",
    model: "opus",
    sessionName: null,
    pid: 1,
    startedAt: 0,
  };
}

test("attaches newly seen rooms and detaches vanished ones", async () => {
  const { service, registered, closed } = fakeService();
  let hosts: CollabHostInfo[] = [host("A")];
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => false,
  });

  await controller.refresh();
  expect(controller.attached).toEqual(["A"]);
  expect(registered.has("s-A")).toBe(true);

  hosts = [host("A"), host("B")];
  await controller.refresh();
  expect(new Set(controller.attached)).toEqual(new Set(["A", "B"]));

  hosts = [host("B")];
  await controller.refresh();
  expect(controller.attached).toEqual(["B"]);
  expect(closed.has("s-A")).toBe(true);
});

test("attaches newly seen rooms concurrently", async () => {
  const { service } = fakeService();
  let started = 0;
  // Resolves only if both link fetches are in flight before either returns:
  // `release` is held, so neither linkFor can resolve until we let it. A
  // sequential attach would reach `started === 1` and this promise would never
  // settle, timing the test out.
  const bothStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A"), host("B")],
    linkFor: async () => {
      started += 1;
      if (started === 2) bothStarted.resolve();
      await release.promise;
      return fakeLink();
    },
    socketFactory,
    isAlive: () => true,
  });

  const refreshed = controller.refresh();
  await bothStarted.promise;
  release.resolve();
  await refreshed;
  expect(new Set(controller.attached)).toEqual(new Set(["A", "B"]));
});

test("lists a room with its model's catalog id: two providers can serve its model's id", async () => {
  const service = new AgentService({ token: "tok", ipcPath: "unused" });
  const controller = new CollabController({
    service,
    listHosts: async () => [
      {
        ...host("A"),
        model: "qwen3.8:27b",
        modelId: "litellm-local/qwen3.8:27b",
      },
    ],
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => true,
  });
  await controller.refresh();
  expect(service.snapshot().sessions).toEqual([
    expect.objectContaining({
      id: "s-A",
      model: "qwen3.8:27b",
      modelId: "litellm-local/qwen3.8:27b",
    }),
  ]);
  controller.stop();
});

test("keeps a vanished room while its process is alive, detaches once gone", async () => {
  const { service, closed } = fakeService();
  let hosts: CollabHostInfo[] = [host("A")];
  let alive = true;
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => alive,
  });

  await controller.refresh();
  expect(controller.attached).toEqual(["A"]);

  // The room drops out of `omp collab list` transiently, but its process lives.
  hosts = [];
  await controller.refresh();
  expect(controller.attached).toEqual(["A"]); // still bridged and listed
  expect(closed.has("s-A")).toBe(false); // never deregistered

  // Once the process exits, the next refresh detaches it.
  alive = false;
  await controller.refresh();
  expect(controller.attached).toEqual([]);
  expect(closed.has("s-A")).toBe(true);
});

test("a live process whose room stays gone past the grace is listed unreachable until it returns", async () => {
  const { service, unreachable } = fakeService();
  let hosts: CollabHostInfo[] = [host("A")];
  let now = 0;
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => true,
    now: () => now,
  });
  await controller.refresh();
  hosts = [];
  await controller.refresh();
  now = 19_999;
  await controller.refresh();
  expect(unreachable.has("s-A")).toBe(false);
  now = 20_000;
  await controller.refresh();
  expect(unreachable.has("s-A")).toBe(true);
  // `/collab` again: the same room is listed, the session is reachable.
  hosts = [host("A")];
  await controller.refresh();
  expect(unreachable.has("s-A")).toBe(false);
  expect(controller.attached).toEqual(["A"]);
});

/** A room of the test's own: `send` seals a host frame to the guest that
 *  opened its socket last, `leave` closes that socket. */
function room() {
  const link = fakeLink();
  const parsed = parseCollabLink(link);
  if ("error" in parsed) throw new Error(parsed.error);
  let guest: { message(data: Uint8Array): void; close(): void } | undefined;
  const opened = Promise.withResolvers<void>();
  const factory: GuestSocketFactory = () => {
    let onMessage: (data: unknown) => void = () => {};
    let onClose: (reason: string) => void = () => {};
    return {
      send: () => opened.resolve(),
      close: () => {},
      onOpen: (cb) => {
        guest = {
          message: (data) => onMessage(data),
          close: () => onClose("gone"),
        };
        queueMicrotask(cb);
      },
      onClose: (cb) => {
        onClose = cb;
      },
      onMessage: (cb) => {
        onMessage = cb;
      },
      onError: () => {},
      ping: () => {},
      onPong: () => {},
    };
  };
  return {
    link,
    factory,
    opened: opened.promise,
    send: async (frame: object) => {
      const key = await importRoomKey(parsed.key);
      // `seal` is typed for what a guest sends; this is a host's frame.
      const sealed = await seal(key, frame as unknown as GuestFrame);
      guest?.message(packEnvelope(0, sealed));
    },
    leave: () => guest?.close(),
  };
}
const welcomeOf = (isStreaming: boolean) => ({
  t: "welcome",
  proto: COLLAB_PROTO,
  header: {},
  state: { isStreaming, cwd: "/tmp" },
  entryCount: 0,
});
/** Step the event loop until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

test("a room whose guest is in it stays reachable however long discovery misses it, until the guest is out", async () => {
  const { service, unreachable, emitted } = fakeService();
  const joined = room();
  let hosts: CollabHostInfo[] = [host("A")];
  let now = 0;
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => joined.link,
    socketFactory: joined.factory,
    isAlive: () => true,
    now: () => now,
  });
  await controller.refresh();
  await joined.opened;
  await joined.send(welcomeOf(false));
  await until(() => emitted.some((frame) => frame.t === "state"));

  // omp answered one probe too late: discovery leaves it out for a minute.
  hosts = [];
  for (now of [0, 30_000, 60_000]) await controller.refresh();
  expect(unreachable.has("s-A")).toBe(false);

  // `/collab stop`: the room says goodbye.
  await joined.send({ t: "bye", reason: "stopped" });
  await until(() => emitted.some((frame) => frame.t === "bye"));
  await controller.refresh();
  expect(unreachable.has("s-A")).toBe(false);
  now += 20_000;
  await controller.refresh();
  expect(unreachable.has("s-A")).toBe(true);
  controller.stop();
});

test("an omp that died at work ends its session unexpectedly, before the session leaves; one resumed by a new omp already does not", async () => {
  const run = async (resumed: boolean, isStreaming = true) => {
    const { service, log, emitted } = fakeService();
    const working = room();
    const diagnostics: AgentDiagnostic[] = [];
    let hosts: CollabHostInfo[] = [host("A", "s-1")];
    const controller = new CollabController({
      service,
      listHosts: async () => hosts,
      linkFor: async (id) => (id === "A" ? working.link : fakeLink()),
      socketFactory: working.factory,
      isAlive: (pid) => pid !== 1,
      diagnostic: (event) => diagnostics.push(event),
    });
    await controller.refresh();
    await working.opened;
    await working.send(welcomeOf(isStreaming));
    await until(() => emitted.some((frame) => frame.t === "state"));
    hosts = resumed ? [{ ...host("B", "s-1"), pid: 2 }] : [];
    await controller.refresh();
    controller.stop();
    const byes = emitted.filter((frame) => frame.t === "bye");
    const codes = diagnostics.flatMap((event) =>
      event.event === "collab_session_detached" ? [event.code] : [],
    );
    return { log, byes, codes };
  };
  const died = await run(false);
  expect(died.byes).toEqual([{ t: "bye", sessionId: "s-1", unexpected: true }]);
  expect(died.log.slice(0, 3)).toEqual([
    "registered:s-1",
    "bye:s-1",
    "closed:s-1",
  ]);
  expect(died.codes).toEqual(["process-died"]);
  expect((await run(true)).byes).toEqual([]);
  const idle = await run(false, false);
  expect(idle.byes).toEqual([]);
  expect(idle.codes).toEqual(["not-discovered"]);
});

test("an omp that went on without its room and exits later is no crash: nothing told of the run's end", async () => {
  const { service, emitted } = fakeService();
  const lost = room();
  let hosts: CollabHostInfo[] = [host("A")];
  let alive = true;
  const left = Promise.withResolvers<void>();
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => lost.link,
    socketFactory: lost.factory,
    isAlive: () => alive,
    diagnostic: (event) => {
      if (event.event === "collab_session_closed") left.resolve();
    },
  });
  await controller.refresh();
  await lost.opened;
  await lost.send(welcomeOf(true));
  await until(() => emitted.some((frame) => frame.t === "state"));
  // The room ends without a goodbye while its run is open.
  lost.leave();
  await left.promise;
  hosts = [];
  await controller.refresh();
  alive = false;
  await controller.refresh();
  controller.stop();
  expect(emitted.filter((frame) => frame.t === "bye")).toEqual([]);
});

test("a room already attached is not re-attached on the next refresh", async () => {
  const { service } = fakeService();
  let calls = 0;
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A")],
    linkFor: async () => {
      calls++;
      return fakeLink();
    },
    socketFactory,
  });
  await controller.refresh();
  await controller.refresh();
  expect(calls).toBe(1);
  expect(controller.attached).toEqual(["A"]);
});

test("an in-process session switch (new generation) re-attaches to the new room", async () => {
  // omp keeps instanceId for the process lifetime; /new or /resume starts a new
  // room with a bumped generation and the new session id.
  const { service, registered, closed } = fakeService();
  let hosts: CollabHostInfo[] = [host("A", "s-old", 1)];
  let links = 0;
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => {
      links++;
      return fakeLink();
    },
    socketFactory,
    isAlive: () => true,
  });
  await controller.refresh();

  hosts = [host("A", "s-new", 2)];
  await controller.refresh();

  expect(links).toBe(2);
  expect(controller.attached).toEqual(["A"]);
  expect(registered.has("s-new")).toBe(true);
  expect(closed.has("s-old")).toBe(true);
});

// omp 19.2+ moves a session to a new id on a desk rewind and hosts a new room
// for it. The phone follows the move only if its list never lacks both ids.
test("a room whose process moved to another session stays until the new room is registered", async () => {
  const { service, log } = fakeService();
  let hosts: CollabHostInfo[] = [host("A", "s-old", 1)];
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => true,
  });
  await controller.refresh();

  hosts = [host("A", "s-new", 2)];
  await controller.refresh();
  expect(log).toEqual(["registered:s-old", "registered:s-new", "closed:s-old"]);
  expect(controller.attached).toEqual(["A"]);

  // A new room for the same session (omp re-hosting it) still replaces the
  // old registration first.
  hosts = [host("A", "s-new", 3)];
  await controller.refresh();
  expect(log.slice(3)).toEqual(["closed:s-new", "registered:s-new"]);
  expect(controller.attached).toEqual(["A"]);
});

test("a moved room whose new room fails to attach is still detached, and attached later", async () => {
  const { service, log } = fakeService();
  let hosts: CollabHostInfo[] = [host("A", "s-old", 1)];
  let linkFails = false;
  const controller = new CollabController({
    service,
    listHosts: async () => hosts,
    linkFor: async () => {
      if (linkFails) throw new Error("no link");
      return fakeLink();
    },
    socketFactory,
    isAlive: () => true,
  });
  await controller.refresh();

  hosts = [host("A", "s-new", 2)];
  linkFails = true;
  await controller.refresh();
  expect(log).toEqual(["registered:s-old", "closed:s-old"]);
  expect(controller.attached).toEqual([]);

  linkFails = false;
  await controller.refresh();
  expect(log.at(-1)).toBe("registered:s-new");
  expect(controller.attached).toEqual(["A"]);
});

test("skips an excluded session id", async () => {
  const { service, registered } = fakeService();
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A", "self"), host("B")],
    linkFor: async () => fakeLink(),
    socketFactory,
    excludeSessionId: "self",
  });
  await controller.refresh();
  expect(controller.attached).toEqual(["B"]);
  expect(registered.has("self")).toBe(false);
});

test("does not bridge a session the IPC fallback already owns", async () => {
  const { service, registered } = fakeService(new Set(["s-A"]));
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A"), host("B")],
    linkFor: async () => fakeLink(),
    socketFactory,
  });
  await controller.refresh();
  expect(controller.attached).toEqual(["B"]); // A is IPC-bridged, so Collab skips it
  expect(registered.has("s-A")).toBe(false);
});

test("one rejected room lookup does not block healthy rooms and retries later", async () => {
  const { service, registered } = fakeService();
  let rejectA = true;
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A"), host("B")],
    linkFor: async (instanceId) => {
      if (instanceId === "A" && rejectA) throw new Error("room disappeared");
      return fakeLink();
    },
    socketFactory,
  });

  await controller.refresh();
  expect(controller.attached).toEqual(["B"]);
  expect(registered.has("s-A")).toBe(false);
  expect(registered.has("s-B")).toBe(true);

  rejectA = false;
  await controller.refresh();
  expect(new Set(controller.attached)).toEqual(new Set(["A", "B"]));
  expect(registered.has("s-A")).toBe(true);
  controller.stop();
});

test("a discovery failure preserves attached rooms and recovers later", async () => {
  const { service, closed } = fakeService();
  let hosts = [host("A")];
  let rejectDiscovery = false;
  const controller = new CollabController({
    service,
    listHosts: async () => {
      if (rejectDiscovery) throw new Error("registry unavailable");
      return hosts;
    },
    linkFor: async () => fakeLink(),
    socketFactory,
    isAlive: () => false,
  });

  await controller.refresh();
  rejectDiscovery = true;
  await controller.refresh();
  expect(controller.attached).toEqual(["A"]);

  rejectDiscovery = false;
  hosts = [host("B")];
  await controller.refresh();
  expect(controller.attached).toEqual(["B"]);
  expect(closed.has("s-A")).toBe(true);
  controller.stop();
});

test("an unattended room lookup failure leaves the agent service available", async () => {
  const ipcPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\omp-remote-collab-${Math.random().toString(36).slice(2)}`
      : join(
          tmpdir(),
          `omp-remote-collab-${Math.random().toString(36).slice(2)}.sock`,
        );
  const service = new AgentService({
    token: "tok",
    ipcPath,
  });
  await service.start();
  const failed = Promise.withResolvers<void>();
  const controller = new CollabController({
    service,
    listHosts: async () => [host("A")],
    linkFor: async () => {
      throw new Error("room disappeared");
    },
    intervalMs: 60_000,
    diagnostic: (event) => {
      if (event.event === "collab_attach_failed") failed.resolve();
    },
  });

  try {
    controller.start();
    await failed.promise;
    // Still serving: a bridge can register and subscribers see it listed.
    const listed = Promise.withResolvers<void>();
    const unsubscribe = service.subscribe((msg) => {
      if (msg.t === "sessions" && msg.sessions.some((s) => s.id === "live"))
        listed.resolve();
    });
    const bridge = await connectIpc(ipcPath, "tok");
    bridge.send({
      t: "hello",
      token: "tok",
      session: {
        id: "live",
        cwd: "/x",
        project: "x",
        model: "m",
        title: "T",
        pid: 1,
        startedAt: 0,
      },
    });
    await listed.promise;
    unsubscribe();
    bridge.close();
  } finally {
    controller.stop();
    await service.stop();
  }
});

test("repeated discovery failures log once until recovery", async () => {
  const { service } = fakeService();
  const diagnostics: AgentDiagnostic[] = [];
  let failing = true;
  const controller = new CollabController({
    service,
    listHosts: async () => {
      if (failing)
        throw new Error(
          "PRIVATE_DISCOVERY_ERROR token=secret wss://relay/r/room#key",
        );
      return [];
    },
    linkFor: async () => fakeLink(),
    socketFactory,
    diagnostic: (event) => diagnostics.push(event),
  });

  await controller.refresh();
  await controller.refresh();
  await controller.refresh();
  failing = false;
  await controller.refresh();

  expect(diagnostics).toEqual([
    {
      event: "collab_discovery_failed",
      code: "list-failed",
    },
    {
      event: "collab_discovery_recovered",
      suppressedCount: 2,
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_DISCOVERY_ERROR");
  expect(JSON.stringify(diagnostics)).not.toContain("secret");
});

test("repeated room attach failures log once per session until success", async () => {
  const { service } = fakeService();
  const diagnostics: AgentDiagnostic[] = [];
  let failing = true;
  const controller = new CollabController({
    service,
    listHosts: async () => [host("PRIVATE_INSTANCE", "session-a")],
    linkFor: async () => {
      if (failing)
        throw new Error(
          "PRIVATE_ATTACH_ERROR wss://relay.example/r/room#secret",
        );
      return fakeLink();
    },
    socketFactory,
    diagnostic: (event) => diagnostics.push(event),
  });

  await controller.refresh();
  await controller.refresh();
  failing = false;
  await controller.refresh();

  expect(
    diagnostics.filter((event) => event.event === "collab_attach_failed"),
  ).toEqual([
    {
      event: "collab_attach_failed",
      sessionId: "session-a",
      code: "attach-failed",
    },
  ]);
  expect(controller.attached).toEqual(["PRIVATE_INSTANCE"]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_ATTACH_ERROR");
  expect(JSON.stringify(diagnostics)).not.toContain("relay.example");
  controller.stop();
});
