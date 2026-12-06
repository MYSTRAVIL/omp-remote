import { expect, test } from "bun:test";
import {
  SealedWireEnvelope,
  deviceRoute,
  parseRoute,
} from "../src/sealed-wire";

test("the v2 envelope refuses v1 envelopes, unknown kinds and non-counter values", () => {
  const data = {
    route: "m1",
    k: "d",
    e: "epoch",
    c: 3,
    a: "peer",
    n: "nonce",
    ct: "sealed",
  };
  expect(SealedWireEnvelope.safeParse(data).success).toBe(true);
  // v1 carried no epoch or counter. Agent and web roll together: no legacy path.
  expect(
    SealedWireEnvelope.safeParse({ route: "m1", n: "nonce", ct: "sealed" })
      .success,
  ).toBe(false);
  expect(SealedWireEnvelope.safeParse({ ...data, k: "x" }).success).toBe(false);
  for (const c of [-1, 1.5, 2 ** 53, "3"])
    expect(SealedWireEnvelope.safeParse({ ...data, c }).success).toBe(false);
});

test("a device route splits back into its machine and device; a bare machineId has no device", () => {
  // MachineIds may hold dots and dashes; tags hold base64url's `-` and `_`.
  expect(parseRoute(deviceRoute("box.lan-1", "Ab-_9z"))).toEqual({
    machineId: "box.lan-1",
    device: "Ab-_9z",
  });
  expect(parseRoute("box.lan-1")).toEqual({
    machineId: "box.lan-1",
    device: undefined,
  });
});
