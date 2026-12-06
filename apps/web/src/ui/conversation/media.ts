import type { MediaEntry } from "../../core/transcript";
import type { OverlayOpener } from "../dialogs/dialog-state.svelte";

/**
 * `Media.svelte`: a message's or tool card's images and videos, in order,
 * from their self-contained URLs (a `data:` URL, or this phone's own `blob:`
 * copy): never a network fetch. A ready image shows in a Hardpoint
 * `MediaFrame`, as a button that opens it in Hardpoint's `ImageViewer`
 * (zoom, pan, Download, Close) with its own history entry, so back closes
 * it. Download saves through the File System Access API where there is one
 * and says "Saved" only once the file is written; elsewhere it hands the file
 * to the browser's own download. A video this phone sent plays in place, and
 * keeps its player while the list changes around it. An image still on its
 * way (or still on the host, deferred) holds its frame with a Hardpoint
 * `Skeleton` block, at the size it drew at before in this page or a 4:3 box
 * the first time; the image fades in over the block once decoded (a cut with
 * reduced motion, or when it arrives before the block showed). A failed one
 * shows "[image unavailable]", an expired one "Image no longer available on
 * the host". It renders the items alone, with no element of its own around
 * them.
 */
export interface MediaProps {
  /** The entry's media (`MessageEntry.media`, `ToolEntry.media`), each keyed by its `mediaId`. */
  entries: readonly MediaEntry[];
  /** Gives the open viewer its history entry (`ControlHandlers.onOverlay`). */
  onOverlay: OverlayOpener;
}
