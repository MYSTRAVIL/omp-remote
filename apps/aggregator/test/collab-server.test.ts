import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { HOST_LIVENESS_MS } from "@omp-remote/protocol";
import { AggregatorServer } from "../src/server";
import { fakeTimers } from "./helpers/fake-timers";
import { tempMachineStore } from "./helpers/machines";

let server: AggregatorServer | undefined;
afterEach(() => {
  server?.stop();
  server = undefined;
});

const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const ROOM_CLOSED = JSON.stringify({ t: "room-closed" });
const PEER_JOINED_1 = JSON.stringify({ t: "peer-joined", peer: 1 });

async function startRelay() {
  const timers = fakeTimers();
  server = new AggregatorServer({
    port: 0,
    machines: await tempMachineStore(),
    collabRelay: true,
    collabScheduler: timers.scheduler,
  });
  server.start();
  return { timers, port: server.boundPort };
}

function envelope(peerId: number, payload: number[]): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, peerId, false);
  out.set(payload, 4);
  return out;
}

function peerOf(data: string | Uint8Array): number {
  if (typeof data === "string") throw new Error(`expected a frame: ${data}`);
  return new DataView(data.buffer, data.byteOffset, 4).getUint32(0, false);
}

/** A Collab peer on Bun's WebSocket client, which answers pings itself, as omp's does. */
function dial(port: number, room: string, role: "host" | "guest") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/r/${room}?role=${role}`);
  ws.binaryType = "arraybuffer";
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  const inbox: (string | Uint8Array)[] = [];
  let waiter: ((message: string | Uint8Array) => void) | undefined;
  ws.addEventListener("open", () => opened.resolve());
  ws.addEventListener("close", (event) => closed.resolve(event.code));
  ws.addEventListener("message", (event) => {
    const message =
      event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : String(event.data);
    const take = waiter;
    waiter = undefined;
    if (take) take(message);
    else inbox.push(message);
  });
  return {
    ws,
    opened: opened.promise,
    /** The close code. */
    closed: closed.promise,
    next(): Promise<string | Uint8Array> {
      const message = inbox.shift();
      if (message !== undefined) return Promise.resolve(message);
      const next = Promise.withResolvers<string | Uint8Array>();
      waiter = next.resolve;
      return next.promise;
    },
    async end(): Promise<void> {
      ws.close();
      await closed.promise;
    },
  };
}

/**
 * A host whose socket went half-open: it completes the upgrade, then never
 * answers anything, which is how a dropped network looks to the relay.
 */
async function silentHost(port: number, room: string) {
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  const upgrade = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const frames: { opcode: number; payload: Uint8Array }[] = [];
  const waiters: { opcode: number; resolve: (payload: Uint8Array) => void }[] =
    [];
  const settle = (): void => {
    for (const waiter of [...waiters]) {
      const index = frames.findIndex((f) => f.opcode === waiter.opcode);
      const frame = frames[index];
      if (!frame) continue;
      frames.splice(index, 1);
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(frame.payload);
    }
  };
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_socket, chunk) {
        buffer = Buffer.concat([buffer, chunk]);
        if (!upgraded) {
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = buffer.subarray(0, end).toString("latin1");
          if (!head.startsWith("HTTP/1.1 101")) {
            upgrade.reject(new Error(head));
            return;
          }
          upgraded = true;
          buffer = buffer.subarray(end + 4);
          upgrade.resolve();
        }
        // Server frames are unmasked, and the relay's control frames are short.
        while (buffer.length >= 2) {
          const length = (buffer[1] ?? 0) & 0x7f;
          if (length > 125) throw new Error("frame too long for this test");
          if (buffer.length < 2 + length) break;
          frames.push({
            opcode: (buffer[0] ?? 0) & 0x0f,
            payload: buffer.subarray(2, 2 + length),
          });
          buffer = buffer.subarray(2 + length);
        }
        settle();
      },
      close() {
        ended.resolve();
      },
    },
  });
  const request = [
    `GET /r/${room}?role=host HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
    "Sec-WebSocket-Version: 13",
  ];
  socket.write(`${request.join("\r\n")}\r\n\r\n`);
  await upgrade.promise;
  return {
    /** The payload of the next frame with `opcode` the relay sends. */
    frame(opcode: number): Promise<Uint8Array> {
      const next = Promise.withResolvers<Uint8Array>();
      waiters.push({ opcode, resolve: next.resolve });
      settle();
      return next.promise;
    },
    async end(): Promise<void> {
      socket.end();
      await ended.promise;
    },
  };
}

function closeCode(payload: Uint8Array): number {
  return new DataView(payload.buffer, payload.byteOffset, 2).getUint16(
    0,
    false,
  );
}

test("a host join for a room whose host answers is refused 4009; the host and its guest stay", async () => {
  const { timers, port } = await startRelay();
  const room = "liveRoom0001";
  const host = dial(port, room, "host");
  await host.opened;
  const guest = dial(port, room, "guest");
  await guest.opened;
  expect(await host.next()).toBe(PEER_JOINED_1);

  const intruder = dial(port, room, "host");
  expect(await intruder.closed).toBe(4009);
  expect(timers.pending).toEqual([]);

  guest.ws.send(envelope(0, [5]));
  expect(peerOf(await host.next())).toBe(1);
  host.ws.send(envelope(0, [6]));
  expect(peerOf(await guest.next())).toBe(0);
  await Promise.all([host.end(), guest.end()]);
});

test("a host that never answers is evicted at the deadline, and the new host takes the room", async () => {
  const { timers, port } = await startRelay();
  const room = "staleRoom001";
  const stale = await silentHost(port, room);
  const guest = dial(port, room, "guest");
  await guest.opened;
  const joined = await stale.frame(OPCODE_TEXT);
  expect(Buffer.from(joined).toString()).toBe(PEER_JOINED_1);

  const host = dial(port, room, "host");
  await host.opened;
  await stale.frame(OPCODE_PING);
  expect(timers.pending).toEqual([HOST_LIVENESS_MS]);
  timers.fire();

  expect(closeCode(await stale.frame(OPCODE_CLOSE))).toBe(1012);
  expect(await guest.next()).toBe(ROOM_CLOSED);
  expect(await guest.closed).toBe(4001);

  const rejoined = dial(port, room, "guest");
  await rejoined.opened;
  expect(await host.next()).toBe(PEER_JOINED_1);
  rejoined.ws.send(envelope(0, [1]));
  expect(peerOf(await host.next())).toBe(1);
  await Promise.all([host.end(), rejoined.end(), stale.end()]);
});
