/// <reference lib="webworker" />
/**
 * Lays mermaid diagrams out for `mermaid.svelte.ts`, off the page's thread:
 * loading the layout engine and its first run take most of a second on a
 * phone.
 */
// First: the layout engine checks its scope as it loads.
import "./elk-in-worker";
import { type RenderOptions, renderMermaidSVG } from "beautiful-mermaid";

export interface MermaidRequest {
  readonly id: number;
  readonly source: string;
  readonly options: RenderOptions;
}

export interface MermaidAnswer {
  readonly id: number;
  /** Undefined for a kind or a source the renderer does not know. */
  readonly svg: string | undefined;
}

// In a shared tsc program the DOM lib types `self` as `Window`; here it is the
// worker's own scope. Narrow it at this runtime boundary.
const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent<MermaidRequest>): void => {
  let svg: string | undefined;
  try {
    svg = renderMermaidSVG(data.source, data.options);
  } catch {
    // Its parser throws on what it does not know.
  }
  const answer: MermaidAnswer = { id: data.id, svg };
  scope.postMessage(answer);
};
