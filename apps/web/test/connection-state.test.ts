import { describe, expect, test } from "bun:test";
import {
  CONNECTION_STATUS_TEXT,
  connectionStatus,
  decideSend,
} from "../src/core/connection-state";

describe("connectionStatus", () => {
  test("the dot tells the first connect from a redial, and no network beats both", () => {
    const status = (
      relay: "connected" | "connecting" | "offline",
      connectedOnce: boolean,
      networkOnline: boolean,
    ) =>
      connectionStatus({
        relay,
        connectedOnce,
        networkOnline,
        checking: false,
      });
    expect(status("connecting", false, true)).toBe("connecting");
    expect(status("offline", true, true)).toBe("reconnecting");
    expect(status("connecting", false, false)).toBe("offline");
    expect(status("offline", true, false)).toBe("offline");
    expect(status("connected", true, true)).toBe("connected");
  });

  test("an open link a control frame waits for is being checked; a down one says so instead", () => {
    const held = { connectedOnce: true, networkOnline: true, checking: true };
    expect(connectionStatus({ ...held, relay: "connected" })).toBe("checking");
    expect(CONNECTION_STATUS_TEXT.checking).toBe("Checking connection…");
    expect(connectionStatus({ ...held, relay: "offline" })).toBe(
      "reconnecting",
    );
    expect(
      connectionStatus({ ...held, relay: "offline", networkOnline: false }),
    ).toBe("offline");
  });
});

describe("decideSend", () => {
  test("an offline machine blocks the send and names the machine", () => {
    const decision = decideSend({ machine: { label: "Desk", offline: true } });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.notice).toContain("Desk");
  });

  test("an online machine may be sent to", () => {
    expect(
      decideSend({ machine: { label: "Desk", offline: false } }).allowed,
    ).toBe(true);
  });

  test("a session whose machine the tree does not list is not blocked", () => {
    expect(decideSend({ machine: undefined }).allowed).toBe(true);
  });
});
