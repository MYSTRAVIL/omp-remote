import { stat } from "node:fs/promises";
import {
  type Identity,
  deviceTag,
  notifyKey,
  serverSessionKeys,
} from "@omp-remote/crypto";
import { PairingStore, type Peer } from "@omp-remote/crypto/pairing-store";
import { type Scheduler, defaultScheduler } from "@omp-remote/protocol";
import type { SecretOptions } from "@omp-remote/protocol/ipc";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";
import type { UplinkDevice } from "./uplink";

/** How often the agent looks at `pairing.json` for devices paired or removed
 *  by another process (`omp-remote pair`, `omp-remote devices remove`). */
export const DEVICE_POLL_MS = 2_000;

/**
 * A file's modification time, size and inode, which change whenever another
 * process rewrites it (an atomic write replaces the inode); `undefined` when
 * the file is missing or cannot be read.
 */
export function fileStamp(path: string): Promise<string | undefined> {
  return stat(path).then(
    (s) => `${s.mtimeMs}:${s.size}:${s.ino}`,
    () => undefined,
  );
}

/** The uplink's view of `peer`, a device the host identity `self` trusts. */
export async function uplinkDevice(
  self: Identity,
  peer: Pick<Peer, "id" | "publicKey">,
): Promise<UplinkDevice> {
  const keys = await serverSessionKeys(self, peer.publicKey);
  return {
    id: peer.id,
    tag: await deviceTag(peer.publicKey),
    keys,
    // The device opens its notices with the same key, from its `rx`.
    notifyKey: await notifyKey(keys.tx),
  };
}

/** Every device `store` trusts, oldest first, as the uplink serves them. */
export function uplinkDevices(store: PairingStore): Promise<UplinkDevice[]> {
  const self = store.self();
  return Promise.all(store.peers().map((peer) => uplinkDevice(self, peer)));
}

/** Whether `next` is `current` again: the same device under the same keys. */
export function sameDevice(current: UplinkDevice, next: UplinkDevice): boolean {
  return (
    current.id === next.id &&
    bytesEqual(current.keys.tx, next.keys.tx) &&
    bytesEqual(current.keys.rx, next.keys.rx)
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface PhoneIdMigration {
  store: PairingStore;
  /** The config's deprecated `agent.phoneId`. */
  phoneId: string | undefined;
  /** Remove `agent.phoneId` from `config.json`. */
  dropPhoneId: () => Promise<void>;
  diagnostic?: AgentDiagnosticSink;
}

/**
 * Carry a config from when an agent served one phone over to serving every
 * trusted device. That agent served the device `agent.phoneId` named when the
 * store trusted it, else the newest; the other devices the store kept were
 * ones it did not serve, such as an identity a phone gave up when it paired
 * again. Serving them now would hand access to whoever still holds one, so
 * the store keeps only the served device, and every device with a `pairedAt`:
 * only the current `pair` stamps one, so such a device was paired by a user
 * running the new CLI while the old agent still ran, and is meant to be
 * served. Then `phoneId` goes from the config, so this runs once. Nothing
 * happens when the config names none.
 */
export async function migratePhoneId(
  migration: PhoneIdMigration,
): Promise<void> {
  const { store, phoneId } = migration;
  if (phoneId === undefined) return;
  const peers = store.peers();
  const served = store.peer(phoneId) ?? peers.at(-1);
  let removed = 0;
  for (const peer of peers)
    if (
      peer.id !== served?.id &&
      peer.pairedAt === undefined &&
      (await store.remove(peer.id))
    )
      removed += 1;
  await migration.dropPhoneId();
  (migration.diagnostic ?? noAgentDiagnostic)({
    event: "uplink_phone_migrated",
    removed,
  });
}

export interface DeviceWatcherConfig {
  /** The pairing store's file, `pairing.json`. */
  path: string;
  secretOptions?: SecretOptions;
  /** The devices served when the watcher starts. */
  devices: readonly UplinkDevice[];
  /** Hears the devices the store trusts whenever they change. */
  onChange: (devices: readonly UplinkDevice[]) => void;
  /** Poll timer source; injected in tests. */
  scheduler?: Scheduler;
  /** Default {@link DEVICE_POLL_MS}. */
  intervalMs?: number;
  diagnostic?: AgentDiagnosticSink;
}

/**
 * Follows `pairing.json` while the agent runs, so a device paired or removed
 * by another process takes effect within seconds, without a restart. Every
 * poll compares the file's modification time, size and inode with the last
 * read; only a change reads the store again. A store that cannot be read or
 * parsed keeps the devices served (a half-replaced or broken file must not
 * drop every device) and is reported once, then read again on the next poll.
 * Each change is logged as counts and device tags, never keys.
 */
export class DeviceWatcher {
  readonly #cfg: DeviceWatcherConfig;
  readonly #scheduler: Scheduler;
  readonly #diagnostic: AgentDiagnosticSink;
  #devices: readonly UplinkDevice[];
  /** The file as last read; `undefined` before the first read. */
  #stamp: string | undefined;
  /** The file as last found unreadable, so it is reported once. */
  #failedStamp: string | undefined;
  #checking: Promise<void> | undefined;
  #cancel: (() => void) | undefined;
  /** Set by `stop()`: a look still in flight then reports nothing. */
  #stopped = false;

  constructor(cfg: DeviceWatcherConfig) {
    this.#cfg = cfg;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
    this.#diagnostic = cfg.diagnostic ?? noAgentDiagnostic;
    this.#devices = cfg.devices;
  }

  /** Report the devices served and begin polling. */
  start(): void {
    if (this.#cancel !== undefined) return;
    this.#stopped = false;
    this.#diagnostic({
      event: "uplink_devices",
      devices: this.#devices.length,
      added: this.#devices.map((d) => d.tag),
      removed: [],
    });
    this.#cancel = this.#scheduler.setInterval(
      () => void this.check(),
      this.#cfg.intervalMs ?? DEVICE_POLL_MS,
    );
  }

  /** Stop polling. A look already running changes nothing and calls no
   *  `onChange`. */
  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }

  /** Look at the store once; a look already running is joined, not doubled. */
  check(): Promise<void> {
    this.#checking ??= this.#check().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async #check(): Promise<void> {
    const stamp = await fileStamp(this.#cfg.path);
    if (stamp !== undefined && stamp === this.#stamp) return;
    // Never `load()` a missing file: that would mint a new host identity.
    const next =
      stamp === undefined
        ? undefined
        : await this.#read().catch(() => undefined);
    if (this.#stopped) return;
    if (next === undefined) {
      const failed = stamp ?? "missing";
      if (failed !== this.#failedStamp)
        this.#diagnostic({
          event: "uplink_devices_failed",
          code: "load-failed",
        });
      this.#failedStamp = failed;
      return;
    }
    this.#stamp = stamp;
    this.#failedStamp = undefined;
    const before = new Map(this.#devices.map((d) => [d.tag, d]));
    const after = new Map(next.map((d) => [d.tag, d]));
    const added: string[] = [];
    const removed: string[] = [];
    for (const [tag, device] of after) {
      const was = before.get(tag);
      if (was === undefined) added.push(tag);
      // The same device under other keys (the host identity changed).
      else if (!sameDevice(was, device)) {
        removed.push(tag);
        added.push(tag);
      }
    }
    for (const tag of before.keys()) if (!after.has(tag)) removed.push(tag);
    if (added.length === 0 && removed.length === 0) return;
    this.#devices = next;
    this.#diagnostic({
      event: "uplink_devices",
      devices: next.length,
      added,
      removed,
    });
    this.#cfg.onChange(next);
  }

  async #read(): Promise<UplinkDevice[]> {
    const store = new PairingStore(this.#cfg.path, this.#cfg.secretOptions);
    await store.load();
    return uplinkDevices(store);
  }
}
