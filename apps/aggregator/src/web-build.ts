import { type FSWatcher, type WatchEventType, statSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { WebBuildId } from "@omp-remote/protocol";
import { z } from "zod";

/** `<webRoot>/version.json`, the last file `apps/web/build.ts` writes. */
const VersionFile = z.object({ build: WebBuildId });

/** What one read of `version.json` found: the build it names, or why it names none. */
type VersionRead = { build: string } | { problem: string };

/** Windows and macOS file names ignore case, so a configured `webRoot` may differ in case from its entry. */
const CASE_INSENSITIVE =
  process.platform === "win32" || process.platform === "darwin";

/**
 * Follows the web build the server serves, as `<webRoot>/version.json` names
 * it, and calls `onBuild` each time that build changes: once the first read
 * finds one, then the moment a deploy lands. Nothing polls. A watch on
 * `webRoot` sees a rebuild rewrite the file in place. One on its parent sees
 * `webRoot` itself replaced: a symlink flipped onto a new release (a rename
 * there), or the directory deleted and made again. Either leaves the first
 * watch on a directory no longer served.
 *
 * So each event arms the `webRoot` watch afresh, on the directory the path
 * names now, and then reads the file again through the path. Its own events
 * do too: Bun's watch drops an event that repeats the one before it within a
 * few milliseconds, so a file rewritten just after an event (one read
 * half-written, say) would go unheard on the old watch. A change made before
 * the new watch is armed shows in the read after it. Reads run one at a time,
 * events during one add at most one more, and only a changed id is reported:
 * a burst of events reports a deploy once.
 *
 * A file that is missing or not `{"build": "<id>"}` names no build, logged
 * once while none is known. Mid-rebuild the file is briefly gone or half
 * written; the build last read stands until a read names the next.
 */
export class WebBuildWatch {
  readonly #root: string;
  /** `webRoot`'s entry name in its parent. */
  readonly #name: string;
  readonly #file: string;
  readonly #onBuild: (build: string) => void;
  #build: string | undefined;
  #rootWatch: FSWatcher | undefined;
  #parentWatch: FSWatcher | undefined;
  /** A read is under way; `#stale` has it read once more when it ends. */
  #reading = false;
  #stale = false;
  #warned = false;
  #closed = false;

  constructor(webRoot: string, onBuild: (build: string) => void) {
    this.#root = resolve(webRoot);
    this.#name = basename(this.#root);
    this.#file = join(this.#root, "version.json");
    this.#onBuild = onBuild;
    const parent = dirname(this.#root);
    if (parent !== this.#root) this.#watchParent(parent);
    this.#rearm();
  }

  /** The build `version.json` last named, or undefined while it has named none. */
  get build(): string | undefined {
    return this.#build;
  }

  /** Stop watching; no read under way reports anything after this. */
  close(): void {
    this.#closed = true;
    this.#rootWatch?.close();
    this.#rootWatch = undefined;
    this.#parentWatch?.close();
    this.#parentWatch = undefined;
  }

  /**
   * Watch `parent` for events on `webRoot`'s own entry. Events for other
   * entries are ignored, unless `parent` itself is gone: that watch is dead
   * then (on Windows it would report the loss without end).
   */
  #watchParent(parent: string): void {
    const watcher = watchDir(
      parent,
      (event, filename) => {
        if (filename === null || this.#names(filename)) this.#rearm();
        else if (event === "rename" && !isDirectory(parent))
          this.#dropParent(watcher);
      },
      () => this.#dropParent(watcher),
    );
    this.#parentWatch = watcher;
  }

  #dropParent(watcher: FSWatcher | undefined): void {
    watcher?.close();
    if (this.#parentWatch !== watcher || watcher === undefined) return;
    this.#parentWatch = undefined;
    console.warn(
      `omp-remote web: stopped watching ${dirname(this.#root)}; a deploy that replaces ${this.#root} is announced after a restart`,
    );
  }

  /**
   * Arm the `webRoot` watch afresh, closing the one before, and read the file
   * again. While `webRoot` names no directory nothing watches it, until the
   * parent reports a new one. A watch that fails is dropped the same way.
   */
  #rearm(): void {
    // An event a closed watch had already queued.
    if (this.#closed) return;
    this.#rootWatch?.close();
    const watcher = watchDir(
      this.#root,
      () => this.#rearm(),
      () => {
        watcher?.close();
        if (this.#rootWatch === watcher) this.#rootWatch = undefined;
      },
    );
    this.#rootWatch = watcher;
    this.#refresh();
  }

  /** Whether an event's `filename` is `webRoot`'s entry. */
  #names(filename: string): boolean {
    return CASE_INSENSITIVE
      ? filename.toLowerCase() === this.#name.toLowerCase()
      : filename === this.#name;
  }

  /** Read `version.json` again, after the read under way if there is one. */
  #refresh(): void {
    if (this.#reading) {
      this.#stale = true;
      return;
    }
    this.#reading = true;
    void this.#readUntilCurrent();
  }

  async #readUntilCurrent(): Promise<void> {
    do {
      this.#stale = false;
      const read = await readVersion(this.#file);
      if (this.#closed) return;
      this.#settle(read);
    } while (this.#stale);
    this.#reading = false;
  }

  #settle(read: VersionRead): void {
    if ("problem" in read) {
      if (this.#build !== undefined || this.#warned) return;
      this.#warned = true;
      console.warn(
        `omp-remote web: ${this.#file} ${read.problem}; open apps hear of new web builds once it names one`,
      );
      return;
    }
    if (read.build === this.#build) return;
    this.#build = read.build;
    this.#onBuild(read.build);
  }
}

/** Read and parse `version.json` at `file`. */
async function readVersion(file: string): Promise<VersionRead> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    return {
      problem:
        code === "ENOENT" ? "is missing" : `cannot be read (${String(err)})`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const parsed = VersionFile.safeParse(json);
  return parsed.success
    ? { build: parsed.data.build }
    : { problem: 'is not {"build": "<id>"}' };
}

/**
 * `fs.watch` on directory `dir`, never keeping the process alive, or
 * undefined while it cannot be watched (it does not exist). An error ends the
 * watch: `onError` drops it.
 */
function watchDir(
  dir: string,
  onEvent: (event: WatchEventType, filename: string | null) => void,
  onError: () => void,
): FSWatcher | undefined {
  let watcher: FSWatcher;
  try {
    watcher = watch(dir, { persistent: false }, onEvent);
  } catch {
    return undefined;
  }
  watcher.on("error", onError);
  return watcher;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
