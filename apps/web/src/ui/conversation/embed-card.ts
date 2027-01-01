import type { EmbedErrorFrame } from "@omp-remote/protocol";

/** Why a file of an embed does not show. */
export const EMBED_PROBLEM: Record<EmbedErrorFrame["code"], string> = {
  missing: "The file is not on the host any more.",
  tooLarge: "The file is too large to send.",
  failed: "The host could not prepare the file.",
  noFfmpeg: "The host needs ffmpeg for this file.",
};
