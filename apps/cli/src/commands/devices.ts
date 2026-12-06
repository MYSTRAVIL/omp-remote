import { deviceTag } from "@omp-remote/crypto";
import type { PairingStore, Peer } from "@omp-remote/crypto/pairing-store";
import type { CliDeps } from "../deps";
import { openPairingStore } from "./pair";

const USAGE = "usage: omp-remote devices [remove <tag>]";

interface Device {
  tag: string;
  peer: Peer;
}

/** The trusted devices with their tags, oldest first. */
async function trustedDevices(store: PairingStore): Promise<Device[]> {
  return Promise.all(
    store.peers().map(async (peer) => ({
      tag: await deviceTag(peer.publicKey),
      peer,
    })),
  );
}

/** One line per device: its tag, and the day it was paired when known. */
function deviceLine({ tag, peer }: Device): string {
  return peer.pairedAt === undefined
    ? tag
    : `${tag}  paired ${peer.pairedAt.slice(0, 10)}`;
}

/**
 * The one device whose tag starts with `prefix`. Throws what to do when none
 * does, or when several do.
 */
function matchDevice(devices: Device[], prefix: string): Device {
  const found = devices.filter((d) => d.tag.startsWith(prefix));
  const [only] = found;
  if (only !== undefined && found.length === 1) return only;
  if (found.length === 0)
    throw new Error(
      `no paired device has a tag starting with ${prefix}; \`omp-remote devices\` lists them`,
    );
  throw new Error(
    `${prefix} starts the tags of ${found.length} devices (${found.map((d) => d.tag).join(", ")}); give more of the tag`,
  );
}

/**
 * `omp-remote devices`: list the devices this machine's `pairing.json`
 * trusts, oldest first. `devices remove <tag>` stops trusting one; a unique
 * tag prefix is enough. The running agent reloads the file, so it stops
 * serving the device within a few seconds and that device shows "no longer
 * paired".
 */
export async function devices(args: string[], deps: CliDeps): Promise<number> {
  // No parseArgs: a tag is base64url and may start with "-".
  const [verb, tag, ...extra] = args;
  if (verb !== undefined && (verb !== "remove" || tag === undefined))
    throw new Error(USAGE);
  if (extra.length > 0) throw new Error(USAGE);

  const store = openPairingStore(deps);
  await store.load();
  const trusted = await trustedDevices(store);

  if (verb === undefined) {
    if (trusted.length === 0) {
      deps.print(
        "No device is paired with this machine; `omp-remote pair` adds one.",
      );
      return 0;
    }
    for (const device of trusted) deps.print(deviceLine(device));
    return 0;
  }

  const target = matchDevice(trusted, tag ?? "");
  await store.remove(target.peer.id);
  deps.print(`Removed device ${target.tag}.`);
  deps.print(
    'The running agent stops serving it within a few seconds, and that device then shows "no longer paired" for this machine.',
  );
  if (trusted.length === 1)
    deps.print(
      "No device is paired with this machine now; `omp-remote pair` adds one.",
    );
  return 0;
}
