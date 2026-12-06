import { expect, test } from "bun:test";
import {
  CLIENT_PROTOCOL,
  clientTokenOffered,
  offeredProtocols,
} from "@omp-remote/protocol";
import { browserSocket } from "../src/core/client";
import { relayDial } from "../src/core/relay-dial";

// Shaped as the relay mints one: base64url payload `.` base64url signature.
const TOKEN = "eyJzdWIiOiJvd25lciIsImlhdCI6MX0.Zm9v-YmFy_YmF6";

test("the app dials /client with no token in the URL and offers the token as a subprotocol", () => {
  expect(relayDial("https://relay.example", TOKEN)).toEqual({
    url: "wss://relay.example/client",
    protocols: [CLIENT_PROTOCOL, `${CLIENT_PROTOCOL}.${TOKEN}`],
  });
  expect(relayDial("http://relay.local:8080", TOKEN).url).toBe(
    "ws://relay.local:8080/client",
  );
});

test("a token that cannot ride as a subprotocol is left out, not thrown on", () => {
  // A browser throws on a protocol outside the HTTP token characters. The
  // relay never issues such a token; it refuses a dial that offers none.
  for (const token of ['bad "token"', "", "tok,en"])
    expect(relayDial("https://relay.example", token).protocols).toEqual([
      CLIENT_PROTOCOL,
    ]);
});

test("the socket the app opens reaches the relay with the token in its protocol header, never in the URL", async () => {
  const seen = Promise.withResolvers<{ path: string; offered: string[] }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      seen.resolve({
        path: `${url.pathname}${url.search}`,
        offered: offeredProtocols(req.headers.get("sec-websocket-protocol")),
      });
      return srv.upgrade(req, {
        headers: { "Sec-WebSocket-Protocol": CLIENT_PROTOCOL },
      })
        ? undefined
        : new Response("expected websocket upgrade", { status: 426 });
    },
    websocket: { message() {} },
  });
  try {
    const { url, protocols } = relayDial(
      `http://127.0.0.1:${server.port}`,
      TOKEN,
    );
    const socket = browserSocket(url, protocols);
    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    socket.onOpen(() => opened.resolve());
    socket.onClose((code) => {
      opened.reject(new Error(`closed ${code} before it opened`));
      closed.resolve();
    });
    await opened.promise;
    // Closed before the server stops: an open client socket then has crashed Bun.
    socket.close();
    await closed.promise;
    const { path, offered } = await seen.promise;
    expect(path).toBe("/client");
    expect(offered).toEqual([CLIENT_PROTOCOL, `${CLIENT_PROTOCOL}.${TOKEN}`]);
    expect(clientTokenOffered(offered)).toBe(TOKEN);
  } finally {
    server.stop(true);
  }
});
