import type { DateTimePreference } from "@mystravil/hardpoint";
import { TOOL_INTERRUPTED, type ToolDiffFile } from "@omp-remote/protocol";
import type { Snippet } from "svelte";
import type { MessageEntry, ToolEntry } from "../../core/transcript";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";

/** A tool card's status when the call failed (the `tool` frame's status). */
export const TOOL_ERROR = "error";

/**
 * `ToolCard.svelte`: one tool call as a `details.tool-card`. Its summary
 * shows the tool's icon (an alert while the call failed), name, subtitle
 * (the edited file for a diff, else the call's title) and its status as an
 * icon (`toolStatusView`) named by the status; its body the edit's diff,
 * the output (`ToolOutput.svelte`) and then `media`.
 */
export interface ToolCardProps {
  /**
   * The call as the transcript holds it. The store changes entries in
   * place, so an island owner passes a new object (a copy) on each draw; the
   * card then redraws only what changed, and keeps its nodes, its open state
   * and its scroll positions.
   */
  entry: ToolEntry;
  /**
   * Whether the card shows its body. Bindable: the reader's own toggle, and
   * a search setting `open` on the element, both land here.
   */
  open: boolean;
  /** The reader opened or closed the card (a click, Enter or Space on its summary). */
  onToggle(): void;
  /** "Show full output": ask the host for this call's whole output. */
  onFetchOutput(): void;
  /** Under the output: the call's images. */
  media?: Snippet | undefined;
  /** Bindable: the card's `details` element, for its owner's search. */
  ref?: HTMLDetailsElement | undefined;
}

/** Below a cut preview: offer the whole output, wait for it, or say it is gone. */
export type MoreState = "offer" | "waiting" | "expired";

/**
 * `ToolOutput.svelte`: a call's output, in a scroll-capped
 * `pre.tool-preview` that search reads, then the "Show full output" row.
 */
export interface ToolOutputProps {
  /** The whole output once fetched, else the host's preview. */
  text: string;
  /** Hide the text: an edit's diff shows in its place. */
  hidden: boolean;
  /** What the row below the text offers; undefined draws no row. */
  more: MoreState | undefined;
  /** "Show full output" was tapped. */
  onFetch(): void;
}

/**
 * `Diff.svelte`: an edit's files, a row per line with its number and a
 * +/- sign. File content stays text: every line is a text node. A file whose
 * `path` is known gets a header with it; `gap` reads as a quiet `⋯`, a
 * clipped file ends in `…`. A file whose edit did not go through reads
 * "Not applied" with the reason.
 */
export interface DiffProps {
  files: readonly ToolDiffFile[];
}

/**
 * `Thinking.svelte`: an assistant's thinking as a `details.message-thinking`
 * row, its markdown under a "thinking" summary.
 */
export interface ThinkingProps {
  /** The thinking block; as with `ToolCardProps.entry`, a new object per draw. */
  entry: MessageEntry;
  /** The session has ended: a block cut off mid-stream no longer streams. */
  ended: boolean;
  /** Settings > Chat > Timestamps: show the host time once it is known. */
  timestamps: boolean;
  /** Settings > Appearance > Date and time: how the host time reads. */
  timeFormat: DateTimePreference;
  /** Whether the row shows its text. Bindable, as `ToolCardProps.open`. */
  open: boolean;
  /** The reader opened or closed the row (its summary). */
  onToggle(): void;
  /** Gives a drawing's open viewer its history entry (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
  /** Bindable: the row's `details` element, as `ToolCardProps.ref`. */
  ref?: HTMLDetailsElement | undefined;
  /** Under the text: the block's images. */
  media?: Snippet | undefined;
}

/**
 * `ToolGroup.svelte`: a run of tool calls folded under one
 * `details.tool-group` line, such as "17 tool calls", with the run's latest
 * call (so a closed group still shows progress) and "N failed" while any
 * call in it failed.
 */
export interface ToolGroupProps {
  /** The run's calls, oldest first; at least one. Thinking between them is not counted. */
  tools: readonly ToolEntry[];
  /** Whether the group shows its calls. Bindable, as `ToolCardProps.open`. */
  open: boolean;
  /** The reader opened or closed the group (its summary). */
  onToggle(): void;
  /** Bindable: the group's `details` element, as `ToolCardProps.ref`. */
  ref?: HTMLDetailsElement | undefined;
  /** The run's cards and thinking rows, in transcript order. */
  children: Snippet;
}

/** A tool card's subtitle while it carries an edit diff: the file's name (the
 *  path's last segment, on `/` or `\`) for one file, a count for several, and
 *  how many of those were not changed; undefined when the one path is
 *  unknown. */
export function diffSubtitle(
  files: readonly ToolDiffFile[],
): string | undefined {
  if (files.length > 1) {
    const failed = files.filter((file) => file.failed !== undefined).length;
    return `${files.length} files${failed > 0 ? `, ${failed} not applied` : ""}`;
  }
  const path = files[0]?.path;
  if (!path) return undefined;
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** How many of an ended call's files were not changed (`ToolDiffFile.failed`),
 *  while the call itself did not fail. */
export function unappliedFiles(
  entry: Pick<ToolEntry, "status" | "done" | "diff">,
): number {
  if (!entry.done || entry.status === TOOL_ERROR) return 0;
  return entry.diff?.filter((file) => file.failed !== undefined).length ?? 0;
}

/** Below a cut preview the host kept whole: "Show full output", a disabled
 *  "Loading…" while the fetch is out, or "No longer available" once the host
 *  dropped it. Nothing while the call runs, when nothing was cut, or once the
 *  whole output arrived. */
export function moreState(entry: ToolEntry): MoreState | undefined {
  const status = entry.output?.status;
  if (!entry.done || !entry.truncated || status === "ready") return undefined;
  if (status === undefined) return "offer";
  return status === "expired" ? "expired" : "waiting";
}

/** The paths of the stroked 24px icons a card's summary draws. */
export const GLYPH = {
  terminal: "m5 6 5 6-5 6m8 0h6",
  alert: "M12 4 2.5 20h19zM12 10v4m0 3v.01",
  chevron: "m9 5 7 7-7 7",
  /** Status: three dots (running), a check (done), a cross (failed), a
   *  pause (interrupted) and a ring (any other status the host sends). */
  running: "M5 12h.01M12 12h.01M19 12h.01",
  done: "m5 12.5 4.5 4.5L19 7",
  failed: "m6 6 12 12M18 6 6 18",
  interrupted: "M9 6v12m6-12v12",
  other: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z",
} as const;

/** How a card's status reads: its icon, and the words that name it for
 *  assistive technology and the hover title. */
export interface ToolStatusView {
  kind: "running" | "done" | "partial" | "failed" | "interrupted" | "other";
  path: string;
  label: string;
}

/** A call's status as an icon. A call still going reads "running" even
 *  before the host's first status; an edit that left a file unchanged is not
 *  done, whatever its status; a status with no icon of its own keeps
 *  its words and gets the ring. */
export function toolStatusView(
  entry: Pick<ToolEntry, "status" | "done" | "diff">,
): ToolStatusView {
  const { status } = entry;
  const unapplied = unappliedFiles(entry);
  if (unapplied > 0) {
    const files = entry.diff?.length ?? 0;
    return {
      kind: "partial",
      path: GLYPH.alert,
      label:
        files > 1
          ? `${unapplied} of ${files} files not applied`
          : "Not applied",
    };
  }
  if (status === TOOL_ERROR)
    return { kind: "failed", path: GLYPH.failed, label: status };
  if (status === TOOL_INTERRUPTED) {
    return { kind: "interrupted", path: GLYPH.interrupted, label: status };
  }
  if (!entry.done)
    return { kind: "running", path: GLYPH.running, label: status || "running" };
  if (status === "done" || status === "ok" || status === "") {
    return { kind: "done", path: GLYPH.done, label: status || "done" };
  }
  return { kind: "other", path: GLYPH.other, label: status };
}
