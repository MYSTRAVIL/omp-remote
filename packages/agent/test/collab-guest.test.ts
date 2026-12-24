import { expect, test } from "bun:test";
import { type GuestFrame, packEnvelope } from "@oh-my-pi/pi-wire";
import type { Scheduler } from "@omp-remote/protocol";
import {
  type CollabCloseCode,
  CollabGuest,
  GUEST_SILENT_TICKS,
  type GuestSocket,
} from "../src/collab/guest";
import { importRoomKey, seal } from "../src/collab/wire";

/** A control link for a fresh random room key + write token. */
function controlLink(): { link: string; key: Uint8Array<ArrayBuffer> } {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const secret = new Uint8Array(48);
  secret.set(key, 0);
  secret.set(crypto.getRandomValues(new Uint8Array(16)), 32);
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  return {
    link: `${roomId}.${Buffer.from(secret).toString("base64url")}`,
    key,
  };
}

async function openEnvelope(
  raw: Uint8Array<ArrayBuffer>,
  env: Uint8Array,
): Promise<unknown> {
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "decrypt",
  ]);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: env.slice(4, 16) },
    key,
    env.slice(16),
  );
  return JSON.parse(new TextDecoder().decode(pt));
}

/** Behaves like a real WebSocket: `send` throws until the socket is open. */
function strictSocket() {
  let isOpen = false;
  let failSends = false;
  let onOpen: (() => void) | undefined;
  let onMessage: ((data: unknown) => void) | undefined;
  let onPong: (() => void) | undefined;
  let onClose: ((reason: string) => void) | undefined;
  let pings = 0;
  let closed = false;
  const sent: Uint8Array[] = [];
  const socket: GuestSocket = {
    send: (data) => {
      if (!isOpen || failSends)
        throw new Error("InvalidStateError: socket not open");
      sent.push(data);
    },
    close: () => {
      isOpen = false;
      closed = true;
    },
    onOpen: (cb) => {
      onOpen = cb;
    },
    onClose: (cb) => {
      onClose = cb;
    },
    onMessage: (cb) => {
      onMessage = cb;
    },
    onError: () => {},
    ping: () => {
      pings++;
    },
    onPong: (cb) => {
      onPong = cb;
    },
  };
  return {
    socket,
    sent,
    open: () => {
      isOpen = true;
      onOpen?.();
    },
    breakSends: () => {
      failSends = true;
    },
    message: (data: unknown) => onMessage?.(data),
    pong: () => onPong?.(),
    end: () => onClose?.("code 1000"),
    pings: () => pings,
    closed: () => closed,
  };
}

/** Interval scheduler driven by hand: `tick()` runs every live interval once. */
class TickScheduler implements Scheduler {
  readonly #intervals = new Set<() => void>();
  setTimer(): () => void {
    return () => {};
  }
  setInterval(fn: () => void): () => void {
    this.#intervals.add(fn);
    return () => this.#intervals.delete(fn);
  }
  tick(): void {
    for (const fn of [...this.#intervals]) fn();
  }
  get live(): number {
    return this.#intervals.size;
  }
}

test("a frame sent while the socket is connecting goes out after hello", async () => {
  const { link, key } = controlLink();
  const fake = strictSocket();
  const guest = new CollabGuest({ link, socketFactory: () => fake.socket });
  await guest.start();

  guest.send({ t: "abort" });
  fake.open();
  await guest.settled();

  const frames = await Promise.all(fake.sent.map((b) => openEnvelope(key, b)));
  expect(frames).toEqual([
    expect.objectContaining({ t: "hello" }),
    { t: "abort" },
  ]);
});

test("a rejoin says the same hello again on the open socket, after what was queued", async () => {
  const { link, key } = controlLink();
  const fake = strictSocket();
  const guest = new CollabGuest({ link, socketFactory: () => fake.socket });
  await guest.start();
  fake.open();

  guest.send({ t: "abort" });
  guest.rejoin();
  await guest.settled();

  const [hello, abort, again] = await Promise.all(
    fake.sent.map((b) => openEnvelope(key, b)),
  );
  expect(hello).toMatchObject({ t: "hello", writeToken: expect.any(String) });
  expect(abort).toEqual({ t: "abort" });
  expect(again).toEqual(hello);
  expect(fake.closed()).toBe(false);
});

test("a socket that refuses a send closes the guest instead of rejecting", async () => {
  const { link } = controlLink();
  const fake = strictSocket();
  const guest = new CollabGuest({ link, socketFactory: () => fake.socket });
  const closed = Promise.withResolvers<CollabCloseCode>();
  guest.onClose = (code) => closed.resolve(code);
  await guest.start();
  fake.open();
  await guest.settled();

  fake.breakSends();
  guest.send({ t: "abort" });

  expect(await closed.promise).toBe("transport-closed");
  await guest.settled();
  guest.send({ t: "abort" }); // after close: dropped, not thrown
  await guest.settled();
  expect(fake.sent).toHaveLength(1); // only the hello
});

test("a guest whose relay goes silent closes, so the adapter rejoins", async () => {
  const { link } = controlLink();
  const fake = strictSocket();
  const scheduler = new TickScheduler();
  const guest = new CollabGuest({
    link,
    socketFactory: () => fake.socket,
    scheduler,
  });
  const codes: CollabCloseCode[] = [];
  guest.onClose = (code) => codes.push(code);
  await guest.start();
  fake.open();
  await guest.settled();

  // Pongs and frames count as heard: the socket stays up however long it runs.
  for (let i = 0; i < GUEST_SILENT_TICKS * 3; i++) {
    scheduler.tick();
    if (i % 2 === 0) fake.pong();
    else fake.message("relay-control");
  }
  expect(codes).toEqual([]);
  expect(fake.pings()).toBeGreaterThan(0);

  // A half-open socket hears nothing back: the guest drops it.
  for (let i = 0; i < GUEST_SILENT_TICKS; i++) scheduler.tick();
  expect(codes).toEqual(["transport-closed"]);
  expect(fake.closed()).toBe(true);
  expect(scheduler.live).toBe(0);
});

test("what the host sent right before the socket closed is still heard, then the close", async () => {
  const { link, key } = controlLink();
  const fake = strictSocket();
  const guest = new CollabGuest({ link, socketFactory: () => fake.socket });
  const heard: unknown[] = [];
  guest.onFrame = (frame) => heard.push(frame);
  guest.onClose = (code) => heard.push(code);
  await guest.start();
  fake.open();
  await guest.settled();
  // omp's goodbye and its close come in one go: no time to decrypt between.
  const bye = { t: "bye", reason: "exit" };
  // `seal` is typed for what a guest sends; this is a host's frame.
  const sealed = await seal(
    await importRoomKey(key),
    bye as unknown as GuestFrame,
  );
  fake.message(packEnvelope(0, sealed));
  fake.end();
  await guest.settled();
  expect(heard).toEqual([bye, "transport-closed"]);
});

test("stopping a guest stops its keepalive", async () => {
  const { link } = controlLink();
  const fake = strictSocket();
  const scheduler = new TickScheduler();
  const guest = new CollabGuest({
    link,
    socketFactory: () => fake.socket,
    scheduler,
  });
  await guest.start();
  fake.open();
  await guest.settled();
  expect(scheduler.live).toBe(1);
  guest.stop();
  expect(scheduler.live).toBe(0);
});
