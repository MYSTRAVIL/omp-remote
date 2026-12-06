import { ProjectIcon, type ProjectIconsFrame } from "@omp-remote/protocol";
import { z } from "zod";

export const PROJECT_ICONS_KEY = "omp-remote.project-icons";

/** Most icons kept per machine; the ones a frame named longest ago go first. */
const MAX_ICONS_PER_MACHINE = 32;

/**
 * Most characters of JSON the icons take in storage (about 256 KiB). The
 * origin's quota is shared with the session list cache, the drafts and the
 * rest, which must not fail to save for icons: storage keeps the most
 * recently named icons that fit, and this page load keeps the others too.
 */
export const PROJECT_ICONS_STORED_MAX = 256 * 1024;

/** Oldest named first, so a load keeps the order across machines. */
const StoredIcons = z.array(
  z.object({
    machineId: z.string().min(1),
    name: z.string(),
    icon: ProjectIcon,
  }),
);
type StoredIcon = z.infer<typeof StoredIcons>[number];

/** An icon, and when a frame last named it (larger is later). */
interface NamedIcon {
  icon: ProjectIcon;
  named: number;
}

/** The slice of `Storage` the icons need. */
export interface IconStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function storedKey(machineId: string, name: string): string {
  return `${machineId}\0${name}`;
}

/**
 * Each machine's project icons (its `projectIcons` frames) by the heading the
 * session list shows for the project, kept on this device: a cold load draws
 * them with the cached list, and a project with no session listed keeps its
 * icon in New session's list. Roots of one name on one machine share a
 * heading, so they share the first root's icon.
 */
export class ProjectIcons {
  readonly #storage: IconStorage;
  /** By machine, then name, in the order frames last named them. */
  readonly #machines = new Map<string, Map<string, NamedIcon>>();
  /** The last `named` stamp given, across machines. */
  #named = 0;
  /** The icons storage holds now, as {@link storedKey}s. */
  #stored = new Set<string>();

  constructor(storage: IconStorage) {
    this.#storage = storage;
    try {
      const raw = storage.getItem(PROJECT_ICONS_KEY);
      if (raw === null) return;
      const parsed = StoredIcons.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const { machineId, name, icon } of parsed.data) {
        this.#take(machineId).set(name, { icon, named: ++this.#named });
        this.#stored.add(storedKey(machineId, name));
      }
    } catch {
      // Denied storage or malformed JSON: start empty.
    }
  }

  /** The icon of the project a machine lists under `name`, if it has one. */
  icon(machineId: string, name: string): ProjectIcon | undefined {
    return this.#machines.get(machineId)?.get(name)?.icon;
  }

  /**
   * Take a machine's `projectIcons`: a project it names with an icon gets
   * that icon, one it names without loses any it had, and projects it does
   * not name keep theirs. False when no icon changed.
   */
  observe(machineId: string, frame: ProjectIconsFrame): boolean {
    const named = new Map<string, ProjectIcon | undefined>();
    for (const { name, icon } of frame.projects)
      if (named.get(name) === undefined) named.set(name, icon);
    let changed = false;
    // A named icon storage dropped for room may fit again, now it is newest.
    let unstored = false;
    for (const [name, icon] of named) {
      if (icon === undefined) {
        if (this.#machines.get(machineId)?.delete(name)) changed = true;
        continue;
      }
      const icons = this.#take(machineId);
      const had = icons.get(name)?.icon;
      if (had?.type !== icon.type || had.data !== icon.data) changed = true;
      // Named now: the newest, so the last to go.
      icons.delete(name);
      icons.set(name, { icon, named: ++this.#named });
      if (!this.#stored.has(storedKey(machineId, name))) unstored = true;
    }
    const icons = this.#machines.get(machineId);
    if (icons !== undefined)
      for (const name of icons.keys()) {
        if (icons.size <= MAX_ICONS_PER_MACHINE) break;
        icons.delete(name);
        changed = true;
      }
    if (changed || unstored) this.#persist();
    return changed;
  }

  /** Drop a machine forgotten on this device. */
  forget(machineId: string): void {
    if (this.#machines.delete(machineId)) this.#persist();
  }

  /** Drop every machine's icons: a signed-out device keeps no project names. */
  clear(): void {
    this.#machines.clear();
    this.#stored = new Set();
    try {
      this.#storage.removeItem(PROJECT_ICONS_KEY);
    } catch {
      // Denied storage holds nothing to remove.
    }
  }

  #take(machineId: string): Map<string, NamedIcon> {
    let icons = this.#machines.get(machineId);
    if (icons === undefined) {
      icons = new Map();
      this.#machines.set(machineId, icons);
    }
    return icons;
  }

  /** Write the most recently named icons that fit {@link PROJECT_ICONS_STORED_MAX}. */
  #persist(): void {
    const all: (StoredIcon & { named: number })[] = [];
    for (const [machineId, icons] of this.#machines)
      for (const [name, { icon, named }] of icons)
        all.push({ machineId, name, icon, named });
    all.sort((a, b) => b.named - a.named);
    const kept: string[] = [];
    const stored = new Set<string>();
    // The brackets, then each entry and the comma before all but the first.
    let size = 2;
    for (const { machineId, name, icon } of all) {
      const json = JSON.stringify({
        machineId,
        name,
        icon,
      } satisfies StoredIcon);
      const grown = size + json.length + (kept.length > 0 ? 1 : 0);
      if (grown > PROJECT_ICONS_STORED_MAX) break;
      size = grown;
      kept.push(json);
      stored.add(storedKey(machineId, name));
    }
    try {
      this.#storage.setItem(PROJECT_ICONS_KEY, `[${kept.reverse().join(",")}]`);
      this.#stored = stored;
    } catch {
      // Over quota or denied: the in-memory copy still serves this page load.
    }
  }
}
