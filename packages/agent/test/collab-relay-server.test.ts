import { afterEach, expect, test } from "bun:test";
import {
  COLLAB_RELAY_BANNER,
  CollabRelayListenError,
  type CollabRelayServer,
  collabRelayUrl,
  startCollabRelay,
} from "../src/collab/relay-server";

const started: CollabRelayServer[] = [];
const sockets: WebSocket[] = [];

afterEach(() => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const relay of started.splice(0)) relay.stop();
});

function relay(port = 0): CollabRelayServer {
  const server = startCollabRelay({ port });
  started.push(server);
  return server;
}

/** A socket on the relay with every message it receives, in order. */
async function dial(port: number, room: string, role: "host" | "guest") {
  const ws = new WebSocket(`${collabRelayUrl(port)}/r/${room}?role=${role}`);
  ws.binaryType = "arraybuffer";
  sockets.push(ws);
  const received: (string | Uint8Array)[] = [];
  let waiter: PromiseWithResolvers<void> | undefined;
  ws.addEventListener("message", (ev) => {
    received.push(
      typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data),
    );
    waiter?.resolve();
  });
  const open = Promise.withResolvers<void>();
  ws.addEventListener("open", () => open.resolve(), { once: true });
  ws.addEventListener("error", () => open.reject(new Error("dial failed")), {
    once: true,
  });
  await open.promise;
  return {
    ws,
    /** The `n`th message (0-based), once it has arrived. */
    async message(n: number): Promise<string | Uint8Array> {
      while (received.length <= n) {
        waiter = Promise.withResolvers<void>();
        await waiter.promise;
      }
      const msg = received[n];
      if (msg === undefined) throw new Error("no message");
      return msg;
    },
  };
}

const ROOM = "room-0123456789";

test("routes a guest frame to the host under the guest's peer id, and a host broadcast to the guest", async () => {
  const { port } = relay();
  const host = await dial(port, ROOM, "host");
  const guest = await dial(port, ROOM, "guest");
  expect(await host.message(0)).toBe(
    JSON.stringify({ t: "peer-joined", peer: 1 }),
  );

  guest.ws.send(new Uint8Array([0, 0, 0, 0, 7, 8]));
  expect(await host.message(1)).toEqual(new Uint8Array([0, 0, 0, 1, 7, 8]));

  host.ws.send(new Uint8Array([0, 0, 0, 0, 9]));
  expect(await guest.message(0)).toEqual(new Uint8Array([0, 0, 0, 0, 9]));
});

test("answers a plain request with the banner doctor looks for", async () => {
  const { port } = relay();
  const res = await fetch(`http://127.0.0.1:${port}/`);
  expect(res.status).toBe(404);
  expect(await res.text()).toBe(COLLAB_RELAY_BANNER);
});

test("a port another relay holds fails as port-in-use", () => {
  const { port } = relay();
  let failure: unknown;
  try {
    relay(port);
  } catch (err) {
    failure = err;
  }
  expect(failure).toBeInstanceOf(CollabRelayListenError);
  expect(failure instanceof CollabRelayListenError && failure.code).toBe(
    "port-in-use",
  );
});
