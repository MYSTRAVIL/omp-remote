// The words for a session's prompt cache: how long the next message still
// reads the conversation from the provider's cache, at a fraction of the price
// of sending it again.
import type { DateTimePreference } from "@mystravil/hardpoint";
import type { PromptCache } from "@omp-remote/protocol";
import { formatTokens } from "./conversation/composer";
import { messageTime } from "./date-time";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The header warns in the cache's last ten minutes, or in the last sixth of
 *  a shorter life. */
const SOON_MS = 10 * MINUTE;

/** Why a cache is cold, by omp's name for it; one it adds later says nothing. */
const REASONS: Record<string, string> = {
  "refresh-missed": "the provider dropped it",
  model: "the model changed",
  thinking: "the effort changed",
  tools: "the tools changed",
  "system-prompt": "the system prompt changed",
  retention: "the cache setting changed",
  compaction: "the context was compacted",
};

function expired(cache: PromptCache, now: number): boolean {
  return (
    cache.reason === "expired" ||
    (cache.state === "warm" &&
      cache.expiresAt !== undefined &&
      cache.expiresAt <= now)
  );
}

/** The header's readout; `soon` while the cache is about to expire. Undefined
 *  for a cache that never does. */
export function cacheLabel(
  cache: PromptCache,
  now: number,
): { text: string; soon: boolean } | undefined {
  if (expired(cache, now)) return { text: "Cache expired", soon: false };
  if (cache.state === "cold") return { text: "Not cached", soon: false };
  if (cache.expiresAt === undefined) return undefined;
  const left = cache.expiresAt - now;
  return {
    text:
      left > 2 * HOUR
        ? `Cache ${Math.floor(left / HOUR)} h`
        : `Cache ${Math.ceil(left / MINUTE)} min`,
    soon: left <= Math.min(SOON_MS, (cache.ttlMs ?? HOUR) / 6),
  };
}

/** The Model and effort sheet's sentence: until when, or why not, and what the
 *  next message costs. */
export function cacheDetail(
  cache: PromptCache,
  format: DateTimePreference,
  now: number,
): string {
  const tokens = formatTokens(cache.tokens);
  const at =
    cache.expiresAt === undefined
      ? ""
      : ` ${messageTime(cache.expiresAt, format, now).text}`;
  if (expired(cache, now))
    return `Cache expired${at}. The next message sends all ${tokens} tokens again.`;
  if (cache.state === "cold") {
    const why = REASONS[cache.reason ?? ""];
    return `Not cached${why ? `: ${why}` : ""}. The next message sends up to ${tokens} tokens again.`;
  }
  return `Cached${at ? ` until${at}` : ", with no expiry"}. The next message reads the conversation from the cache.`;
}
