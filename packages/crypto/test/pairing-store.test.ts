import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOwnerOnly } from "@omp-remote/protocol/ipc";
import { PairingStore } from "../src/pairing-store";

/** A pairing.json path in a fresh dir, removed when the test ends. */
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "omp-remote-pair-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "pair.json");
}

test("self identity is stable across reload", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  const id1 = a.self().publicKey;
  const b = new PairingStore(p);
  await b.load();
  expect(b.self().publicKey).toBe(id1);
});

test("trusted peer persists across stores", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  await a.trust({ id: "phone", publicKey: "AAAA" });
  const b = new PairingStore(p);
  await b.load();
  expect(b.peer("phone")?.publicKey).toBe("AAAA");
});

test("trust upserts by id, and a device trusted again becomes the newest", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  await a.trust({ id: "phone", publicKey: "AAAA" });
  await a.trust({ id: "tablet", publicKey: "CCCC" });
  await a.trust({ id: "phone", publicKey: "BBBB" });
  expect(a.peer("phone")?.publicKey).toBe("BBBB");
  const b = new PairingStore(p);
  await b.load();
  expect(b.peers().map((peer) => peer.id)).toEqual(["tablet", "phone"]);
  // Each pairing is dated, so `omp-remote devices` can say when.
  expect(Number.isNaN(Date.parse(b.peer("phone")?.pairedAt ?? ""))).toBe(false);
});

test("remove stops trusting one device and keeps the rest", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  await a.trust({ id: "phone", publicKey: "AAAA" });
  await a.trust({ id: "desk", publicKey: "BBBB" });
  expect(await a.remove("phone")).toBe(true);
  expect(await a.remove("phone")).toBe(false);
  const b = new PairingStore(p);
  await b.load();
  expect(b.peers().map((peer) => peer.id)).toEqual(["desk"]);
});

test("a change another process made since load() is kept by the next trust and remove", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  await a.trust({ id: "phone", publicKey: "AAAA" });
  await a.trust({ id: "desk", publicKey: "BBBB" });

  // `pair` loads and waits for its confirmation; meanwhile `devices remove`.
  const pairing = new PairingStore(p);
  await pairing.load();
  const remover = new PairingStore(p);
  await remover.load();
  expect(await remover.remove("phone")).toBe(true);
  await pairing.trust({ id: "tablet", publicKey: "CCCC" });
  const check = new PairingStore(p);
  await check.load();
  expect(check.peers().map((peer) => peer.id)).toEqual(["desk", "tablet"]);

  // And the other way: a second `pair` that finished first is not dropped.
  const late = new PairingStore(p);
  await late.load();
  await check.trust({ id: "watch", publicKey: "DDDD" });
  expect(await late.remove("desk")).toBe(true);
  const final = new PairingStore(p);
  await final.load();
  expect(final.peers().map((peer) => peer.id)).toEqual(["tablet", "watch"]);
});

test("a store whose file went missing since load() writes it again", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  rmSync(p);
  await a.trust({ id: "phone", publicKey: "AAAA" });
  const b = new PairingStore(p);
  await b.load();
  expect(b.self().publicKey).toBe(a.self().publicKey);
  expect(b.peer("phone")?.publicKey).toBe("AAAA");
});

test("trust and remove refuse a file that now holds another identity or cannot be parsed", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  await a.trust({ id: "phone", publicKey: "AAAA" });
  const original = readFileSync(p, "utf8");

  rmSync(p);
  const other = new PairingStore(p);
  await other.load();
  const replaced = readFileSync(p, "utf8");
  await expect(a.trust({ id: "tablet", publicKey: "CCCC" })).rejects.toThrow(p);
  await expect(a.remove("phone")).rejects.toThrow(p);
  expect(readFileSync(p, "utf8")).toBe(replaced);
  expect(replaced).not.toBe(original);

  writeFileSync(p, "{ not json");
  await expect(a.trust({ id: "tablet", publicKey: "CCCC" })).rejects.toThrow(p);
  expect(readFileSync(p, "utf8")).toBe("{ not json");
});

test("a store written before pairing dates loads, its devices undated", async () => {
  const p = tmp();
  const a = new PairingStore(p);
  await a.load();
  const identity = a.self();
  writeFileSync(
    p,
    JSON.stringify({ identity, peers: [{ id: "old", publicKey: "AAAA" }] }),
  );
  const b = new PairingStore(p);
  await b.load();
  expect(b.peer("old")).toEqual({ id: "old", publicKey: "AAAA" });
});

test.skipIf(process.platform !== "win32")(
  "pairing.json is owner-only on Windows: the host secret key is not left to the folder's ACL",
  async () => {
    const p = tmp();
    const failures: string[] = [];
    const a = new PairingStore(p, { onAclFailure: (f) => failures.push(f) });
    await a.load();
    await a.trust({ id: "phone", publicKey: "AAAA" });
    expect(failures).toEqual([]);
    expect(await checkOwnerOnly(p)).toBeUndefined();
  },
);

test("a pairing.json that exists but cannot be parsed fails loudly, never re-minted", async () => {
  const p = tmp();
  writeFileSync(p, "{ not json");
  await expect(new PairingStore(p).load()).rejects.toThrow(p);
  // The file is left for the owner to inspect: the identity was not replaced.
  expect(readFileSync(p, "utf8")).toBe("{ not json");
});
