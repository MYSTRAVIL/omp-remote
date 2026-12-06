import { createSubscriber } from "svelte/reactivity";

/** The core/ subscribe contract: a synchronous listener and an unsubscribe. */
export interface Subscribable {
  subscribe(listener: () => void): () => void;
}

/**
 * Makes reads of a core/ object reactive. Call the returned function in a
 * `$derived`, `$effect` or the template before reading the object: Svelte reruns
 * the read on the object's next change, and unsubscribes once nothing reads it.
 */
export function tracker(source: Subscribable): () => void {
  return createSubscriber((update) => source.subscribe(update));
}
