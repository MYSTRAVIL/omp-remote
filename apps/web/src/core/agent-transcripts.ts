import type { TranscriptState } from "./transcript";

/** The shortest gap between two fetches of one running subagent's rows. */
export const AGENT_REFETCH_MS = 3_000;

/**
 * One subagent's transcript as this phone last fetched it
 * (`agentTranscriptFetch`, answered by `agentTranscript`).
 *
 * - `loading`: no answer yet; the first one is out, or must be asked for
 *   again (`asked` unset: a new link lost it).
 * - `ready`: `transcript` holds the newest answer. A refresh may be out
 *   meanwhile (`asked` set); the rows stay until it lands.
 * - `error`: the host could not read the transcript, or this phone could not
 *   ask (`error` says which). A transcript fetched before stays.
 */
export interface AgentTranscriptView {
  status: "loading" | "ready" | "error";
  transcript?: TranscriptState;
  /** The host left earlier rows out of the last answer. */
  older: boolean;
  error?: string;
  /** The `reqId` of the fetch still out; only its answer is taken. */
  asked?: string;
  /** This phone's clock when the last fetch went out. */
  askedAt?: number;
  /** The subagent's `lastActivity` when the last fetch went out. */
  askedActivity?: number;
}

/**
 * How long to wait before fetching a subagent's rows while its view is open:
 * 0 for the first fetch (or one a lost link cut), undefined when none is due
 * (a fetch is out, an error waits for Retry, or the subagent did nothing
 * since the last fetch), else the ms left until {@link AGENT_REFETCH_MS} has
 * passed since the last one. A subagent that stopped moves its
 * `lastActivity` once more, so its last rows are fetched too.
 */
export function fetchDelay(
  view: AgentTranscriptView | undefined,
  lastActivity: number,
  now: number,
): number | undefined {
  if (view === undefined) return 0;
  if (view.asked !== undefined || view.status === "error") return undefined;
  if (view.status === "loading" || view.askedActivity === undefined) return 0;
  if (view.askedActivity === lastActivity) return undefined;
  return Math.max(0, (view.askedAt ?? now) + AGENT_REFETCH_MS - now);
}
