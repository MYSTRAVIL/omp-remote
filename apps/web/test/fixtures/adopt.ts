import { type Snippet, createRawSnippet } from "svelte";

/**
 * During the move to Svelte: a snippet prop, for an island, that shows
 * hand-built nodes in a plain `<div>` while the component renders it, and
 * detaches them again (their owner keeps them) when it stops.
 */
export function adoptSnippet(...nodes: HTMLElement[]): Snippet {
  return createRawSnippet(() => ({
    render: () => "<div></div>",
    setup: (target) => {
      target.append(...nodes);
      return () => {
        for (const node of nodes) node.remove();
      };
    },
  }));
}
