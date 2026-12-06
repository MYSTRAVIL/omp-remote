import type * as Omp from "@oh-my-pi/pi-coding-agent";
import type {
  PromptTemplate,
  SkillPromptDetails,
  SlashCommandInfo,
} from "@oh-my-pi/pi-coding-agent";
import type { SessionCommand } from "@omp-remote/protocol";
import type { OmpSettingsLayers } from "./modes";

/**
 * The omp exports the bridge runs session commands with: omp's own discovery
 * and rendering, so a phone command expands exactly as the same `/name args`
 * typed at the desk. `settings` is omp's settings, which tell the modes
 * omp's settings turn off (modes.ts); a host without it leaves them unread.
 */
export type OmpCommandHost = Pick<
  typeof Omp,
  | "discoverSlashCommands"
  | "discoverPromptTemplates"
  | "expandPromptTemplate"
  | "buildSkillPromptMessage"
> & { settings?: OmpSettingsLayers };

/**
 * omp's package root, from the omp process that loaded this extension. The
 * bundle keeps the specifier external and omp serves it to extensions (its
 * compiled binary aliases it to its own modules), so this is the running omp's
 * code. Verified on omp 18.16.0 from an extension outside any workspace.
 */
export function loadOmpCommandHost(): Promise<OmpCommandHost> {
  return import("@oh-my-pi/pi-coding-agent");
}

const SKILL_PREFIX = "skill:";
/** `SessionCommand` bounds. */
const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_COMMANDS = 500;

interface SkillEntry {
  source: "skill";
  description?: string;
  /** The skill as omp renders it: bare name, instruction file, directory. */
  skill: { name: string; filePath: string; baseDir: string };
}
interface PromptEntry {
  source: "prompt";
  description?: string;
}
type CommandEntry = SkillEntry | PromptEntry;

/** A command ready to send: what omp's own `/name args` would hand the model. */
export type ExpandedCommand =
  /** A skill: omp's user-invoked skill message, sent as its custom message. */
  | { kind: "skill"; message: string; details: SkillPromptDetails }
  /** A markdown command or prompt template: the rendered user prompt. */
  | { kind: "prompt"; text: string };

export type CommandResult =
  | { ok: true; command: ExpandedCommand }
  | { ok: false; message: string };

/** One session's runnable commands, as listed to the phone. */
interface Catalog {
  entries: Map<string, CommandEntry>;
  /** omp's markdown commands, in the shape its template expansion takes. */
  fileCommands: PromptTemplate[];
  templates: PromptTemplate[];
}

/**
 * The skills and prompt commands a phone may run in one session, and their
 * expansion. Only what the bridge can run as the desk would is listed:
 *
 * - skills (`skill:<name>`) from `pi.getCommands()`;
 * - markdown commands and prompt templates from omp's discovery. omp's
 *   `getCommands()` source `prompt` is not these: it lists TypeScript and MCP
 *   commands, which run only inside omp, so they are left out, and so is a
 *   markdown command or template they (or an extension command) shadow at the
 *   desk. A markdown command shadows a template of its name, as at the desk.
 *
 * A failed load of omp's exports (reported once) or a failed discovery lists
 * no commands.
 */
export class SessionCommands {
  readonly #loadHost: () => Promise<OmpCommandHost>;
  readonly #onUnavailable: () => void;
  #host: Promise<OmpCommandHost | undefined> | undefined;
  #catalog: Promise<Catalog | undefined> | undefined;

  constructor(
    loadHost: () => Promise<OmpCommandHost>,
    onUnavailable: () => void,
  ) {
    this.#loadHost = loadHost;
    this.#onUnavailable = onUnavailable;
  }

  /**
   * Discover the session's commands afresh (on connect and after a session
   * switch) and return their listing; commands the phone sends from now on
   * resolve against it. `listed` is `pi.getCommands`. Never rejects.
   */
  async refresh(
    listed: () => SlashCommandInfo[],
    cwd: string,
  ): Promise<SessionCommand[]> {
    const catalog = this.#build(listed, cwd).catch(() => {
      this.#onUnavailable();
      return undefined;
    });
    this.#catalog = catalog;
    const built = await catalog;
    if (!built) return [];
    return [...built.entries]
      .slice(0, MAX_COMMANDS)
      .map(([name, { source, description }]) => ({
        name,
        source,
        ...(description
          ? { description: description.slice(0, MAX_DESCRIPTION_CHARS) }
          : {}),
      }));
  }

  /**
   * Expand the command `name` with `args` as omp's `/name args` would.
   * `typed` is what the user typed, which a skill's transcript entry keeps.
   */
  async expand(
    name: string,
    args: string,
    typed: string,
  ): Promise<CommandResult> {
    // The text omp parses a typed `/name args` from.
    const invocation = args === "" ? `/${name}` : `/${name} ${args}`;
    const host = await this.#loadedHost();
    const catalog = await this.#catalog;
    const entry = catalog?.entries.get(name);
    if (!host || !catalog || !entry)
      return { ok: false, message: `This session has no command /${name}.` };
    try {
      if (entry.source === "skill") {
        const built = await host.buildSkillPromptMessage(
          entry.skill,
          { args, prompt: typed.trim() || invocation },
          "user",
        );
        const { message, details } = built;
        return { ok: true, command: { kind: "skill", message, details } };
      }
      // omp's own order for a typed `/name args`: a markdown command, then a
      // prompt template, on the text the first step left.
      const text = host.expandPromptTemplate(
        host.expandPromptTemplate(invocation, catalog.fileCommands),
        catalog.templates,
      );
      return { ok: true, command: { kind: "prompt", text } };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `/${name} failed: ${reason}` };
    }
  }

  #loadedHost(): Promise<OmpCommandHost | undefined> {
    this.#host ??= this.#loadHost().catch(() => {
      this.#onUnavailable();
      return undefined;
    });
    return this.#host;
  }

  async #build(
    listed: () => SlashCommandInfo[],
    cwd: string,
  ): Promise<Catalog | undefined> {
    const host = await this.#loadedHost();
    if (!host) return undefined;
    const entries = new Map<string, CommandEntry>();
    // Extension, TypeScript and MCP commands run first at the desk.
    const shadowed = new Set<string>();
    for (const command of listed()) {
      if (command.source !== "skill") {
        shadowed.add(command.name);
        continue;
      }
      const { name, path } = command;
      if (!path || !name.startsWith(SKILL_PREFIX)) continue;
      if (name.length > MAX_NAME_CHARS) continue;
      entries.set(name, {
        source: "skill",
        description: command.description,
        skill: {
          name: name.slice(SKILL_PREFIX.length),
          filePath: path,
          // How omp's skill loader names a skill's directory.
          baseDir: path.replace(/[\\/]SKILL\.md$/, ""),
        },
      });
    }
    const [discovered, templates] = await Promise.all([
      host.discoverSlashCommands({ cwd }),
      host.discoverPromptTemplates(cwd),
    ]);
    const fileCommands: PromptTemplate[] = discovered.map((command) => ({
      name: command.name,
      description: command.description,
      content: command.content,
      source: command.source,
    }));
    for (const command of [...fileCommands, ...templates]) {
      const { name } = command;
      if (name === "" || name.length > MAX_NAME_CHARS) continue;
      if (shadowed.has(name) || entries.has(name)) continue;
      entries.set(name, {
        source: "prompt",
        ...(command.description ? { description: command.description } : {}),
      });
    }
    return { entries, fileCommands, templates };
  }
}
