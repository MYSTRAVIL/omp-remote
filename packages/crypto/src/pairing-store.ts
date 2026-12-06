import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "@omp-remote/config";
import type { SecretOptions } from "@omp-remote/protocol/ipc";
import { z } from "zod";
import { type Identity, newIdentity } from "./identity";

export interface Peer {
  id: string;
  publicKey: string;
  /** When this device was last paired, ISO 8601; absent for one paired before
   *  the store kept it. */
  pairedAt?: string;
}

const StoreShape = z.object({
  identity: z.object({ publicKey: z.string(), secretKey: z.string() }),
  peers: z.array(
    z.object({
      id: z.string(),
      publicKey: z.string(),
      pairedAt: z.string().optional(),
    }),
  ),
});
type StoreShape = z.infer<typeof StoreShape>;

/**
 * This host's long-term X25519 identity and the devices it trusts, in
 * `pairing.json`. The secret key makes it a secret file: written owner-only
 * (see `writeFileAtomic`), and never silently replaced.
 */
export class PairingStore {
  #path: string;
  #opts: SecretOptions;
  #data: StoreShape | undefined;

  /** `opts.onAclFailure` hears when Windows could not make the file owner-only. */
  constructor(path: string, opts: SecretOptions = {}) {
    this.#path = path;
    this.#opts = opts;
  }

  /**
   * Read the store, minting a fresh identity only when the file does not
   * exist. A file that exists but cannot be read or parsed throws: replacing
   * it would silently drop every paired phone.
   */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.#path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(`cannot read ${this.#path}`, { cause: err });
      this.#data = { identity: await newIdentity(), peers: [] };
      await this.#persist();
      return;
    }
    try {
      this.#data = StoreShape.parse(JSON.parse(raw));
    } catch (err) {
      throw new Error(`${this.#path} is not a valid pairing store`, {
        cause: err,
      });
    }
  }

  #require(): StoreShape {
    if (!this.#data) throw new Error("PairingStore.load() not called");
    return this.#data;
  }

  self(): Identity {
    return this.#require().identity;
  }
  /** Every trusted device, oldest first: the order they were last trusted in. */
  peers(): Peer[] {
    return [...this.#require().peers];
  }
  peer(id: string): Peer | undefined {
    return this.#require().peers.find((p) => p.id === id);
  }
  /** Trust `peer` as the newest device: one trusted before (a device pairing
   *  again) moves to the end of `peers()`, its key replaced. `pairedAt`
   *  defaults to now. The file is read again first, so a change another
   *  process made since `load()` (a device removed or paired meanwhile) is
   *  kept. Throws when the file now holds another identity. */
  async trust(peer: Peer): Promise<void> {
    const data = await this.#reload();
    const trusted = {
      ...peer,
      pairedAt: peer.pairedAt ?? new Date().toISOString(),
    };
    data.peers = [...data.peers.filter((p) => p.id !== peer.id), trusted];
    await this.#persist();
  }
  /** Stop trusting the device `id`; `false` when it was not trusted. Reads
   *  the file again first, like `trust`. */
  async remove(id: string): Promise<boolean> {
    const data = await this.#reload();
    const kept = data.peers.filter((p) => p.id !== id);
    if (kept.length === data.peers.length) return false;
    data.peers = kept;
    await this.#persist();
    return true;
  }

  /**
   * Take the file's current content as this store's data, right before a
   * change, so the change applies to what is on disk and not to what
   * `load()` saw. A missing file keeps the data in memory (the next persist
   * recreates it); an unreadable or invalid one throws, as `load()` does. A
   * file under another identity throws too: a pairing computed with the
   * identity loaded must not be stored under a different one.
   */
  async #reload(): Promise<StoreShape> {
    const loaded = this.#require();
    let raw: string;
    try {
      raw = await readFile(this.#path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return loaded;
      throw new Error(`cannot read ${this.#path}`, { cause: err });
    }
    let fresh: StoreShape;
    try {
      fresh = StoreShape.parse(JSON.parse(raw));
    } catch (err) {
      throw new Error(`${this.#path} is not a valid pairing store`, {
        cause: err,
      });
    }
    if (fresh.identity.publicKey !== loaded.identity.publicKey)
      throw new Error(`${this.#path} now holds a different identity`);
    this.#data = fresh;
    return fresh;
  }

  async #persist(): Promise<void> {
    await writeFileAtomic(
      this.#path,
      JSON.stringify(this.#require(), null, 2),
      this.#opts,
    );
  }
}
