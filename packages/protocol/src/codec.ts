import type { z } from "zod";
import { AnyFrame, type Frame } from "./frames";

/** Why a line was no frame. Names fields only, never their values: a frame
 *  carries the user's text. */
export interface FrameRejection {
  code: "invalid-json" | "invalid-frame";
  /** The `t` the line claims, cut; absent when it has none. */
  type?: string;
  /** The first field that broke the contract and how, e.g.
   *  `commands.3.name too_big`. */
  problem?: string;
}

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
 * it again, forever.
 */
export class FrameDecoder {
  #buf = "";
  readonly #rejected: (rejection: FrameRejection) => void;

  constructor(rejected: (rejection: FrameRejection) => void) {
    this.#rejected = rejected;
  }
  push(chunk: string | Uint8Array): Frame[] {
    this.#buf +=
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    const out: Frame[] = [];
    for (;;) {
      const nl = this.#buf.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buf.slice(0, nl);
      this.#buf = this.#buf.slice(nl + 1);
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
    return out;
  }
}
