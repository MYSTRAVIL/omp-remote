import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { PromptCache } from "@omp-remote/protocol";

/**
 * What the session's next message finds in the provider's prompt cache, as
 * omp's own `cache` status segment reads it; undefined when omp has nothing to
 * say (no cached reply yet, a provider without a cache, an omp before 18.17).
 * `nextTokens` is the context's token count, so omp need not count it again.
 */
export function readPromptCache(
  session: AgentSession | undefined,
  nextTokens: number | undefined,
  now = Date.now(),
): PromptCache | undefined {
  try {
    // An older omp lacks the call, whatever the types say.
    const status = session?.getPromptCacheStatus?.(now, nextTokens);
    if (status === undefined) return undefined;
    const { state, reason, ttlMs } = status;
    const expiresAt =
      reason === undefined
        ? status.expiresAt
        : reason.kind === "expired"
          ? reason.at
          : undefined;
    return {
      state,
      ...(reason === undefined ? {} : { reason: reason.kind }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
      tokens: status.nextTokens,
    };
  } catch {
    // A readout only: omp's answer changed shape, so there is none.
    return undefined;
  }
}
