/// <reference lib="webworker" />
/**
 * Import this before `beautiful-mermaid` in a worker. Its layout engine, elkjs,
 * takes a scope without a `document` for its own worker, and then installs
 * itself as the message handler and exports no engine; it only asks whether
 * the name exists. `beautiful-mermaid` hides `self` from it for the same
 * reason and then assigns it back, which throws in a module: a browser worker's
 * `self` has only a getter. Without both, every flowchart fails.
 */
Object.defineProperties(self, {
  document: { value: {} },
  self: { value: self, writable: true, configurable: true },
});
