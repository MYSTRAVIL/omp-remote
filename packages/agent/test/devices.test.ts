import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clientSessionKeys,
  deviceTag,
  newIdentity,
  notifyKey,
} from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import {
  DEVICE_POLL_MS,
  DeviceWatcher,
  migratePhoneId,
  uplinkDevice,
  uplinkDevices,
} from "../src/devices";
import type { AgentDiagnostic } from "../src/diagnostics";
import type { UplinkDevice } from "../src/uplink";
import { ManualScheduler } from "./manual-scheduler";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** A pairing store in a fresh directory trusting `count` new devices. */
async function storeWith(count: number): Promise<{
  path: string;
  store: PairingStore;
}> {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-devices-"));
  dirs.push(dir);
  const path = join(dir, "pairing.json");
  const store = new PairingStore(path);
  await store.load();
  for (let i = 0; i < count; i++) await trustNew(store);
  return { path, store };
}

/** Trust a new device in `store`, as `omp-remote pair` does; its id. */
async function trustNew(store: PairingStore): Promise<string> {
  const device = await newIdentity();
  await store.trust({ id: device.publicKey, publicKey: device.publicKey });
  return device.publicKey;
}

/** Rewrite the file as a store from before `pairedAt` kept it, and load it. */
async function undate(path: string, store: PairingStore): Promise<void> {
  const raw = JSON.parse(await readFile(path, "utf8")) as {
    peers: { id: string; publicKey: string; pairedAt?: string }[];
  };
  for (const peer of raw.peers) peer.pairedAt = undefined;
  await writeFile(path, JSON.stringify(raw));
  await store.load();
}

/** A watcher over `path` that starts from `devices`, recording what it reports. */
function watch(path: string, devices: readonly UplinkDevice[]) {
  const changes: (readonly UplinkDevice[])[] = [];
  const diagnostics: AgentDiagnostic[] = [];
  const scheduler = new ManualScheduler();
  const watcher = new DeviceWatcher({
    path,
    devices,
    onChange: (next) => changes.push(next),
    scheduler,
    diagnostic: (event) => diagnostics.push(event),
  });
  return { watcher, changes, diagnostics, scheduler };
}

test("a device's uplink view holds the keys, tag and notify key the device derives on its side", async () => {
  const host = await newIdentity();
  const phone = await newIdentity();
  const device = await uplinkDevice(host, {
    id: phone.publicKey,
    publicKey: phone.publicKey,
  });
  const phoneKeys = await clientSessionKeys(phone, host.publicKey);
  expect(device.id).toBe(phone.publicKey);
  expect(device.tag).toBe(await deviceTag(phone.publicKey));
  expect(device.keys.tx).toEqual(phoneKeys.rx);
  expect(device.keys.rx).toEqual(phoneKeys.tx);
  expect(device.notifyKey).toEqual(await notifyKey(phoneKeys.rx));
});

test("a config naming a trusted device keeps only it, then loses phoneId", async () => {
  const { path, store } = await storeWith(3);
  await undate(path, store);
  const [, named] = store.peers();
  if (named === undefined) throw new Error("no device");
  const diagnostics: AgentDiagnostic[] = [];
  let dropped = 0;
  await migratePhoneId({
    store,
    phoneId: named.id,
    dropPhoneId: async () => {
      dropped += 1;
    },
    diagnostic: (event) => diagnostics.push(event),
  });
  expect(store.peers().map((peer) => peer.id)).toEqual([named.id]);
  expect(dropped).toBe(1);
  expect(diagnostics).toEqual([{ event: "uplink_phone_migrated", removed: 2 }]);
});

test("a config naming a device the store does not trust keeps the newest, as the one-phone agent served", async () => {
  const { path, store } = await storeWith(2);
  await undate(path, store);
  const newest = store.peers().at(-1);
  let dropped = 0;
  await migratePhoneId({
    store,
    phoneId: "phone-gone",
    dropPhoneId: async () => {
      dropped += 1;
    },
  });
  expect(store.peers()).toEqual(newest === undefined ? [] : [newest]);
  expect(dropped).toBe(1);
});

test("a config naming no device changes nothing", async () => {
  const { store } = await storeWith(2);
  const before = store.peers();
  const diagnostics: AgentDiagnostic[] = [];
  await migratePhoneId({
    store,
    phoneId: undefined,
    dropPhoneId: () => Promise.reject(new Error("must not run")),
    diagnostic: (event) => diagnostics.push(event),
  });
  expect(store.peers()).toEqual(before);
  expect(diagnostics).toEqual([]);
});

test("a device paired with a date, by the new CLI under the old agent, survives the migration", async () => {
  const { path, store } = await storeWith(3);
  await undate(path, store);
  const [first] = store.peers();
  if (first === undefined) throw new Error("no device");
  // The new `pair`, run while the old agent still served `first`.
  const stamped = await trustNew(store);
  await migratePhoneId({
    store,
    phoneId: first.id,
    dropPhoneId: async () => {},
  });
  expect(store.peers().map((peer) => peer.id)).toEqual([first.id, stamped]);
});

test("the watcher reports the devices served at start and looks at the store every 2 s", async () => {
  const { path, store } = await storeWith(2);
  const devices = await uplinkDevices(store);
  const { watcher, diagnostics, scheduler } = watch(path, devices);
  watcher.start();
  expect(diagnostics).toEqual([
    {
      event: "uplink_devices",
      devices: 2,
      added: devices.map((device) => device.tag),
      removed: [],
    },
  ]);
  expect([...scheduler.intervals.values()]).toEqual([DEVICE_POLL_MS]);
  watcher.stop();
  expect(scheduler.intervals.size).toBe(0);
});

test("a device paired or removed by another process reaches the uplink on the next look", async () => {
  const { path, store } = await storeWith(1);
  const devices = await uplinkDevices(store);
  const ids = devices.map((device) => device.id);
  const { watcher, changes, diagnostics, scheduler } = watch(path, devices);
  watcher.start();

  // The first look finds the file as the agent loaded it: no change.
  await watcher.check();
  expect(changes).toEqual([]);

  // `omp-remote pair`, in another process.
  const other = new PairingStore(path);
  await other.load();
  const added = await trustNew(other);
  const addedTag = await deviceTag(added);
  scheduler.tick();
  await watcher.check();
  expect(changes.map((next) => next.map((device) => device.id))).toEqual([
    [...ids, added],
  ]);
  expect(diagnostics.at(-1)).toEqual({
    event: "uplink_devices",
    devices: 2,
    added: [addedTag],
    removed: [],
  });

  // `omp-remote devices remove`.
  await other.remove(added);
  await watcher.check();
  expect(changes.at(-1)?.map((device) => device.id)).toEqual(ids);
  expect(diagnostics.at(-1)).toEqual({
    event: "uplink_devices",
    devices: 1,
    added: [],
    removed: [addedTag],
  });
});

test("a store that cannot be read keeps the devices served, is reported once, and is read again once fixed", async () => {
  const { path, store } = await storeWith(1);
  const devices = await uplinkDevices(store);
  const ids = devices.map((device) => device.id);
  const { watcher, changes, diagnostics } = watch(path, devices);
  const good = await readFile(path, "utf8");

  await writeFile(path, "{ not json");
  await watcher.check();
  await watcher.check();
  expect(changes).toEqual([]);
  expect(diagnostics).toEqual([
    { event: "uplink_devices_failed", code: "load-failed" },
  ]);

  await writeFile(path, good);
  await watcher.check();
  expect(changes).toEqual([]);
  const added = await trustNew(store);
  await watcher.check();
  expect(changes.at(-1)?.map((device) => device.id)).toEqual([...ids, added]);
});

test("a missing store is reported and never created, which would mint a new host identity", async () => {
  const { path, store } = await storeWith(1);
  const devices = await uplinkDevices(store);
  const { watcher, changes, diagnostics } = watch(path, devices);
  await rm(path);
  await watcher.check();
  expect(changes).toEqual([]);
  expect(diagnostics).toEqual([
    { event: "uplink_devices_failed", code: "load-failed" },
  ]);
  expect(await Bun.file(path).exists()).toBe(false);
});

test("stop() makes a look already running report nothing", async () => {
  const { path, store } = await storeWith(1);
  const devices = await uplinkDevices(store);
  const { watcher, changes, diagnostics } = watch(path, devices);
  watcher.start();
  const before = diagnostics.length;
  await trustNew(store);
  const look = watcher.check();
  watcher.stop();
  await look;
  expect(changes).toEqual([]);
  expect(diagnostics).toHaveLength(before);
});
