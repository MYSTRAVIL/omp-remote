import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";

/**
 * The transport seam the interaction flows need: raise a request to the client and
 * await the reply. Resolves `undefined` when the request is cancelled/aborted (e.g.
 * the local side answered first, or the turn was aborted) rather than answered.
 * `SessionBridge` implements it; tests supply a fake.
 */
export interface InteractionRaiser {
  raiseInteraction(
    id: string,
    payload: InteractionPayload,
    signal?: AbortSignal,
  ): Promise<InteractionResponse | undefined>;
}

/** The remote side of a shadowed `ask`: what to raise, and how a reply answers it. */
export interface RemoteAsk<T> {
  raiser: InteractionRaiser;
  payload: InteractionPayload;
  /**
   * The tool result for the client's reply, or undefined when the reply is no
   * answer to it: the same request is raised again, so the client asks again.
   */
  answer(response: InteractionResponse): T | undefined;
}

/**
 * Run a shadowed `ask`: race a local answerer (the desk terminal, via the native
 * `ask` tool) against the remote client (the phone). The first real answer wins and
 * the loser is aborted — mirroring omp's own collab UI delegation, so answering at
 * the desk still works while the session is also reachable from the phone. Remote-only
 * when there is no local answerer; local-only when there is no client. The outer
 * `signal` (turn abort) rejects both.
 *
 * Generic over the tool-result type `T` so this module stays decoupled from omp's
 * `AgentToolResult`: the caller supplies `invokeLocal` (native result) and
 * `remote.answer` (the same result shape from the phone's reply).
 */
export function runShadowAsk<T>(deps: {
  id: string;
  remote?: RemoteAsk<T>;
  invokeLocal?: (signal: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  const { id, remote, invokeLocal, signal } = deps;
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const localAbort = new AbortController();
  const remoteAbort = new AbortController();
  let settled = false;

  const finishOuter = (): void => {
    if (settled) return;
    settled = true;
    localAbort.abort();
    remoteAbort.abort();
    reject(new Error("omp-remote: ask aborted"));
  };
  if (signal?.aborted) {
    finishOuter();
    return promise;
  }
  signal?.addEventListener("abort", finishOuter, { once: true });

  const win = (result: T, loser: AbortController): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", finishOuter);
    loser.abort();
    resolve(result);
  };

  if (invokeLocal) {
    invokeLocal(localAbort.signal).then(
      (result) => win(result, remoteAbort),
      () => {
        // Local aborted (remote won) or failed: let the remote answer stand.
      },
    );
  }
  if (remote) {
    const ask = (): void => {
      remote.raiser
        .raiseInteraction(id, remote.payload, remoteAbort.signal)
        .then(
          (response) => {
            if (response === undefined || settled) return;
            const result = remote.answer(response);
            if (result === undefined) ask();
            else win(result, localAbort);
          },
          () => {
            // Remote cancelled/failed: let the local answer stand.
          },
        );
    };
    ask();
  }
  if (!invokeLocal && !remote) {
    reject(new Error("omp-remote: ask has no local or remote answerer"));
  }
  return promise;
}
