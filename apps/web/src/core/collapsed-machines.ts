import { z } from "zod";

export const COLLAPSED_MACHINES_KEY = "omp-remote.rail.collapsed-machines";

const Stored = z.array(z.string().min(1));

/** The slice of `Storage` the set needs; denied storage only loses persistence. */
export interface CollapsedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The machines folded shut in the session list, kept on this device. */
export class CollapsedMachines {
  readonly #storage: CollapsedStorage;
  readonly #ids = new Set<string>();

  constructor(storage: CollapsedStorage) {
    this.#storage = storage;
    try {
      const raw = storage.getItem(COLLAPSED_MACHINES_KEY);
      const parsed =
        raw === null ? undefined : Stored.safeParse(JSON.parse(raw));
      if (parsed?.success) for (const id of parsed.data) this.#ids.add(id);
    } catch {
      // Denied storage or malformed JSON: every machine starts open.
    }
  }

  has(machineId: string): boolean {
    return this.#ids.has(machineId);
  }

  /** Fold `machineId` shut or open it again; returns whether it is now collapsed. */
  toggle(machineId: string): boolean {
    const collapsed = !this.#ids.delete(machineId);
    if (collapsed) this.#ids.add(machineId);
    try {
      this.#storage.setItem(
        COLLAPSED_MACHINES_KEY,
        JSON.stringify([...this.#ids]),
      );
    } catch {
      // The choice still holds for this page load.
    }
    return collapsed;
  }
}
