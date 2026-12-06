import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scheduler } from "@omp-remote/protocol";
import { CredentialStore } from "../../aggregator/src/credential-store";
import { AggregatorServer } from "../../aggregator/src/server";
import { WebAuthnGate } from "../../aggregator/src/webauthn";
import { tempMachineStore } from "../../aggregator/test/helpers/machines";
import { writeCheapPassword } from "../../aggregator/test/helpers/password";
import { sessionTokenLifetime } from "../src/core/auth";
import {
  type ClientSocket,
  PhoneClient,
  type SignOutReason,
} from "../src/core/client";
import { relayDial } from "../src/core/relay-dial";
import { renewSignIn } from "../src/core/session-check";
import { AppStore } from "../src/core/store";

// The seam the unit tests cannot reach: a real gated relay, a real PhoneClient
// over real sockets, and the renewal route between them, on one shared clock.

const machines = await tempMachineStore();
const SECRET = "session-renewal-full-stack-secret-0123";
const PASSWORD = "session-renewal-full-stack-password";
const SESSION_TTL_SEC = 3600;
const START = 1_700_000_000_000;

// Everything a test spins up, torn down in reverse: sockets before their server.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

/** A gated relay and the clock its gate and the test's clients all read. */
interface Stack {
  http: string;
  clock: { now: number };
}

async function startStack(): Promise<Stack> {
  const dir = await mkdtemp(join(tmpdir(), "omp-renewal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const passwordPath = join(dir, "password.json");
  await writeCheapPassword(passwordPath, PASSWORD, 0);
  const clock = { now: START };
  const gate = new WebAuthnGate(
    {
      rpName: "omp-remote test",
      sessionSecret: SECRET,
      sessionTtlSec: SESSION_TTL_SEC,
      rememberTtlSec: 2_592_000,
      passwordPath,
    },
    await CredentialStore.load(join(dir, "cred.json")),
    () => clock.now,
  );
  const server = new AggregatorServer({
    machines,
    port: 0,
    auth: gate,
    clientRecheckMs: 5,
  });
  server.start();
  cleanups.push(() => server.stop());
  const port = server.boundPort;
  return {
    http: `http://127.0.0.1:${port}`,
    clock,
  };
}

/** Sign in with the password over HTTP and return the session token. */
async function signIn(stack: Stack): Promise<string> {
  const res = await fetch(`${stack.http}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).token;
}

/** Keepalive ticks run only when the test says so; no other timer ever fires. */
class TickScheduler implements Scheduler {
  readonly #intervals = new Set<() => void>();
  setTimer(): () => void {
    return () => {};
  }
  setInterval(fn: () => void): () => void {
    this.#intervals.add(fn);
    return () => {
      this.#intervals.delete(fn);
    };
  }
  tick(): void {
    for (const fn of [...this.#intervals]) fn();
  }
}

/** A real `/client` socket the test can also ping, and see close. */
interface LiveSocket extends ClientSocket {
  /** "pong" while the socket is live, "closed" if it closes first. */
  ping(): Promise<"pong" | "closed">;
  readonly closed: Promise<{ code: number; reason: string }>;
}

function isPong(data: unknown): boolean {
  try {
    return JSON.parse(String(data)).type === "pong";
  } catch {
    return false;
  }
}

/** Open a `/client` socket for `token`, dialled as the app dials; it is
 *  closed with the test. */
function liveSocket(stack: Stack, token: string): LiveSocket {
  const { url, protocols } = relayDial(stack.http, token);
  const ws = new WebSocket(url, protocols);
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  ws.addEventListener("close", (e) =>
    closed.resolve({ code: e.code, reason: e.reason }),
  );
  cleanups.push(async () => {
    ws.close();
    await closed.promise;
  });
  return {
    send: (raw) => ws.send(raw),
    onMessage: (cb) =>
      ws.addEventListener("message", (e) => cb(String(e.data))),
    onOpen: (cb) => ws.addEventListener("open", () => cb()),
    onClose: (cb) => ws.addEventListener("close", (e) => cb(e.code, e.reason)),
    close: () => ws.close(),
    ping: () => {
      const { promise, resolve } = Promise.withResolvers<"pong" | "closed">();
      ws.addEventListener("message", (e) => {
        if (isPong(e.data)) resolve("pong");
      });
      ws.addEventListener("close", () => resolve("closed"), { once: true });
      const send = (): void => ws.send(JSON.stringify({ type: "ping" }));
      if (ws.readyState === WebSocket.CONNECTING)
        ws.addEventListener("open", send, { once: true });
      else if (ws.readyState === WebSocket.OPEN) send();
      else resolve("closed");
      return promise;
    },
    closed: closed.promise,
  };
}

test("a renewed sign-in keeps its open socket past the old token's expiry and dials with the fresh token, while a sign-in that was not renewed is closed 'expired'", async () => {
  const stack = await startStack();
  const { clock } = stack;
  const first = await signIn(stack);
  const lifetime = sessionTokenLifetime(first);
  if (lifetime === undefined) throw new Error("the relay minted a bad token");

  // The app's token, and the sockets its client dials; a renewal replaces the token.
  let current = first;
  const adopted = Promise.withResolvers<string>();
  const sockets: LiveSocket[] = [];
  let connected = Promise.withResolvers<void>();
  const scheduler = new TickScheduler();
  const signedOut: SignOutReason[] = [];
  const client = new PhoneClient(
    () => {
      const socket = liveSocket(stack, current);
      sockets.push(socket);
      return socket;
    },
    [],
    new AppStore(),
    {
      scheduler,
      keepaliveMs: 30_000,
      pongTimeoutMs: 0,
      dialTimeoutMs: 0,
      now: () => clock.now,
      tokenIssuedAt: lifetime.issuedAtMs,
      tokenExpiresAt: lifetime.expiresAtMs,
      onSignedOut: (reason) => signedOut.push(reason),
      onRelayState: (state) => {
        if (state === "connected") connected.resolve();
      },
      renewSession: () =>
        renewSignIn({
          deps: { baseUrl: stack.http, fetch: globalThis.fetch },
          token: () => current,
          adopt: (token) => {
            current = token;
            adopted.resolve(token);
          },
        }),
    },
  );
  cleanups.push(() => client.stop());
  client.start();
  await connected.promise;

  // A second sign-in, a second later and so with a token of its own, never
  // renewed. Its socket opened after the client's, so a recheck round visits
  // the client's socket first.
  clock.now += 1_000;
  const lapsing = liveSocket(stack, await signIn(stack));
  expect(await lapsing.ping()).toBe("pong");

  // Past half the first token's hour, the next keepalive tick renews it.
  clock.now = START + (SESSION_TTL_SEC / 2) * 1000 + 1_000;
  scheduler.tick();
  const renewed = await adopted.promise;
  expect(sessionTokenLifetime(renewed)).toEqual({
    issuedAtMs: clock.now,
    expiresAtMs: clock.now + SESSION_TTL_SEC * 1000,
  });

  // Both first tokens lapse. The relay's recheck ends the sign-in that was not
  // renewed, and says why...
  clock.now = START + SESSION_TTL_SEC * 1000 + 1_000;
  expect(await lapsing.closed).toEqual({ code: 4401, reason: "expired" });
  // ...and leaves the client's socket alone: it opened under the first token,
  // but the relay moved it onto the renewed session.
  const open = sockets[0];
  if (open === undefined) throw new Error("the client never dialled");
  expect(await open.ping()).toBe("pong");
  expect(signedOut).toEqual([]);
  expect(client.relayState).toBe("connected");

  // The next dial presents the fresh token: the first one is expired by now,
  // so the relay would refuse it.
  connected = Promise.withResolvers<void>();
  client.wake();
  await connected.promise;
  expect(sockets).toHaveLength(2);
  expect(signedOut).toEqual([]);
});

test("a sign-in that is not renewed ends as expired when the relay closes its socket at the token's expiry", async () => {
  const stack = await startStack();
  const token = await signIn(stack);
  const connected = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<SignOutReason>();
  // No `tokenExpiresAt`, no keepalive: only the relay can end this sign-in.
  const client = new PhoneClient(
    () => liveSocket(stack, token),
    [],
    new AppStore(),
    {
      scheduler: new TickScheduler(),
      keepaliveMs: 0,
      pongTimeoutMs: 0,
      dialTimeoutMs: 0,
      onSignedOut: (reason) => ended.resolve(reason),
      onRelayState: (state) => {
        if (state === "connected") connected.resolve();
      },
    },
  );
  cleanups.push(() => client.stop());
  client.start();
  await connected.promise;

  stack.clock.now = START + SESSION_TTL_SEC * 1000;
  expect(await ended.promise).toBe("expired");
  expect(client.relayState).toBe("offline");
});
