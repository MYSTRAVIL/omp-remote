import type { ControlFrame } from "@omp-remote/protocol";
import type { AppStore } from "./store";

type PromptFrame = Extract<ControlFrame, { t: "prompt" }>;

export interface ResendDeps {
  store: AppStore;
  /** Upload one photo to `sessionId`'s machine; resolves its resource id. */
  upload(sessionId: string, file: File): Promise<string>;
  /** Hand the prompt to the link: true once taken (sent, or held for a live
   *  link, which fails its echo again if it drops it). */
  send(frame: PromptFrame): boolean;
  /** Whether to send the text alone: the photos' copies on this phone are gone. */
  confirmWithoutPhotos(): Promise<boolean>;
  /** This phone's copy of a sent photo; rejects once it is gone. */
  readPhoto?(url: string): Promise<Blob>;
}

/**
 * - `sent`: the echo waits again, under the same `clientId`.
 * - `cancelled`: the user kept the photos rather than send the text alone.
 * - `photos-lost`: a photo-only prompt whose photos are gone; nothing to send.
 * - `upload-failed`: a photo did not reach the machine.
 * - `not-taken`: the link could not take the prompt (offline, not paired).
 * - `gone`: no not-delivered echo with that id (confirmed meanwhile).
 */
export type ResendOutcome =
  | "sent"
  | "cancelled"
  | "photos-lost"
  | "upload-failed"
  | "not-taken"
  | "gone";

async function fetchPhoto(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`photo copy gone: ${response.status}`);
  return response.blob();
}

/**
 * Send the not-delivered prompt `clientId` of `sessionId` again, under its
 * ORIGINAL `clientId`, so the host never runs it twice: a host-agent that
 * already handed it to omp holds it back, and re-sends its echo if omp took
 * it in. The host keeps no upload, so its photos go up again from this
 * phone's copies; when those are gone the text goes alone, after a confirm.
 */
export async function resendPrompt(
  deps: ResendDeps,
  sessionId: string,
  clientId: string,
): Promise<ResendOutcome> {
  const failed = deps.store.failedPrompt(sessionId, clientId);
  if (failed === undefined) return "gone";
  const readPhoto = deps.readPhoto ?? fetchPhoto;
  const files: File[] = [];
  let photosLost = failed.attachmentsGone;
  for (const image of failed.images) {
    try {
      const blob = await readPhoto(image.url);
      files.push(new File([blob], image.name, { type: image.mimeType }));
    } catch {
      photosLost = true;
      break;
    }
  }
  if (photosLost) {
    if (failed.text.trim() === "") return "photos-lost";
    if (!(await deps.confirmWithoutPhotos())) return "cancelled";
    files.length = 0;
  }
  const attachments: string[] = [];
  try {
    for (const file of files)
      attachments.push(await deps.upload(sessionId, file));
  } catch {
    return "upload-failed";
  }
  // Confirmed or resent elsewhere while the photos went up: nothing to do.
  if (deps.store.failedPrompt(sessionId, clientId) === undefined) return "gone";
  const taken = deps.send({
    t: "prompt",
    sessionId,
    text: failed.text,
    mode: failed.mode,
    ...(failed.command === undefined ? {} : { command: failed.command }),
    ...(attachments.length > 0 ? { attachments } : {}),
    clientId,
  });
  if (!taken) return "not-taken";
  deps.store.retryPrompt(sessionId, clientId, photosLost);
  return "sent";
}
