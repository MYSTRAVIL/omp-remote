import type { TranscriptState } from "../../src/core/transcript";
import type { JobsStripProps } from "../../src/ui/conversation/running-work";

/** The strip's props with a transcript a test can swap, as the store does on each frame. */
export function reactiveStripProps(initial: JobsStripProps): {
  props: JobsStripProps;
  setTranscript(next: TranscriptState): void;
} {
  let transcript = $state.raw(initial.transcript);
  return {
    props: {
      ...initial,
      get transcript() {
        return transcript;
      },
    },
    setTranscript(next) {
      transcript = next;
    },
  };
}
