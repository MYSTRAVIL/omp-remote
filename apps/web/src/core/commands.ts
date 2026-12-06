import type { SessionCommand } from "@omp-remote/protocol";

/**
 * Slash commands in the composer. A draft whose first character is `/` names
 * a command by its first token: one of the app's own actions (Compact, Plan
 * mode, Stop, …), which run on this phone, or one of the session's commands
 * (`CommandsFrame`: skills and prompt commands), which the bridge expands.
 * A draft that names neither is plain text.
 */

/** One of the app's own actions, as the command list offers it. */
export interface AppCommand {
  kind: "app";
  /** What follows `/`: the action's name, unique among the app's. */
  name: string;
  description: string;
  /** The rest of the line is its argument (a goal's objective, a name). */
  takesArgument?: true;
}

/** A command the list offers: one of the app's actions or the session's. */
export type CommandItem = AppCommand | ({ kind: "session" } & SessionCommand);

/** A draft's first token, split from the rest of it: `name` without its
 *  `/`, `args` from after the whitespace that ends the token (inner spaces
 *  and line breaks kept). */
export interface CommandToken {
  name: string;
  args: string;
  /** Whitespace ended the token: the name is complete. */
  complete: boolean;
}

const TOKEN = /^\/(\S+)(\s+)?([\s\S]*)$/;

/** The command token `text` starts with; undefined unless its first
 *  character is `/` followed by a name. */
export function commandToken(text: string): CommandToken | undefined {
  const match = TOKEN.exec(text);
  if (match === null) return undefined;
  const [, name = "", gap, args = ""] = match;
  return { name, args, complete: gap !== undefined };
}

/** What a send of `text` runs. */
export type SendRoute =
  | { kind: "app"; name: string; args: string }
  | { kind: "command"; name: string; args: string }
  | { kind: "text" };

/**
 * What sending `text` (trimmed, as it goes) does: run the app action or the
 * listed session command its first token names (the app's first, as omp's
 * built-ins come before a prompt command of the same name), else send it as
 * plain text, an unknown `/word` included.
 */
export function sendRoute(
  text: string,
  apps: readonly AppCommand[],
  commands: readonly SessionCommand[],
): SendRoute {
  const token = commandToken(text);
  if (token === undefined) return { kind: "text" };
  const { name, args } = token;
  if (apps.some((app) => app.name === name)) return { kind: "app", name, args };
  if (commands.some((command) => command.name === name))
    return { kind: "command", name, args };
  return { kind: "text" };
}

/**
 * Whether the draft `text` shows the command list, and what the list
 * filters by: the token typed so far. Once whitespace ends the token, the
 * list stays only for an app action that takes the rest of the line (a
 * goal's objective) and names it exactly (`exact`); a session command's
 * arguments are typed with the list closed.
 */
export function commandQuery(
  text: string,
  apps: readonly AppCommand[],
): { query: string; exact: boolean } | undefined {
  if (!text.startsWith("/")) return undefined;
  if (text === "/") return { query: "", exact: false };
  const token = commandToken(text);
  if (token === undefined) return undefined;
  if (!token.complete) return { query: token.name, exact: false };
  return apps.some((app) => app.name === token.name && app.takesArgument)
    ? { query: token.name, exact: true }
    : undefined;
}

/**
 * The commands that match `query`, ignoring case: names that start with it
 * first, then names or descriptions that hold it; the app's actions before
 * the session's within each. A blank query lists everything. With a
 * complete token (`exact`), only the command of that very name.
 */
export function filterCommands(
  items: readonly CommandItem[],
  query: string,
  exact = false,
): CommandItem[] {
  const q = query.toLowerCase();
  if (exact) return items.filter((item) => item.name.toLowerCase() === q);
  if (q === "") return [...items];
  const starts: CommandItem[] = [];
  const holds: CommandItem[] = [];
  for (const item of items) {
    const name = item.name.toLowerCase();
    if (name.startsWith(q)) starts.push(item);
    else if (
      name.includes(q) ||
      (item.description ?? "").toLowerCase().includes(q)
    )
      holds.push(item);
  }
  return [...starts, ...holds];
}
