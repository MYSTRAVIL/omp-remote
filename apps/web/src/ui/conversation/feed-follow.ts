import {
  type FollowEvent,
  type ScrollMetrics,
  isUpwardKey,
} from "../../core/scroll-follow";

/** What a feed that follows its newest row (`core/scroll-follow.ts`) is told
 *  by its reader's scrolls, wheel, touches and keys. */
export interface FeedFollow {
  /** A follow event from the reader. */
  apply(event: FollowEvent): void;
  metrics(): ScrollMetrics;
  /** The feed scrolled, by the reader or by code. */
  onScroll(): void;
  /** Sizes changed between draws: images decoding, a card opening, a resized
   *  viewport, the keyboard opening. */
  settle(): void;
  /** The width the feed's own scrollbar takes beside its content (0 for an
   *  overlay scrollbar); told on attach and whenever it changes. */
  onGutter(px: number): void;
}

/** A scroller inside the feed (tool preview, text box) that can still move
 *  up takes the gesture itself; the feed does not move. */
function nestedScrollsUp(feed: Element, target: EventTarget | null): boolean {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== feed;
    node = node.parentElement
  )
    if (node.scrollTop > 0) return true;
  return false;
}

/**
 * The feed's scroll, wheel, touch and key listeners (passive where they only
 * watch), and its size watch, for an `{@attach}`. Returns their teardown.
 */
export function watchFollowFeed(
  node: HTMLElement,
  follow: FeedFollow,
): () => void {
  let touchY: number | null = null;
  const endTouch = (): void => {
    touchY = null;
  };
  const listeners: [string, EventListener, AddEventListenerOptions?][] = [
    ["scroll", () => follow.onScroll()],
    [
      "wheel",
      (event) => {
        // Ctrl+wheel is a pinch-zoom; a nested scroller consumes its own wheel.
        if (!(event instanceof WheelEvent) || event.ctrlKey) return;
        follow.apply({ kind: "interact" });
        if (event.deltaY < 0 && !nestedScrollsUp(node, event.target))
          follow.apply({ kind: "intentUp", metrics: follow.metrics() });
      },
      { passive: true },
    ],
    [
      "touchstart",
      (event) => {
        follow.apply({ kind: "interact" });
        touchY =
          event instanceof TouchEvent
            ? (event.touches[0]?.clientY ?? null)
            : null;
      },
      { passive: true },
    ],
    [
      "touchmove",
      (event) => {
        const y =
          event instanceof TouchEvent ? event.touches[0]?.clientY : undefined;
        if (y === undefined) return;
        // A finger moving down drags the content down: the reader goes up.
        if (
          touchY !== null &&
          y > touchY &&
          !nestedScrollsUp(node, event.target)
        )
          follow.apply({ kind: "intentUp", metrics: follow.metrics() });
        touchY = y;
      },
      { passive: true },
    ],
    [
      // A file opened in a reply grows below the tap. Followed, the newest row
      // would push it out of the top.
      "click",
      (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(".embed-open")
        )
          follow.apply({ kind: "seek", metrics: follow.metrics() });
      },
    ],
    ["touchend", endTouch],
    ["touchcancel", endTouch],
    [
      "keydown",
      (event) => {
        // These keys scroll the feed only when the feed itself has focus; in
        // a question's textarea or radio group they edit or choose instead.
        if (
          event instanceof KeyboardEvent &&
          event.target === node &&
          isUpwardKey(event.key, event.shiftKey)
        )
          follow.apply({ kind: "intentUp", metrics: follow.metrics() });
      },
    ],
  ];
  for (const [type, listener, options] of listeners)
    node.addEventListener(type, listener, options);
  const resize = new ResizeObserver(() => {
    follow.settle();
    // The feed has no borders, so this is its scrollbar's gutter. A change in
    // it resizes the content box, which is what this observer watches.
    follow.onGutter(node.offsetWidth - node.clientWidth);
  });
  resize.observe(node);
  if (node.firstElementChild) resize.observe(node.firstElementChild);
  return () => {
    for (const [type, listener, options] of listeners)
      node.removeEventListener(type, listener, options);
    resize.disconnect();
  };
}
