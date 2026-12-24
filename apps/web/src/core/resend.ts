import type { ControlFrame } from "@omp-remote/protocol";
import { dataUrlBlob } from "./base64";
import { randomId } from "./ids";
import type { AppStore, FailedPrompt } from "./store";
import type { PromptCommand, SentImage } from "./transcript";

type PromptFrame = Extract<ControlFrame, { t: "prompt" }>;

/** Where a prompt goes: its echo's store and the link. */
export interface PromptSink {
  store: AppStore;
  /** Hand the prompt to the link: true once taken (sent, or held for a live
   *  link, which fails its echo again if it drops it). */
  send(frame: PromptFrame): boolean;
}

export interface ResendDeps extends PromptSink {
  /** Upload one photo to `sessionId`'s machine; resolves its resource id. */
  upload(sessionId: string, file: File): Promise<string>;
  /** Whether to send the text alone: the photos' copies on this phone are gone. */
  confirmWithoutPhotos(): Promise<boolean>;
}

/** A prompt as the composer sends it (`ControlHandlers.onPrompt`). */
export interface NewPrompt {
  text: string;
  mode: PromptFrame["mode"];
  /** The resource ids of its uploads. */
  attachments?: string[] | undefined;
  /** Its photos and videos, for its echo to show. */
  images?: readonly SentImage[] | undefined;
  command?: PromptCommand | undefined;
}

/**
 * Send a prompt omp never saw, under a `clientId` of its own. Taken by the
 * link is enough: its echo shows it waiting while the client holds it for a
 * live link, and as not delivered if it is dropped. False leaves no echo.
 */
export function sendNewPrompt(
  { store, send }: PromptSink,
  sessionId: string,
  { text, mode, attachments, images, command }: NewPrompt,
): boolean {
  const clientId = randomId();
  const taken = send({
    t: "prompt",
    sessionId,
    text,
    mode,
    ...(attachments === undefined ? {} : { attachments }),
    ...(command === undefined ? {} : { command }),
    clientId,
  });
  if (taken)
    store.addPendingPrompt(
      sessionId,
      text,
      mode,
      clientId,
      images,
      command,
      attachments?.length ?? 0,
    );
  return taken;
}

/**
 * - `sent`: its echo waits: the same one again for a prompt not delivered, a
 *   new one for a failed turn's.
 * - `cancelled`: the user kept the photos rather than send the text alone.
 * - `photos-lost`: a photo-only prompt whose photos are gone; nothing to send.
 * - `upload-failed`: a photo did not reach the machine.
 * - `not-taken`: the link could not take the prompt (offline, not paired).
 * - `gone`: nothing to resend any more (confirmed, or sent again, meanwhile).
 */
export type ResendOutcome =
  | "sent"
  | "cancelled"
  | "photos-lost"
  | "upload-failed"
  | "not-taken"
  | "gone";

/** A prompt's photos, up on its machine again. */
interface Uploads {
  /** Their resource ids; undefined for none. */
  attachments: string[] | undefined;
  /** The user sends the text alone: the photos' copies are gone. */
  photosLost: boolean;
}

/**
 * The host keeps no upload, so a resent prompt's photos go up again from this
 * phone's copies; when those are gone the text goes alone, after a confirm.
 * The outcome instead when nothing is to be sent.
 */
async function uploadAgain(
  deps: ResendDeps,
  sessionId: string,
  prompt: FailedPrompt,
): Promise<Uploads | "photos-lost" | "cancelled" | "upload-failed"> {
  const files: File[] = [];
  let photosLost = prompt.attachmentsGone;
  for (const image of prompt.images) {
    // Never fetched: the app's policy (`connect-src`) refuses a fetch of a
    // `blob:` or `data:` URL.
    const bytes = image.file ?? dataUrlBlob(image.url);
    if (bytes === undefined) photosLost = true;
    else files.push(new File([bytes], image.name, { type: image.mimeType }));
  }
  if (photosLost) {
    if (prompt.text.trim() === "") return "photos-lost";
    if (!(await deps.confirmWithoutPhotos())) return "cancelled";
    return { attachments: undefined, photosLost };
  }
  if (files.length === 0) return { attachments: undefined, photosLost };
  const attachments: string[] = [];
  try {
    for (const file of files)
      attachments.push(await deps.upload(sessionId, file));
  } catch {
    return "upload-failed";
  }
  return { attachments, photosLost };
}

/**
 * Send the not-delivered prompt `clientId` of `sessionId` again, under its
 * ORIGINAL `clientId`, so the host never runs it twice: a host-agent that
 * already handed it to omp holds it back, and re-sends its echo if omp took
 * it in. Its photos: `uploadAgain`.
 */
export async function resendPrompt(
  deps: ResendDeps,
  sessionId: string,
  clientId: string,
): Promise<ResendOutcome> {
  const failed = deps.store.failedPrompt(sessionId, clientId);
  if (failed === undefined) return "gone";
  const uploads = await uploadAgain(deps, sessionId, failed);
  if (typeof uploads === "string") return uploads;
  // Confirmed or resent elsewhere while the photos went up: nothing to do.
  if (deps.store.failedPrompt(sessionId, clientId) === undefined) return "gone";
  const { attachments, photosLost } = uploads;
  const taken = deps.send({
    t: "prompt",
    sessionId,
    text: failed.text,
    mode: failed.mode,
    ...(failed.command === undefined ? {} : { command: failed.command }),
    ...(attachments === undefined ? {} : { attachments }),
    clientId,
  });
  if (!taken) return "not-taken";
  deps.store.retryPrompt(sessionId, clientId, photosLost);
  return "sent";
}

/**
 * Send the prompt of the failed turn whose error row is `errorId` again, as a
 * NEW prompt: omp took the first one in, so its host would hold a repeat of
 * its `clientId` back. The rule is read again right before it goes
 * (`failedTurnPrompts`), and its echo then ends it, so a second tap or a send
 * from elsewhere meanwhile never sends it twice.
 */
export async function resendFailedTurn(
  deps: ResendDeps,
  sessionId: string,
  errorId: string,
): Promise<ResendOutcome> {
  const failed = deps.store.failedTurnPrompt(sessionId, errorId);
  if (failed === undefined) return "gone";
  const uploads = await uploadAgain(deps, sessionId, failed);
  if (typeof uploads === "string") return uploads;
  if (deps.store.failedTurnPrompt(sessionId, errorId) === undefined)
    return "gone";
  const taken = sendNewPrompt(deps, sessionId, {
    text: failed.text,
    mode: failed.mode,
    command: failed.command,
    attachments: uploads.attachments,
    images: uploads.photosLost ? [] : failed.images,
  });
  return taken ? "sent" : "not-taken";
}
