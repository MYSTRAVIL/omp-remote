import { mount, unmount } from "svelte";
import Markdown from "../../src/ui/conversation/Markdown.svelte";
import Media from "../../src/ui/conversation/Media.svelte";
import Thinking from "../../src/ui/conversation/Thinking.svelte";
import ToolCard from "../../src/ui/conversation/ToolCard.svelte";
import ToolGroup from "../../src/ui/conversation/ToolGroup.svelte";
import type { MarkdownProps } from "../../src/ui/conversation/markdown";
import type { MediaProps } from "../../src/ui/conversation/media";
import type {
  ThinkingProps,
  ToolCardProps,
  ToolGroupProps,
} from "../../src/ui/conversation/tool-card";
import { adoptSnippet } from "./adopt";

export type { MarkdownProps, MediaProps };

// Test drivers: transcript parts mounted on their own, outside a session
// view. Pass `islandProps(…)` as `props` to change them later.

/** What `mount(Markdown, …)` and `mount(Media, …)` return: pass it to `unmount`. */
export type MarkdownIsland = Record<string, unknown>;
export type MediaIsland = Record<string, unknown>;

export function mountMarkdown(
  target: Element,
  props: MarkdownProps,
): MarkdownIsland {
  return mount(Markdown, { target, props });
}

export function mountMedia(target: Element, props: MediaProps): MediaIsland {
  return mount(Media, { target, props });
}

/** A card mounted in a detached node; `node` is its root, placed where the test puts it. */
export interface CardIsland<P> {
  /** The card's root element. */
  readonly node: HTMLDetailsElement;
  /**
   * The card's props: assign a field to redraw. An entry (or a group's
   * `tools`) is raw state, never proxied, so assign a new object or array
   * on each draw: the store changes entries in place.
   */
  readonly props: P;
  /** Unmount the card; its root leaves the document, wherever it is. */
  destroy(): void;
}

/** A group line, with the node its run's cards go in. */
export interface ToolGroupIsland extends CardIsland<ToolGroupProps> {
  /** The owner's container for the run's cards and thinking rows, in the group's body. */
  readonly body: HTMLElement;
}

/** Mount a card in a detached node and hand back its one root element. */
function detached(render: (target: HTMLElement) => Record<string, unknown>): {
  node: HTMLDetailsElement;
  destroy(): void;
} {
  const target = document.createElement("div");
  const instance = render(target);
  const node = target.firstElementChild;
  if (!(node instanceof HTMLDetailsElement)) {
    void unmount(instance);
    throw new Error("a transcript card renders one details element");
  }
  return { node, destroy: () => void unmount(instance) };
}

/** A tool call's card; see `ToolCardProps`. */
export function mountToolCard(init: ToolCardProps): CardIsland<ToolCardProps> {
  let entry = $state.raw(init.entry);
  let open = $state(init.open);
  const props: ToolCardProps = {
    get entry() {
      return entry;
    },
    set entry(next) {
      entry = next;
    },
    get open() {
      return open;
    },
    set open(next) {
      open = next;
    },
    onToggle: init.onToggle,
    onFetchOutput: init.onFetchOutput,
    media: init.media,
  };
  return { ...detached((target) => mount(ToolCard, { target, props })), props };
}

/** A thinking row; see `ThinkingProps`. */
export function mountThinking(init: ThinkingProps): CardIsland<ThinkingProps> {
  let entry = $state.raw(init.entry);
  let ended = $state(init.ended);
  let timestamps = $state(init.timestamps);
  let timeFormat = $state(init.timeFormat);
  let open = $state(init.open);
  const props: ThinkingProps = {
    get entry() {
      return entry;
    },
    set entry(next) {
      entry = next;
    },
    get ended() {
      return ended;
    },
    set ended(next) {
      ended = next;
    },
    get timestamps() {
      return timestamps;
    },
    set timestamps(next) {
      timestamps = next;
    },
    get timeFormat() {
      return timeFormat;
    },
    set timeFormat(next) {
      timeFormat = next;
    },
    get open() {
      return open;
    },
    set open(next) {
      open = next;
    },
    onToggle: init.onToggle,
    onOverlay: init.onOverlay,
    media: init.media,
  };
  return { ...detached((target) => mount(Thinking, { target, props })), props };
}

/** A group line over a run of calls; see `ToolGroupProps`. The owner moves
 *  the run's nodes into `body`. */
export function mountToolGroup(
  init: Omit<ToolGroupProps, "children">,
): ToolGroupIsland {
  const body = document.createElement("div");
  let tools = $state.raw(init.tools);
  let open = $state(init.open);
  const props: ToolGroupProps = {
    get tools() {
      return tools;
    },
    set tools(next) {
      tools = next;
    },
    get open() {
      return open;
    },
    set open(next) {
      open = next;
    },
    onToggle: init.onToggle,
    children: adoptSnippet(body),
  };
  return {
    ...detached((target) => mount(ToolGroup, { target, props })),
    props,
    body,
  };
}
