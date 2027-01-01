/// <reference lib="dom" />

/**
 * Reading pictures from the clipboard on a tap. A phone offers no Paste for a
 * picture in a plain text input, so the composer's menu reads it instead.
 */

/** The page can read the clipboard: never on a plain-HTTP origin. */
export function canReadClipboard(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.read === "function"
  );
}

/** What the browser holds on this site's clipboard access; undefined where it does not say (Safari, Firefox). */
export async function clipboardPermission(): Promise<
  PermissionState | undefined
> {
  // The DOM types' `PermissionName` lacks Chromium's `clipboard-read`.
  const descriptor: { name: string } = { name: "clipboard-read" };
  try {
    const status = await navigator.permissions.query(
      descriptor as PermissionDescriptor,
    );
    return status.state;
  } catch {
    return undefined;
  }
}

/** Why a clipboard read failed and what to do, in words; `permission` is the site's access after it failed. */
export function clipboardFailure(
  error: unknown,
  permission: PermissionState | undefined,
): string {
  const detail =
    error instanceof Error || error instanceof DOMException
      ? error.message.trim().replace(/\.$/, "")
      : "";
  const said = detail === "" ? "." : `: ${detail}.`;
  if (!(error instanceof DOMException) || error.name !== "NotAllowedError")
    return `Could not read the clipboard${said}`;
  if (permission === "denied")
    return "The browser blocks the clipboard for this site. Allow Clipboard in the browser's site settings, then try again.";
  // Chromium uses one error name for every refusal; only its message names this one.
  if (/not focused/i.test(detail))
    return "The app was not in focus. Tap Paste image again.";
  if (permission === "prompt")
    return "Clipboard access was not allowed. Tap Paste image again, then Allow.";
  return `The browser did not allow reading the clipboard${said}`;
}

/**
 * The pictures on the clipboard, one file per item; empty when it holds none.
 * Call it straight from a tap. Rejects when the browser or the user refuses.
 */
export async function readClipboardImages(): Promise<File[]> {
  const files: File[] = [];
  for (const item of await navigator.clipboard.read()) {
    // One item is one picture, in every format the browser offers.
    const type = item.types.find((each) => each.startsWith("image/"));
    if (type === undefined) continue;
    const blob = await item.getType(type);
    const subtype = type.slice("image/".length).replace(/\+.*$/, "");
    const ext = subtype === "jpeg" ? "jpg" : subtype;
    const number = files.length === 0 ? "" : `-${files.length + 1}`;
    files.push(new File([blob], `pasted-image${number}.${ext}`, { type }));
  }
  return files;
}
