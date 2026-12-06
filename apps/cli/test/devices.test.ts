import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { secretPaths } from "@omp-remote/config";
import { deviceTag, newIdentity } from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import { z } from "zod";
import { main } from "../src/main";
import { cleanUp, cliDeps, freshState } from "./helpers/cli";

beforeEach(async () => {
  await freshState();
});
afterEach(cleanUp);

interface Trusted {
  id: string;
  tag: string;
}

/** Trust one more device, paired at `pairedAt` (the store defaults it to now). */
async function trustDevice(pairedAt?: string): Promise<Trusted> {
  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  const { publicKey } = await newIdentity();
  await store.trust({
    id: publicKey,
    publicKey,
    ...(pairedAt === undefined ? {} : { pairedAt }),
  });
  return { id: publicKey, tag: await deviceTag(publicKey) };
}

const StoreFile = z.looseObject({
  peers: z.array(z.looseObject({ pairedAt: z.string().optional() })),
});

/** Rewrite pairing.json as an older host left it: no device has a `pairedAt`. */
async function forgetPairingDates(): Promise<void> {
  const file = StoreFile.parse(
    JSON.parse(await readFile(secretPaths.pairing, "utf8")),
  );
  for (const peer of file.peers) Reflect.deleteProperty(peer, "pairedAt");
  await writeFile(secretPaths.pairing, JSON.stringify(file));
}

async function trustedIds(): Promise<string[]> {
  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  return store.peers().map((p) => p.id);
}

test("devices lists each trusted device with its tag and pairing day, oldest first", async () => {
  const first = await trustDevice("2026-11-01T08:30:00.000Z");
  const second = await trustDevice("2026-11-10T21:00:00.000Z");
  const { deps, out } = cliDeps();
  expect(await main(["devices"], deps)).toBe(0);
  expect(out).toEqual([
    `${first.tag}  paired 2026-11-01`,
    `${second.tag}  paired 2026-11-10`,
  ]);
});

test("devices prints just the tag of a device paired before the store kept dates", async () => {
  const old = await trustDevice();
  await forgetPairingDates();
  const { deps, out } = cliDeps();
  expect(await main(["devices"], deps)).toBe(0);
  expect(out).toEqual([old.tag]);
});

test("devices with none paired says how to add one", async () => {
  const { deps, out } = cliDeps();
  expect(await main(["devices"], deps)).toBe(0);
  expect(out).toEqual([
    "No device is paired with this machine; `omp-remote pair` adds one.",
  ]);
});

test("devices remove takes the full tag and leaves the others trusted", async () => {
  const keep = await trustDevice();
  const drop = await trustDevice();
  const { deps, out } = cliDeps();
  expect(await main(["devices", "remove", drop.tag], deps)).toBe(0);
  expect(out[0]).toBe(`Removed device ${drop.tag}.`);
  expect(out[1]).toContain("within a few seconds");
  expect(out[1]).toContain("no longer paired");
  expect(await trustedIds()).toEqual([keep.id]);
});

test("devices remove takes a unique tag prefix", async () => {
  const a = await trustDevice();
  const b = await trustDevice();
  // The shortest prefix of `a` that `b` does not share.
  let length = 1;
  while (b.tag.startsWith(a.tag.slice(0, length))) length += 1;
  const { deps, out } = cliDeps();
  expect(await main(["devices", "remove", a.tag.slice(0, length)], deps)).toBe(
    0,
  );
  expect(out[0]).toBe(`Removed device ${a.tag}.`);
  expect(await trustedIds()).toEqual([b.id]);
});

test("devices remove refuses a prefix that starts several tags, and removes nothing", async () => {
  // Trust devices until two tags start with the same character (a few
  // dozen at most: tags are base64url).
  const byFirst = new Map<string, Trusted>();
  let twins: [Trusted, Trusted] | undefined;
  while (twins === undefined) {
    const next = await trustDevice();
    const seen = byFirst.get(next.tag.slice(0, 1));
    if (seen === undefined) byFirst.set(next.tag.slice(0, 1), next);
    else twins = [seen, next];
  }
  const [a, b] = twins;
  const before = await trustedIds();
  const { deps, err } = cliDeps();
  expect(await main(["devices", "remove", a.tag.slice(0, 1)], deps)).toBe(1);
  expect(err.join(" ")).toContain("give more of the tag");
  expect(err.join(" ")).toContain(a.tag);
  expect(err.join(" ")).toContain(b.tag);
  expect(await trustedIds()).toEqual(before);
});

test("devices remove refuses an unknown tag and names the listing command", async () => {
  await trustDevice();
  const before = await trustedIds();
  const { deps, err } = cliDeps();
  expect(await main(["devices", "remove", "!nope"], deps)).toBe(1);
  expect(err.join(" ")).toContain(
    "no paired device has a tag starting with !nope",
  );
  expect(err.join(" ")).toContain("omp-remote devices");
  expect(await trustedIds()).toEqual(before);
});

test("devices remove of the last device says none is paired now", async () => {
  const only = await trustDevice();
  const { deps, out } = cliDeps();
  expect(await main(["devices", "remove", only.tag], deps)).toBe(0);
  expect(out.at(-1)).toContain("No device is paired with this machine now");
  expect(await trustedIds()).toEqual([]);
});

test("devices rejects a missing tag and an unknown subcommand", async () => {
  for (const args of [["remove"], ["forget", "x"], ["remove", "a", "b"]]) {
    const { deps, err } = cliDeps();
    expect(await main(["devices", ...args], deps)).toBe(1);
    expect(err.join(" ")).toContain("usage: omp-remote devices [remove <tag>]");
  }
});

test("devices remove accepts a tag that starts with a dash", async () => {
  // Mint identities until one has a tag starting with "-" (1 in 64), then trust that one.
  let dashed: Trusted | undefined;
  while (dashed === undefined) {
    const { publicKey } = await newIdentity();
    const tag = await deviceTag(publicKey);
    if (tag.startsWith("-")) dashed = { id: publicKey, tag };
  }
  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  await store.trust({ id: dashed.id, publicKey: dashed.id });
  const { deps, out } = cliDeps();
  expect(await main(["devices", "remove", dashed.tag], deps)).toBe(0);
  expect(out[0]).toBe(`Removed device ${dashed.tag}.`);
  expect(await trustedIds()).not.toContain(dashed.id);
});
