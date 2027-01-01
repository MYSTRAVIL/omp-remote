import {
  MAX_FILE_BYTES,
  MAX_RESOURCE_BYTES,
  MAX_VIDEO_BYTES,
  type SessionCommand,
  maxResourceBytes,
} from "@omp-remote/protocol";
import type { AppCommand } from "../../core/commands";
import type { ComposerDrafts } from "../../core/composer-drafts";
import type { ComposerPreferences } from "../../core/composer-preferences";
import type { EmbedNotes } from "../../core/embed-notes";
import type { RecentPrompts } from "../../core/recent-prompts";
import { uploadMimeType } from "../../core/resource-upload";
import type { SessionCatalog } from "../../core/store";
import type { ModeChange, SessionModes } from "../../core/transcript";
import type { ControlHandlers } from "../handlers";

/** What the model chip shows, and the model and effort the session has now. */
export interface ComposerModel {
  /** The chip's text: the model's name, with " · effort" when it has one. */
  readonly label: string;
  /** The model's provider, for the chip's tooltip; "" when unknown. */
  readonly provider: string;
  /** The session's model and effort now: a pick waiting for them settles. */
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  /** The session's catalog is on its way from its machine, or, when it has
   *  none, the footer that says its effort: the chip shows no model, then a
   *  skeleton past Hardpoint's skeleton delay, and the sheet's lists wait. */
  readonly pending: boolean;
}

/** How full the session's context window is; `pct` undefined hides the readout. */
export interface ContextUse {
  readonly pct?: number | undefined;
  readonly tokens?: number | undefined;
  readonly window?: number | undefined;
}

/** What the session view does for the composer's command list. */
export interface ComposerActions {
  /** Open the search bar. */
  search(): void;
  /** Rename the session (on its host, when it can), or with no name open
   *  the rename dialog. Undefined where nothing keeps a name. */
  rename?: ((name: string) => void) | undefined;
  /** Ask, then end the session. Undefined when it cannot end. */
  end?: (() => void) | undefined;
}

/**
 * `Composer.svelte`: an open session's message composer. From the top: why
 * the draft cannot go (the machine is offline), the notes on embeds that wait
 * for a message (`EmbedNotesBar.svelte`), the attachment chips, what
 * the uploads and the model say, the text input with its command list, then
 * the + menu (attach entries, plan mode, and the send options: Steer or
 * Queue, Aside, Start goal, Recent), the mode and model chips (the model's
 * sheet holds effort, fast mode, Compact and the cache's state), Stop and
 * Send, whose long press opens the send options alone. Below: the
 * ended or unreachable notice with Continue, and the status line.
 *
 * The text input is never redrawn from these props: a streamed update leaves
 * its text, caret and focus alone. Sends and changes go out through
 * `handlers`; the draft is saved per machine and session in `drafts`.
 */
export interface ComposerProps {
  /** The session the composer writes to; fixed for the island's life. */
  readonly sessionId: string;
  /**
   * The session's machine, which names where its draft is saved on this
   * device; undefined until known. Once known, an empty composer gets the
   * saved text back, and text typed before is saved under it.
   */
  machineId: string | undefined;
  /**
   * The view is on screen. The input measures its height and follows the
   * viewport only then; hiding closes the menus and the model sheet.
   */
  visible: boolean;
  /** The session has ended: the input locks and a notice says so. */
  ended: boolean;
  /** Its omp died with its run open (`ByeFrame.unexpected`): the notice says that. */
  unexpected: boolean;
  /** The session runs but cannot be reached: locks as `ended` does, with its own notice. */
  unreachable: boolean;
  /** A turn is running: Send queues or steers, Stop shows, and the menu offers Steer or Queue, and Aside. */
  active: boolean;
  /** What holds the session (`sessionStatusText`), for the notice; undefined for nothing. */
  hostStatus: string | undefined;
  /** The session says it compacts now: a Compact asked for here is on its way. */
  hostCompacting: boolean;
  /** The session moves to another point of its tree, as its tree view asked:
   *  the notice says so while that view is closed. */
  moving?: string | undefined;
  /** A question or approval waits above: sends queue behind it, and the input says so. */
  asking: boolean;
  /** Why a draft cannot be sent now (its machine is offline); the draft stays until it can. */
  refusal: string | undefined;
  /** The session's catalog as last known (empty while `model.pending`): the model sheet's lists; the current model's image input decides what Attach offers. */
  catalog: SessionCatalog;
  model: ComposerModel;
  /** The session's fast mode; undefined hides the switch. */
  fastMode: boolean | undefined;
  /** The prompt cache in a sentence (`cacheDetail`), for the model sheet. */
  cache?: string | undefined;
  context: ContextUse;
  /**
   * A signature of the control errors the transcript shows: a new one means
   * the host refused a change still waiting, which then stops waiting.
   */
  controlErrors: string;
  /** The newest reason a Stop did nothing (the session no longer runs, or
   *  stayed out of reach); a new `id` is a new one. Undefined for none. */
  stopError: { readonly id: string; readonly text: string } | undefined;
  /**
   * What the session's bridge handles (`SessionMeta.controls`): `commands`
   * offers the command list, `setMode` the mode chips, `files` any file to
   * attach. Empty for a session started before they existed.
   */
  controls: ReadonlySet<string>;
  /** The session's modes, once its bridge sent them; undefined hides the mode chips. */
  modes: SessionModes | undefined;
  /** A mode switch waiting on the session (`TranscriptState.modeChange`). */
  modeChange: ModeChange | undefined;
  /** The session's commands (skills and prompt commands), for the command list. */
  commands: readonly SessionCommand[];
  /** What the session view runs for the command list. */
  actions: ComposerActions;
  /** The app's handlers, read at the moment of each send, upload or change. */
  handlers: ControlHandlers;
  /** The default send mode (Queue or Steer), read as Send redraws. */
  readonly preferences: ComposerPreferences;
  readonly drafts: ComposerDrafts;
  /** The session's notes on embeds: the next message takes them along. */
  readonly notes: EmbedNotes;
  /** Prompts sent from this device, for the send options' Recent. */
  readonly recent: RecentPrompts;
}

/** What `mount(Composer, …)` returns, and `bind:this` holds. */
export interface ComposerControls {
  /**
   * An attachment, or typed text this device could not save, that a reload
   * would lose. Saves text not yet saved first.
   */
  hasDraft(): boolean;
  /** Focus the text input without scrolling. */
  focus(): void;
  /** The input holds text the user wrote: a message the last move put there
   *  and nobody edited is no draft. */
  holdsDraft(): boolean;
  /** The session moved in its tree: put the message it went back to, if it
   *  went back to one, in the input, in place of the one the move before put
   *  there. True when it is there. A draft stays, and the status line then
   *  says that the message was not put back. */
  sessionMoved(message: string | undefined): boolean;
  /** Say a word about the last tap on the status line. */
  say(text: string): void;
  /** Attach files dropped on the conversation (only photos and videos
   *  unless the session takes any file). */
  attachFiles(files: readonly File[]): void;
}

/** What an attachment is to the model: an image, a video saved on the
 *  host, or another file saved on the host. */
export type AttachmentKind = "image" | "video" | "file";

/** How long a touch is held before the send button opens its menu. */
export const LONG_PRESS_MS = 450;

/** How long typing pauses before the composer's text is saved to the device. */
export const DRAFT_SAVE_DELAY_MS = 400;

export const ENDED_NOTICE =
  "This session has ended. Start a new session to continue; your message draft is saved on this device.";
export const CONTINUABLE_NOTICE =
  "This session has ended. Continue reopens it on its machine; your message draft is saved on this device.";
export const UNEXPECTED_NOTICE =
  "omp stopped unexpectedly. Start a new session to continue; your message draft is saved on this device.";
export const UNEXPECTED_CONTINUABLE_NOTICE =
  "omp stopped unexpectedly. Continue reopens it on its machine; your message draft is saved on this device.";
export const UNREACHABLE_NOTICE =
  "Not reachable. Restart this omp session to reconnect; your message draft is saved on this device.";

/**
 * The one way the composer says a send did not go: what was not sent, what
 * the user still has, and what to do. "Not sent. Your draft is still here.
 * Check the connection and try again."
 */
export function notSent(what: string, kept?: string): string {
  return `${what} not sent.${kept === undefined ? "" : ` ${kept}`} Check the connection and try again.`;
}

/** The word for a set of attachments: "photo", "video", "file", or mixed, "attachment". */
export function attachmentNoun(kinds: ReadonlySet<AttachmentKind>): string {
  if (kinds.size !== 1) return "attachment";
  return kinds.has("video") ? "video" : kinds.has("file") ? "file" : "photo";
}

/** What a file attaches as; any file is a `file` where the session takes
 *  any (its `files` control), else only photos and videos attach. */
export function attachmentKind(
  file: File,
  anyFile: boolean,
): AttachmentKind | undefined {
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("image/")) return "image";
  return anyFile ? "file" : undefined;
}

const MIB = 1024 * 1024;

/** How large an attachment of `kind` may be, in words. */
function sizeLimit(kind: AttachmentKind): string {
  switch (kind) {
    case "video":
      return `Videos can be up to ${MAX_VIDEO_BYTES / MIB} MB.`;
    case "file":
      return `Files can be up to ${MAX_FILE_BYTES / MIB} MB.`;
    case "image":
      return `Photos can be up to ${MAX_RESOURCE_BYTES / MIB} MB.`;
  }
}

/**
 * Why `file` cannot go up at all, before any frame is sent: over the limit
 * for its type (`maxResourceBytes`). Undefined when it may. A photo is
 * checked after it is prepared (resized), as it then goes.
 */
export function attachmentRefusal(
  file: File,
  kind: AttachmentKind,
): string | undefined {
  return file.size > maxResourceBytes(uploadMimeType(file))
    ? `Too large. ${sizeLimit(kind)}`
    : undefined;
}

/** Why an upload failed, in words: the uploader's or the host's code. */
export function uploadFailure(error: unknown, kind: AttachmentKind): string {
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "too-large":
      return `Too large. ${sizeLimit(kind)}`;
    case "timeout":
      return "Timed out. The machine stopped answering.";
    case "send-failed":
      return "Could not reach the machine.";
    case "unsupported":
      // A bridge older than video or file uploads answers this for them.
      return kind === "video"
        ? "This machine cannot take videos yet. Update omp-remote on it."
        : kind === "file"
          ? "This machine cannot take files yet. Update omp-remote on it."
          : "This image type is not supported.";
    case "unreadable":
      return "The file could not be read on this phone.";
    case "integrity":
      return "It arrived damaged.";
    case "expired":
      return "The upload expired.";
    case "internal":
      return "The machine could not take it.";
    default:
      return "The upload failed.";
  }
}

/** A file's size as a chip shows it: 820 B, 14 KB, 3.2 MB. */
export function formatBytes(n: number): string {
  if (n >= MIB) return `${(n / MIB).toFixed(n >= 10 * MIB ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** A token count as the context readout shows it: 950, 24k, 1.2M. */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return `${n}`;
}

/** The app's own commands, by name. */
export type AppCommandName =
  | "compact"
  | "plan"
  | "goal"
  | "rename"
  | "model"
  | "effort"
  | "stop"
  | "search"
  | "end";

/** What the command list offers of the app's own actions now. */
export interface AppCommandState {
  /** A turn is running: Stop applies. */
  active: boolean;
  /** Plan mode can be switched from here: the session's modes switch and
   *  omp's settings leave plan mode on. */
  plan: boolean;
  /** Likewise goal mode. */
  goal: boolean;
  /** Plan mode is on (or paused): `/plan` turns it off. */
  planOn: boolean;
  /** A goal is running or paused: `/goal` alone shows it. */
  goalOn: boolean;
  /** The session can be renamed. */
  rename: boolean;
  /** The session can be ended. */
  end: boolean;
}

/**
 * The app's actions the command list offers now, in the list's order. Each
 * runs on this phone when chosen; `/goal` and `/rename` take the rest of
 * the line.
 */
export function appCommands(state: AppCommandState): AppCommand[] {
  const commands: (AppCommand & { name: AppCommandName })[] = [
    { kind: "app", name: "compact", description: "Compact the context now" },
  ];
  if (state.plan)
    commands.push({
      kind: "app",
      name: "plan",
      description: state.planOn ? "Leave plan mode" : "Enter plan mode",
    });
  if (state.goal)
    commands.push({
      kind: "app",
      name: "goal",
      description: state.goalOn
        ? "Show the goal"
        : "Start a goal: type the objective after /goal",
      takesArgument: true,
    });
  if (state.rename)
    commands.push({
      kind: "app",
      name: "rename",
      description: "Rename the session: type the name after /rename",
      takesArgument: true,
    });
  commands.push(
    { kind: "app", name: "model", description: "Change the model" },
    { kind: "app", name: "effort", description: "Change the thinking effort" },
  );
  if (state.active)
    commands.push({
      kind: "app",
      name: "stop",
      description: "Stop the current turn",
    });
  commands.push({
    kind: "app",
    name: "search",
    description: "Search this conversation",
  });
  if (state.end)
    commands.push({
      kind: "app",
      name: "end",
      description: "End this session",
    });
  return commands;
}

/** Narrow a command name to one of the app's. */
export function isAppCommandName(name: string): name is AppCommandName {
  return Object.hasOwn(APP_COMMAND_NAMES, name);
}

const APP_COMMAND_NAMES: Record<AppCommandName, true> = {
  compact: true,
  plan: true,
  goal: true,
  rename: true,
  model: true,
  effort: true,
  stop: true,
  search: true,
  end: true,
};
