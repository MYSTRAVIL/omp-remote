/// <reference lib="dom" />
import type { Subscribable } from "./tracker.svelte";

/** Runs `run` once, before the next paint; the result cancels it. */
export type FrameScheduler = (run: () => void) => () => void;

/** The window's animation frames, as a `FrameScheduler`. */
export function animationFrames(run: () => void): () => void {
  const id = requestAnimationFrame(run);
  return () => cancelAnimationFrame(id);
}

/**
 * A source's changes, passed on at most once a frame. A replay or a busy
 * stream changes the store many times between two paints; what reads the
 * store through this (`tracker(perFrame)`) reads it once a paint. It
 * listens to the source only while something listens to it.
 */
export class PerFrame implements Subscribable {
  readonly #source: Subscribable;
  readonly #schedule: FrameScheduler;
  readonly #listeners = new Set<() => void>();
  #unsubscribe: (() => void) | undefined;
  /** Cancels the frame a change waits for; undefined while none waits. */
  #cancel: (() => void) | undefined;

  constructor(
    source: Subscribable,
    schedule: FrameScheduler = animationFrames,
  ) {
    this.#source = source;
    this.#schedule = schedule;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    if (this.#unsubscribe === undefined)
      this.#unsubscribe = this.#source.subscribe(() => this.#changed());
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      this.#cancel?.();
      this.#cancel = undefined;
    };
  }

  /** Pass on a change that waits for its frame now (a no-op when none waits). */
  flush(): void {
    if (this.#cancel === undefined) return;
    this.#cancel();
    this.#cancel = undefined;
    this.#notify();
  }

  #changed(): void {
    if (this.#cancel !== undefined) return;
    this.#cancel = this.#schedule(() => {
      this.#cancel = undefined;
      this.#notify();
    });
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
