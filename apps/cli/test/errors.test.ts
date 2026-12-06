import { expect, test } from "bun:test";
import { actionable } from "../src/errors";

test("a port already in use says the service may be running and how to stop it", () => {
  const say = actionable("Failed to start server. Is port 8788 in use?");
  expect(say).toContain("port 8788");
  expect(say).toContain("omp-remote uninstall");
});

test("a second host-agent on the same computer is explained, not a bare code", () => {
  const say = actionable("host-agent failed to start: ipc-endpoint-in-use");
  expect(say).not.toContain("ipc-endpoint-in-use");
  expect(say).toContain("omp-remote uninstall");
});

test("Bun's connection failure points at the server and the firewall", () => {
  const say = actionable(
    "Unable to connect. Is the computer able to access the url?",
  );
  expect(say).toContain("omp-remote run");
  expect(say).toContain("firewall");
});

test("any other message is left as it is", () => {
  expect(actionable("invalid machine name")).toBe("invalid machine name");
});
