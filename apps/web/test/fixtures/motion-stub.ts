// What the app's motion (Hardpoint's `enter`, `pane` and `listed`, and
// Svelte's transitions) played, in a happy-dom test. happy-dom draws nothing
// and loads no stylesheet. `stubMotion()` records each `animate()` call
// instead of running it, gives elements the motion tokens Hardpoint's
// tokens.css sets (on every element: happy-dom does not inherit custom
// properties), and answers the reduced-motion query (`reduced`). `restore()`
// undoes all three. A recorded animation runs until the test calls its
// `finish()`, except one of no duration (Svelte starts each transition with
// one), which finishes on the next microtask as a browser's would.

export interface Played {
  node: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  /** Ends it as a browser would at its end: `onfinish` runs and `finished` resolves. */
  finish(): void;
}

const TOKENS = `* {
  --dur-page: 160ms;
  --dur-page-exit: 110ms;
  --dur-expand: 120ms;
  --dur-arrive: 150ms;
  --dur-leave: 110ms;
  --settle: cubic-bezier(0.2, 0.7, 0.2, 1);
}`;

export function stubMotion(options: { reduced?: boolean } = {}): {
  played: Played[];
  restore(): void;
} {
  const played: Played[] = [];
  const proto = Element.prototype;
  const realAnimate = Object.getOwnPropertyDescriptor(proto, "animate");
  const realMatchMedia = window.matchMedia;

  Object.defineProperty(proto, "animate", {
    configurable: true,
    writable: true,
    value(
      this: Element,
      keyframes: Keyframe[],
      timing: KeyframeAnimationOptions,
    ): Animation {
      const finished = Promise.withResolvers<Animation>();
      // The parts of an Animation that Hardpoint's motion and Svelte's transitions use.
      const stand: {
        id: string;
        playState: AnimationPlayState;
        currentTime: number;
        onfinish: (() => void) | null;
        finished: Promise<Animation>;
        cancel(): void;
      } = {
        id: "",
        playState: "running",
        currentTime: 0,
        onfinish: null,
        finished: finished.promise,
        cancel(): void {
          stand.playState = "idle";
        },
      };
      const animation = stand as unknown as Animation; // a stand-in: happy-dom runs no animations
      const finish = (): void => {
        if (stand.playState !== "running") return;
        stand.playState = "finished";
        stand.onfinish?.();
        finished.resolve(animation);
      };
      played.push({ node: this, keyframes, options: timing, finish });
      if (!timing?.duration) queueMicrotask(finish);
      return animation;
    },
  });
  window.matchMedia = (query: string): MediaQueryList => {
    const list = realMatchMedia.call(window, query);
    if (query.includes("prefers-reduced-motion: reduce"))
      Object.defineProperty(list, "matches", {
        value: options.reduced === true,
      });
    return list;
  };
  const sheet = document.createElement("style");
  sheet.textContent = TOKENS;
  document.head.append(sheet);

  return {
    played,
    restore(): void {
      if (realAnimate) Object.defineProperty(proto, "animate", realAnimate);
      else Reflect.deleteProperty(proto, "animate");
      window.matchMedia = realMatchMedia;
      sheet.remove();
    },
  };
}
