/**
 * The whole output text of finished tool calls whose phone card shows only
 * the head (`clippedToolOutput`), kept per session so a phone can ask for it
 * (`toolOutputFetch`). In memory only, like retained images: a host-agent
 * restart forgets it, and the phone then hears `expired`.
 */

/** Per-session budget, in UTF-8 bytes. The oldest outputs give way first; an
 *  output larger than the whole budget is not kept. */
export const TOOL_OUTPUT_RETAIN_BYTES = 2 * 1024 * 1024;

interface KeptOutput {
  text: string;
  bytes: number;
}

interface SessionOutputs {
  /** callId → output, oldest first. */
  calls: Map<string, KeptOutput>;
  bytes: number;
}

export class ToolOutputs {
  readonly #sessions = new Map<string, SessionOutputs>();
  readonly #budget: number;

  constructor(budget: number = TOOL_OUTPUT_RETAIN_BYTES) {
    this.#budget = budget;
  }

  /** Keep `text` as `callId`'s output, newest in its session, evicting the
   *  session's oldest outputs to stay in budget. False when `text` alone is
   *  over budget: nothing is kept for the call then. */
  keep(sessionId: string, callId: string, text: string): boolean {
    let session = this.#sessions.get(sessionId);
    if (session) this.#forget(session, callId);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.#budget) return false;
    if (!session) {
      session = { calls: new Map(), bytes: 0 };
      this.#sessions.set(sessionId, session);
    }
    for (const oldest of session.calls.keys()) {
      if (session.bytes + bytes <= this.#budget) break;
      this.#forget(session, oldest);
    }
    session.calls.set(callId, { text, bytes });
    session.bytes += bytes;
    return true;
  }

  /** `callId`'s kept output, or undefined when it is not (or no longer) kept. */
  get(sessionId: string, callId: string): string | undefined {
    return this.#sessions.get(sessionId)?.calls.get(callId)?.text;
  }

  /** Forget every output a retired session kept. */
  drop(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  /** Forget one call's output, as a session's clear drops its card. */
  forget(sessionId: string, callId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session) this.#forget(session, callId);
  }

  #forget(session: SessionOutputs, callId: string): void {
    const kept = session.calls.get(callId);
    if (!kept) return;
    session.calls.delete(callId);
    session.bytes -= kept.bytes;
  }
}
