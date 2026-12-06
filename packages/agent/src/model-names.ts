import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stateDir } from "@omp-remote/protocol/ipc";
import { z } from "zod";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";

/** The most names kept; past it, the one learned first goes. A machine's
 *  catalogs list tens of models. */
export const MODEL_NAMES_MAX = 512;

/** The persisted file: each model's display name by its catalog id. */
const StoredNames = z.record(z.string().min(1), z.string().min(1));

/** `model-names.json` in the agent's state dir (beside `ipc-token`). */
export function modelNamesPath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(stateDir(env), "model-names.json");
}

/**
 * The display name of each model this machine's sessions named, by catalog id
 * (`provider/id`): every model and role of a bridge's catalog, a bridge's
 * hello, a footer. The session list names a session's model by it
 * (`SessionMeta.modelName`), and it is persisted, so a restarted host-agent
 * names the model of a Collab room it lists before the room's footer or its
 * bridge is back. Without a `path` it lives in memory only. Loading and
 * saving never throw: a file that cannot be read or written leaves the names
 * working in memory and is reported.
 */
export class ModelNames {
  readonly #names = new Map<string, string>();
  /** The file's content as last read or written. */
  #stored: string | undefined;
  /** Saves run one at a time, each writing the latest names. */
  #saving: Promise<void> = Promise.resolve();
  readonly #path: string | undefined;
  readonly #diagnostic: AgentDiagnosticSink;

  constructor(opts: { path?: string; diagnostic?: AgentDiagnosticSink } = {}) {
    this.#path = opts.path;
    this.#diagnostic = opts.diagnostic ?? noAgentDiagnostic;
  }

  /** Take the persisted names. A missing file starts empty; so does an
   *  unreadable or invalid one, which is reported. */
  async load(): Promise<void> {
    if (this.#path === undefined) return;
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (err) {
      const missing =
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        err.code === "ENOENT";
      if (!missing)
        this.#diagnostic({ event: "model_names_failed", code: "load-failed" });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = StoredNames.safeParse(json);
    if (!parsed.success) {
      this.#diagnostic({ event: "model_names_failed", code: "load-failed" });
      return;
    }
    for (const [id, name] of Object.entries(parsed.data)) this.#set(id, name);
    this.#stored = text;
  }

  /** The display name of the model with catalog id `modelId`, if one was named. */
  nameOf(modelId: string): string | undefined {
    return this.#names.get(modelId);
  }

  /**
   * Take the names `named` pairs give (catalog id, display name); a pair
   * missing either is skipped. Saved when one is new or changed. Resolves
   * once saved (or the save failed and was reported); never rejects.
   */
  learn(
    named: Iterable<readonly [string | undefined, string | undefined]>,
  ): Promise<void> {
    let changed = false;
    for (const [id, name] of named) {
      if (!id || !name || this.#names.get(id) === name) continue;
      this.#set(id, name);
      changed = true;
    }
    if (changed) this.#save();
    return this.#saving;
  }

  #set(id: string, name: string): void {
    this.#names.set(id, name);
    if (this.#names.size <= MODEL_NAMES_MAX) return;
    const first = this.#names.keys().next();
    if (first.done !== true) this.#names.delete(first.value);
  }

  #save(): void {
    const path = this.#path;
    if (path === undefined) return;
    this.#saving = this.#saving.then(async () => {
      const text = `${JSON.stringify(Object.fromEntries(this.#names))}\n`;
      if (text === this.#stored) return;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, text);
        this.#stored = text;
      } catch {
        this.#diagnostic({ event: "model_names_failed", code: "save-failed" });
      }
    });
  }
}
