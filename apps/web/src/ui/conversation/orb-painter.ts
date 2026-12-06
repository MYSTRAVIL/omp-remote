/// <reference lib="dom" />
import type { ClassValue } from "svelte/elements";
import type {
  Dot,
  ModeFrame,
  ModeOpts,
  OrbFrame,
  OrbSize,
  OrbState,
} from "thinking-orbs/engine";
import {
  MODE_FRAMES,
  finalizeFrame,
  paintFrame,
  paintLines,
  resolvePreset,
} from "thinking-orbs/engine";

/** Props of `Orb.svelte`. */
export interface OrbProps {
  /** What the orb shows; `null` fades it out, then hides the canvas. */
  state: OrbState | null;
  /** Tuned size preset in CSS px (64 chat-avatar, 20 inline). @default 64 */
  size?: OrbSize;
  /** Dark substrate → light ink. The app is dark. @default true */
  dark?: boolean;
  /** Fixed aria-label; otherwise the per-state default (`ORB_LABELS`). */
  label?: string;
  /** Classes on the canvas. */
  class?: ClassValue;
  /** Morph duration in ms between states (and on fade in/out). @default 380 */
  transitionMs?: number;
}

// A framework-free driver for the `thinking-orbs` engine, attached to the
// `<canvas>` `Orb.svelte` renders: it resolves a (state, size) preset once and
// paints the mode's geometry on a shared `performance.now()` clock so every
// mounted orb stays in phase. This is the vanilla equivalent of the library's
// React component — same DPR cap, offscreen/hidden-tab pausing, and
// reduced-motion static frame.

/** Per-state default accessible label; `breathing` reads as "Thinking…". */
export const ORB_LABELS: Record<OrbState, string> = {
  working: "Working…",
  searching: "Searching…",
  solving: "Solving…",
  listening: "Listening…",
  connecting: "Connecting…",
  weaving: "Weaving…",
  composing: "Composing…",
  breathing: "Thinking…",
  shaping: "Shaping…",
};

export interface OrbPainterOptions {
  /** Tuned size preset in CSS px (64 chat-avatar, 20 inline). */
  size: OrbSize;
  /** Dark substrate → light ink. */
  dark: boolean;
  /** Morph duration in ms between states (and on fade in/out). */
  transitionMs: number;
  /** The canvas should show (a state is drawn or fading out) or hide. */
  onshown(shown: boolean): void;
}

interface OrbLayer {
  frameFn: ModeFrame;
  opts: ModeOpts;
  speed: number;
}

const EMPTY_FRAME: OrbFrame = { dots: [], lines: [] };

/** Linear interpolation. */
function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Sort a copy of the dots by their angle around the centre. */
function byAngle(dots: Dot[], cx: number, cy: number): Dot[] {
  return [...dots].sort(
    (p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx),
  );
}

/** A phantom dot at the centre (alpha 0) so count deltas emerge/collapse there. */
function seed(ref: Dot | undefined, cx: number, cy: number): Dot {
  return {
    x: cx,
    y: cy,
    z: ref?.z ?? 0,
    r: (ref?.r ?? 1) * 0.3,
    white: ref?.white ?? 0.5,
    a: 0,
  };
}

/** Interpolate one matched pair; a missing side is the centre seed. */
function morphDot(
  a: Dot | undefined,
  b: Dot | undefined,
  e: number,
  cx: number,
  cy: number,
): Dot {
  const from = a ?? seed(b, cx, cy);
  const to = b ?? seed(a, cx, cy);
  return {
    x: mix(from.x, to.x, e),
    y: mix(from.y, to.y, e),
    z: mix(from.z, to.z, e),
    r: mix(from.r, to.r, e),
    white: mix(from.white, to.white, e),
    a: mix(from.a ?? 1, to.a ?? 1, e),
  };
}

/**
 * Morph one dot cloud into another. Both are sorted by angle so a dot travels
 * the short way to its counterpart; the larger count sets the sample size, so a
 * sparser cloud splits to fill — or collapses from — the denser one, and any
 * leftover dots emerge from / sink into the centre.
 */
function morphFrame(from: Dot[], to: Dot[], e: number, size: number): OrbFrame {
  const k = Math.max(from.length, to.length);
  if (k === 0) return EMPTY_FRAME;
  const cx = size / 2;
  const cy = size / 2;
  const a = byAngle(from, cx, cy);
  const b = byAngle(to, cx, cy);
  const dots: Dot[] = [];
  for (let i = 0; i < k; i++) {
    const da = a[Math.floor((i * a.length) / k)];
    const db = b[Math.floor((i * b.length) / k)];
    dots.push(morphDot(da, db, e, cx, cy));
  }
  return finalizeFrame(dots, []);
}

/**
 * Paints one animated orb into a canvas it is attached to. Push state with
 * {@link setState}; `null` fades it out. A state change morphs — the outgoing
 * dot cloud reshapes into the incoming one — rather than hard-cutting. Call
 * {@link dispose} as the canvas goes so the rAF loop and observers are
 * released.
 */
export class OrbPainter {
  readonly #canvas: HTMLCanvasElement;
  readonly #ctx: CanvasRenderingContext2D | null;
  readonly #size: OrbSize;
  readonly #dark: boolean;
  readonly #dpr: number;
  readonly #transitionMs: number;
  readonly #onshown: (shown: boolean) => void;
  readonly #io: IntersectionObserver | null;
  readonly #reduceMq: MediaQueryList | null;
  #state: OrbState | null = null;
  /** The incoming state's render, or null while fading out to nothing. */
  #current: OrbLayer | null = null;
  /** The outgoing state's render while a crossfade is in flight. */
  #previous: OrbLayer | null = null;
  /** `performance.now()` when the current crossfade began; 0 once settled. */
  #transitionStart = 0;
  #raf = 0;
  #running = false;
  #visible = true;
  #reduced = false;

  readonly #onVisibility = (): void => this.#syncRunning();
  readonly #onReduce = (e: MediaQueryListEvent): void => {
    this.#reduced = e.matches;
    // A crossfade is motion: reduced-motion users get the settled frame at once.
    this.#previous = null;
    this.#transitionStart = 0;
    this.#stop();
    if (this.#reduced) this.#renderStatic();
    else this.#restart();
  };

  constructor(canvas: HTMLCanvasElement, options: OrbPainterOptions) {
    this.#canvas = canvas;
    this.#size = options.size;
    this.#dark = options.dark;
    this.#transitionMs = options.transitionMs;
    this.#onshown = options.onshown;
    this.#dpr = Math.min(
      2,
      (typeof devicePixelRatio !== "undefined" && devicePixelRatio) || 1,
    );
    canvas.width = Math.round(this.#size * this.#dpr);
    canvas.height = Math.round(this.#size * this.#dpr);
    this.#ctx = canvas.getContext("2d");

    this.#reduceMq =
      typeof matchMedia !== "undefined"
        ? matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this.#reduced = this.#reduceMq?.matches ?? false;
    this.#reduceMq?.addEventListener("change", this.#onReduce);

    // Pause offscreen orbs so a long session list costs only what's visible.
    this.#io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (entry) this.#visible = entry.isIntersecting;
            this.#syncRunning();
          })
        : null;
    this.#io?.observe(canvas);

    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.#onVisibility);
  }

  /** Switch the animation; `null` fades out. Crossfades from the current state. */
  setState(state: OrbState | null): void {
    if (state === this.#state) return;
    this.#state = state;

    let next: OrbLayer | null = null;
    if (state !== null) {
      const { mode, speed, opts } = resolvePreset(state, this.#size);
      next = { frameFn: MODE_FRAMES[mode], opts, speed };
      this.#onshown(true);
    }

    if (this.#reduced) {
      // Instant swap under reduced motion.
      this.#previous = null;
      this.#current = next;
      this.#transitionStart = 0;
      this.#stop();
      if (next) this.#renderStatic();
      else {
        this.#clear();
        this.#onshown(false);
      }
      return;
    }

    this.#previous = this.#current;
    this.#current = next;
    this.#transitionStart = performance.now();
    this.#restart();
  }

  dispose(): void {
    this.#stop();
    this.#io?.disconnect();
    this.#reduceMq?.removeEventListener("change", this.#onReduce);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.#onVisibility);
  }

  #restart(): void {
    this.#stop();
    if (this.#reduced) return;
    // Draw one frame immediately so a pause never blanks the canvas mid-fade.
    if (this.#current || this.#previous) this.#render(performance.now() / 1000);
    this.#syncRunning();
  }

  #syncRunning(): void {
    if (this.#reduced) return;
    const hidden =
      typeof document !== "undefined" && document.visibilityState === "hidden";
    const wants =
      (this.#current !== null || this.#previous !== null) &&
      this.#visible &&
      !hidden;
    if (wants) this.#start();
    else this.#stop();
  }

  #start(): void {
    if (this.#running || (!this.#current && !this.#previous)) return;
    this.#running = true;
    const loop = (): void => {
      if (!this.#running) return;
      this.#render(performance.now() / 1000);
      if (this.#running) this.#raf = requestAnimationFrame(loop);
    };
    this.#raf = requestAnimationFrame(loop);
  }

  #stop(): void {
    this.#running = false;
    cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  /** Paint one frame: the current geometry, or a dot-morph mid-transition. */
  #render(nowSec: number): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, this.#size, this.#size);

    const cur = this.#current;
    if (this.#transitionStart === 0) {
      // Settled: paint the current state at full fidelity (lines included).
      if (cur)
        paintFrame(
          ctx,
          cur.frameFn(this.#size, nowSec * cur.speed, cur.opts),
          this.#dark,
        );
      return;
    }

    const p = Math.min(
      1,
      (performance.now() - this.#transitionStart) / this.#transitionMs,
    );
    const e = p * p * (3 - 2 * p); // smoothstep
    const prev = this.#previous;
    const from = prev
      ? prev.frameFn(this.#size, nowSec * prev.speed, prev.opts)
      : EMPTY_FRAME;
    const to = cur
      ? cur.frameFn(this.#size, nowSec * cur.speed, cur.opts)
      : EMPTY_FRAME;
    // The connecting web's line segments have no dot correspondence — crossfade
    // them under the morphing dots.
    if (from.lines.length) {
      ctx.globalAlpha = 1 - e;
      paintLines(ctx, from.lines, this.#dark);
    }
    if (to.lines.length) {
      ctx.globalAlpha = e;
      paintLines(ctx, to.lines, this.#dark);
    }
    ctx.globalAlpha = 1;
    paintFrame(ctx, morphFrame(from.dots, to.dots, e, this.#size), this.#dark);

    if (p >= 1) {
      this.#transitionStart = 0;
      this.#previous = null;
      if (!this.#current) {
        this.#onshown(false);
        this.#stop();
      }
    }
  }

  /** Reduced-motion: one settled, representative frame of the current layer. */
  #renderStatic(): void {
    const ctx = this.#ctx;
    const cur = this.#current;
    if (!ctx || !cur) return;
    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, this.#size, this.#size);
    ctx.globalAlpha = 1;
    paintFrame(ctx, cur.frameFn(this.#size, 0.6, cur.opts), this.#dark);
  }

  #clear(): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, this.#size, this.#size);
  }
}
