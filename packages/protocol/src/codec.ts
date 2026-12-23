import type { z } from "zod";
import { AnyFrame, type Frame } from "./frames";

/** Why a line was no frame. Names fields only, never their values: a frame
 *  carries the user's text. */
export interface FrameRejection {
  /** `line-too-long`: over {@link MAX_LINE_CHARS}. A line this side was about
   *  to send is skipped; one coming in ends the connection. */
  code: "invalid-json" | "invalid-frame" | "line-too-long";
  /** The `t` the line claims, cut; absent when it has none. */
  type?: string;
  /** The first field that broke the contract and how, e.g.
   *  `commands.3.name too_big`. */
  problem?: string;
}

/**
 * The longest line the IPC link takes, in characters. Most frames are far
 * smaller: an upload or image chunk is 64 KiB of base64, and a tool's output
 * goes as a short preview. A message's text has no bound of its own, but one a
 * phone sends or gets crosses a WebSocket that takes at most 16 MiB, sealed
 * and in base64, so about 12 MiB of JSON. This is well over twice that: only
 * a peer that never ends its line reaches it.
 */
export const MAX_LINE_CHARS = 32 * 1024 * 1024;

export function encodeFrame(frame: Frame): string {
  return `${JSON.stringify(frame)}\n`;
}

/** The first problem of the frame type `line` claims to be, out of what every
 *  member of the frame union said about it. */
function problemOf(issues: readonly z.core.$ZodIssue[]): string | undefined {
  // Another frame type's schema: its tag did not match.
  if (issues.some(({ path }) => path.length === 1 && path[0] === "t"))
    return undefined;
  for (const issue of issues) {
    if (issue.code === "invalid_union" && issue.errors.length > 0) {
      for (const errors of issue.errors) {
        const nested = problemOf(errors);
        if (nested !== undefined) return nested;
      }
      continue;
    }
    if (issue.path.length > 0) return `${issue.path.join(".")} ${issue.code}`;
  }
  return undefined;
}

function rejectionOf(json: unknown, error: z.ZodError): FrameRejection {
  const type =
    typeof json === "object" &&
    json !== null &&
    "t" in json &&
    typeof json.t === "string"
      ? json.t.slice(0, 40)
      : undefined;
  const problem = problemOf(error.issues);
  return {
    code: "invalid-frame",
    ...(type === undefined ? {} : { type }),
    ...(problem === undefined ? {} : { problem }),
  };
}

/**
 * Splits a stream into frames. A line that is no frame is skipped and
 * reported: closing the link over it would make a bridge reconnect and send
 * it again, forever. A line over `maxLine` is reported once and ends the
 * decoding: what follows it is dropped, and the caller hangs up.
 */
export class FrameDecoder {
  /** The start of a line whose end has not come yet. */
  #buf = "";
  #overflowed = false;
  readonly #rejected: (rejection: FrameRejection) => void;
  readonly #maxLine: number;

  constructor(
    rejected: (rejection: FrameRejection) => void,
    maxLine = MAX_LINE_CHARS,
  ) {
    this.#rejected = rejected;
    this.#maxLine = maxLine;
  }
  push(chunk: string | Uint8Array): Frame[] {
    const out: Frame[] = [];
    if (this.#overflowed) return out;
    const text =
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    // Only the new text is searched: a long line comes in many chunks.
    for (let from = 0; ; ) {
      const nl = text.indexOf("\n", from);
      const end = nl < 0 ? text.length : nl;
      if (this.#buf.length + end - from > this.#maxLine) {
        this.#overflowed = true;
        this.#buf = "";
        this.#rejected({ code: "line-too-long" });
        return out;
      }
      if (nl < 0) {
        this.#buf += text.slice(from);
        return out;
      }
      const line = this.#buf + text.slice(from, nl);
      this.#buf = "";
      from = nl + 1;
      if (line.trim() === "") continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        this.#rejected({ code: "invalid-json" });
        continue;
      }
      const parsed = AnyFrame.safeParse(json);
      if (parsed.success) out.push(parsed.data);
      else this.#rejected(rejectionOf(json, parsed.error));
    }
  }
}
