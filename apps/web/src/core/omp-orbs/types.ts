// A copy from the omp-orbs project, which keeps this folder equal in omp-remote and llm-fleet-wallpaper.
// The frame format of `thinking-orbs/engine`. It is written out here because that package's type files
// resolve only under a bundler's rules, and an app under Node's rules would get `any`.

/** The two tuned sizes, in px. */
export type OrbSize = 64 | 20;

export interface Dot {
  x: number;
  y: number;
  /** Depth: the dots of a frame are sorted by it, far ones first. */
  z: number;
  r: number;
  /** Ink on paper: 0 is the strongest, 1 the faintest. On a dark ground 0 is the brightest. */
  white: number;
  /** Opacity, 1 when absent. */
  a?: number;
}

/** A stroke between two points. None of the orbs here has any; the format does. */
export interface Line {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  white: number;
  a?: number;
  w: number;
}

export interface OrbFrame {
  dots: Dot[];
  lines: Line[];
}

/** A drawing's settings; their meaning is the drawing's. */
export interface ModeOpts {
  [key: string]: number | undefined;
}

/** A drawing's dots in a `size` px box after `t` seconds. */
export type ModeFrame = (size: number, t: number, opts: ModeOpts) => OrbFrame;
