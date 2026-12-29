/// <reference lib="dom" />
import type { PendingClock, PendingSchedule } from "@mystravil/hardpoint";
import type { ClassValue } from "svelte/elements";
import {
  type Activity,
  type Dot,
  ORBS,
  type Orb,
  type OrbSize,
} from "../../core/omp-orbs";
import { type OrbInks, orbTone } from "./orb-inks";

/** Props of `Orb.svelte`. */
export interface OrbProps {
  /** What the orb shows; `null` fades it out, then hides the canvas. */
  state: Activity | null;
  /** Which of the two tunings it draws, and its size in CSS px. @default 64 */
  size?: OrbSize;
  /** Words beside it say the same: a screen reader skips the orb. */
  said?: boolean;
  /** Classes on the canvas. */
  class?: ClassValue;
  /** Morph duration in ms between states (and on fade in/out). @default 380 */
  transitionMs?: number;
}

/** What a screen reader says for an orb. */
export const ORB_LABELS: Record<Activity, string> = {
  thinking: "Thinking…",
  searching: "Searching…",
  running: "Running a tool…",
  composing: "Writing…",
  waiting: "Waiting…",
  paused: "Paused",
  question: "Asks a question",
  approval: "Needs approval",
  idle: "Idle",
};

/** How long a state shows at least, so that quick tool calls do not flicker. */
export const HOLD_MS = 900;
/** The states that wait for no other: what holds the session up. */
const AT_ONCE: ReadonlySet<Activity> = new Set([
  "question",
  "approval",
  "paused",
]);
/** The second an orb that holds still is drawn at. */
const STILL_AT = 0.6;

export interface OrbPainterOptions {
  size: OrbSize;
  transitionMs: number;
  /** The state now drawn; null once the last one has faded out. */
  ondrawn(state: Activity | null): void;
  /** Times the hold; the window's timer when undefined. */
  schedule?: PendingSchedule | undefined;
  /** The clock `schedule` runs on, which also moves the drawings. */
  now?: PendingClock | undefined;
}

const windowTimer: PendingSchedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Sort a copy of the dots by their angle around the centre `c`. */
function byAngle(dots: readonly Dot[], c: number): Dot[] {
  return dots.toSorted(
    (p, q) => Math.atan2(p.y - c, p.x - c) - Math.atan2(q.y - c, q.x - c),
  );
}

/** Where a dot without a counterpart comes from or goes to: the centre, unseen. */
function seed(dot: Dot, c: number): Dot {
  return { ...dot, x: c, y: c, r: dot.r * 0.3, a: 0 };
}

/**
 * Morph one dot cloud into another. Both are sorted by angle so a dot travels
 * the short way to its counterpart; the larger count sets the sample size, so
 * a sparser cloud splits to fill the denser one, or collapses from it. A cloud
 * emerges from the centre when there is none before it, and sinks into it when
 * there is none after.
 */
function morphDots(
  from: readonly Dot[],
  to: readonly Dot[],
  share: number,
  size: OrbSize,
): Dot[] {
  const c = size / 2;
  const count = Math.max(from.length, to.length);
  const a = byAngle(from, c);
  const b = byAngle(to, c);
  const dots: Dot[] = [];
  for (let i = 0; i < count; i++) {
    const p = a[Math.floor((i * a.length) / count)];
    const q = b[Math.floor((i * b.length) / count)];
    const start = p ?? (q && seed(q, c));
    const end = q ?? (p && seed(p, c));
    if (!start || !end) continue;
    dots.push({
      x: mix(start.x, end.x, share),
      y: mix(start.y, end.y, share),
      z: mix(start.z, end.z, share),
      r: mix(start.r, end.r, share),
      white: mix(start.white, end.white, share),
      a: mix(start.a ?? 1, end.a ?? 1, share),
    });
  }
  // The far ones are drawn first.
  return dots.sort((p, q) => p.z - q.z);
}

/**
 * Paints one animated orb into the canvas it is attached to, without a
 * framework. {@link setState} says what the session does; the orb shows each
 * state for {@link HOLD_MS} at least, and morphs from one into the next. It
 * asks for frames only while something moves: never for a state that holds
 * still, off screen, in a hidden tab or under reduced motion. All orbs draw
 * from one clock, so they move in step. Call {@link dispose} as the canvas
 * goes.
 */
export class OrbPainter {
  readonly #ctx: CanvasRenderingContext2D | null;
  readonly #size: OrbSize;
  readonly #dpr: number;
  readonly #transitionMs: number;
  readonly #ondrawn: (state: Activity | null) => void;
  readonly #schedule: PendingSchedule;
  readonly #now: PendingClock;
  readonly #io: IntersectionObserver;
  readonly #reduce: MediaQueryList;
  #inks: OrbInks | undefined;
  /** The colours of the state drawn, kept while it fades out. */
  #tone: keyof OrbInks = "plain";
  #state: Activity | null = null;
  /** When `#state` came. */
  #since = 0;
  /** The state that follows once `#state` has shown long enough. */
  #next: Activity | null = null;
  #cancelHold: (() => void) | undefined;
  /** The drawing of `#state`. */
  #orb: Orb | null = null;
  /** The drawing `#orb` morphs from, since `#since`. */
  #morph: { from: Orb | null } | undefined;
  /** The frame asked for; 0 for none. */
  #raf = 0;
  #visible = true;

  readonly #onVisibility = (): void => this.#run();
  readonly #onReduce = (): void => {
    if (this.#orb || this.#morph) this.#draw();
    this.#run();
  };

  constructor(canvas: HTMLCanvasElement, options: OrbPainterOptions) {
    this.#size = options.size;
    this.#transitionMs = options.transitionMs;
    this.#ondrawn = options.ondrawn;
    this.#schedule = options.schedule ?? windowTimer;
    this.#now = options.now ?? (() => performance.now());
    this.#dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(this.#size * this.#dpr);
    canvas.height = Math.round(this.#size * this.#dpr);
    this.#ctx = canvas.getContext("2d");

    this.#reduce = matchMedia("(prefers-reduced-motion: reduce)");
    this.#reduce.addEventListener("change", this.#onReduce);
    this.#io = new IntersectionObserver((entries) => {
      this.#visible = entries.at(-1)?.isIntersecting ?? this.#visible;
      this.#run();
    });
    this.#io.observe(canvas);
    document.addEventListener("visibilitychange", this.#onVisibility);
  }

  /** The theme's inks, at first and after each change of the theme. */
  setInks(inks: OrbInks): void {
    this.#inks = inks;
    if (this.#orb || this.#morph) this.#draw();
  }

  /**
   * Show `state`, or fade out for null. One that comes before the last has
   * shown for {@link HOLD_MS} waits for that, and only the newest that waits
   * counts. Fading out and what holds the session up never wait.
   */
  setState(state: Activity | null): void {
    const left = this.#since + HOLD_MS - this.#now();
    if (
      state !== null &&
      state !== this.#state &&
      this.#state !== null &&
      !AT_ONCE.has(state) &&
      left > 0
    ) {
      this.#next = state;
      this.#cancelHold ??= this.#schedule(() => {
        this.#cancelHold = undefined;
        this.#show(this.#next);
      }, left);
      return;
    }
    this.#cancelHold?.();
    this.#cancelHold = undefined;
    if (state !== this.#state) this.#show(state);
  }

  dispose(): void {
    this.#cancelHold?.();
    cancelAnimationFrame(this.#raf);
    this.#io.disconnect();
    this.#reduce.removeEventListener("change", this.#onReduce);
    document.removeEventListener("visibilitychange", this.#onVisibility);
  }

  #show(state: Activity | null): void {
    this.#state = state;
    this.#since = this.#now();
    this.#morph = { from: this.#orb };
    this.#orb = state === null ? null : ORBS[state][this.#size];
    if (state !== null) {
      this.#tone = orbTone(state);
      this.#ondrawn(state);
    }
    // Under reduced motion no frame follows this one.
    this.#draw();
    this.#run();
  }

  /** Ask for the next frame while something moves where it can be seen. */
  #run(): void {
    const moves =
      this.#morph !== undefined || (this.#orb !== null && !this.#orb.still);
    if (
      moves &&
      this.#visible &&
      !this.#reduce.matches &&
      document.visibilityState !== "hidden"
    ) {
      if (this.#raf === 0)
        this.#raf = requestAnimationFrame(() => {
          this.#raf = 0;
          this.#draw();
          this.#run();
        });
      return;
    }
    cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  /** Draw the orb as it is now: its state, or a step of the morph into it.
   *  Reduced motion skips the morph and shows a moving orb as a still. */
  #draw(): void {
    const now = this.#now();
    const step = (now - this.#since) / this.#transitionMs;
    if (step >= 1 || this.#reduce.matches) this.#morph = undefined;
    const to = this.#dots(this.#orb, now);
    if (this.#morph) {
      const from = this.#dots(this.#morph.from, now);
      const share = step * step * (3 - 2 * step); // smoothstep
      this.#paint(morphDots(from, to, share, this.#size));
      return;
    }
    this.#paint(to);
    if (this.#orb === null) this.#ondrawn(null);
  }

  #dots(orb: Orb | null, now: number): readonly Dot[] {
    if (orb === null) return [];
    const at = orb.still || this.#reduce.matches ? STILL_AT : now / 1000;
    return orb.frame(this.#size, at * orb.speed, orb.opts).dots;
  }

  #paint(dots: readonly Dot[]): void {
    const ctx = this.#ctx;
    if (!ctx || !this.#inks) return;
    const inks = this.#inks[this.#tone];
    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, this.#size, this.#size);
    for (const { x, y, r, white, a = 1 } of dots) {
      const strength = 1 - Math.min(1, Math.max(0, white));
      ctx.globalAlpha = a;
      ctx.fillStyle = inks[Math.round(strength * (inks.length - 1))] ?? "";
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
