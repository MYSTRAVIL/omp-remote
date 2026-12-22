/// <reference lib="dom" />
// Saving an image the transcript shows, for the viewer's Download
// (`Media.svelte`). Only a real write is confirmed: the UI brief forbids
// feedback that no genuine signal backs.
import { fromBase64 } from "../../core/base64";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

/** The download filename: source basename + an extension matching the actual
 *  image bytes, or a generic name when the source is unknown. */
export function downloadFileName(mimeType: string, name?: string): string {
  const ext = EXT_BY_MIME[mimeType] ?? "png";
  const base = name?.trim().replace(/\.[^./\\]+$/, "");
  return base ? `${base}.${ext}` : `omp-image.${ext}`;
}

/** The bytes of a `data:` URL as a Blob, decoded in place; undefined for any
 *  other URL (a phone's own `blob:` copy of a photo it sent needs no decoding). */
function dataUrlBlob(url: string): Blob | undefined {
  const match = /^data:([^;,]*);base64,(.*)$/s.exec(url);
  if (!match) return undefined;
  const bytes = fromBase64(match[2] ?? "");
  return new Blob([bytes.slice().buffer], { type: match[1] ?? "" });
}

/** How long a download's object URL lives; the browser has taken the file by
 *  then, and revoking sooner can cancel the download in some of them. */
const OBJECT_URL_MS = 30_000;

/** The plain download: an `<a download>` of an object URL, which Android
 *  Chrome (no File System Access API) and other browsers follow where a
 *  large `data:` URL often fails. The browser's own download UI takes it from
 *  here: nothing the page can observe says it was saved, so nothing is
 *  confirmed. */
function downloadViaAnchor(url: string, filename: string): void {
  const blob = dataUrlBlob(url);
  const href = blob ? URL.createObjectURL(blob) : url;
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.click();
  if (blob) window.setTimeout(() => URL.revokeObjectURL(href), OBJECT_URL_MS);
}

/** Save the image, confirming ONLY on a real write. Where the File System Access
 *  API exists (desktop Chrome) a resolved `close()` is genuine success; where
 *  it does not (Android Chrome), or it fails, a plain download hands off to
 *  the browser's own download UI, with no confirmation of ours. */
export async function saveImage(
  dataUrl: string,
  filename: string,
  onSaved: () => void,
): Promise<void> {
  // showSaveFilePicker isn't in the DOM lib types — narrow at this boundary.
  const picker = window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
    }) => Promise<{
      createWritable(): Promise<{
        write(data: Blob): Promise<void>;
        close(): Promise<void>;
      }>;
    }>;
  };
  // Decoded here, not fetched: the app's policy (`connect-src`) refuses a
  // fetch of a `data:` or `blob:` URL, and the picker has made the file by then.
  const blob = dataUrlBlob(dataUrl);
  if (blob && picker.showSaveFilePicker) {
    try {
      const handle = await picker.showSaveFilePicker({
        suggestedName: filename,
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      onSaved();
      return;
    } catch (err) {
      // A dismissed picker isn't a failure; other errors fall back to a plain
      // download so the image still saves, without a false confirmation.
      if (err instanceof Error && err.name === "AbortError") return;
    }
  }
  downloadViaAnchor(dataUrl, filename);
}
