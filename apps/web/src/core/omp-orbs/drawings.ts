// A copy from the omp-orbs project, which keeps this folder equal in omp-remote and llm-fleet-wallpaper.
// Our own orbs, in the shape `thinking-orbs` uses: a function from (size, seconds, options) to dots.
// Three rules hold for each of them. Its shape is recognisable at 20 px in a single still frame. Nothing
// jumps at 10 frames a second, the wallpaper's rate. It draws dots only: the wallpaper's sheet and the
// morph between two orbs know no lines.
import { finalizeFrame, makeProj, radiusScale } from 'thinking-orbs/engine';
import type { Dot, ModeFrame } from './types.js';

const TAU = Math.PI * 2;
const smooth = (x: number): number => x * x * (3 - 2 * x);
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

/** A fixed number in [0, 1) for each `n`. */
function hash(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Running: a round window on a terminal. The newest line fills from the left, then all lines move up one
 * row. Faint dots mark the unwritten rest, so the round outline holds.
 *
 * `rows`, `cols`: the grid across the full disc. `typeS`, `rollS`: seconds to fill a line and to move up.
 * `dot`: dot radius as a share of the row pitch. `ghost`: alpha of the unwritten dots.
 */
export const terminal: ModeFrame = (size, t, o) => {
  const rows = o.rows ?? 7, cols = o.cols ?? 13;
  const typeS = o.typeS ?? 0.7, rollS = o.rollS ?? 0.3, period = typeS + rollS;
  const c = size / 2, R = c * 0.86;
  const dy = (2 * R) / rows, dx = (2 * R) / cols;
  const newest = Math.floor(t / period), into = t - newest * period;
  const typed = clamp01(into / typeS), roll = smooth(clamp01((into - typeS) / rollS));
  const r = (o.dot ?? 0.2) * dy;
  // The newest line stands on the second row from the bottom, where the disc is still wide.
  const base = (rows - 1) / 2 - 1;
  const dots: Dot[] = [];
  for (let k = -2; k < rows; k++) {
    const line = newest - k;
    const y = (base - k - roll) * dy;
    // How far the line is written, in columns: whole for an old one, none for one still to come.
    const share = 0.3 + 0.7 * hash(line), end = k > 0 ? share : k === 0 ? share * typed : 0;
    const half = Math.sqrt(Math.max(0, R * R - y * y));
    const written = -half + 2 * half * end;
    const age = clamp01((k + roll) / (rows - 1));
    for (let i = 0; i < cols; i++) {
      const x = (i - (cols - 1) / 2) * dx;
      // Dots fade over half a pitch at the rim instead of popping in and out.
      const rim = clamp01((R - Math.hypot(x, y)) / (dy * 0.5) + 0.35);
      if (rim <= 0) continue;
      const lit = k < 0 ? 0 : clamp01((written - x) / dx + 0.5);
      dots.push({
        x: c + x,
        y: c + y,
        z: lit,
        r: r * (0.62 + 0.38 * lit),
        white: 0.75 - lit * (0.72 - 0.3 * age),
        a: rim * ((o.ghost ?? 0.5) * (1 - lit) + lit * (1 - 0.4 * age)),
      });
    }
  }
  return finalizeFrame(dots, [], o.rMin);
};

/**
 * Searching: the library's dotted globe with its bright scan line, but with two lines on opposite sides.
 * The library's one line turns so fast that it blinks at 10 frames a second, and slowed down it is behind
 * the globe half the time. Of two, one is always in front.
 *
 * It takes the library's globe settings. `scan`: radians the lines turn per second on screen.
 */
export const globe: ModeFrame = (size, t, o) => {
  const c = size / 2, R = c * 0.82, spin = t * 0.5;
  const project = makeProj(spin, 0.4 + 0.06 * Math.sin(t * 0.35), c, c, R);
  const scale = radiusScale(size, o.rsPow ?? 0.6), rings = o.latRings ?? 11, around = o.lonDensity ?? 29, dim = o.dimBase ?? 0.45;
  const scan = t * (o.scan ?? 3.5);
  const dots: Dot[] = [];
  for (let i = 0; i <= rings; i++) {
    const lat = -Math.PI / 2 + (i / rings) * Math.PI, w = Math.cos(lat), n = Math.max(1, Math.round(w * around));
    for (let j = 0; j < n; j++) {
      const lon = (j / n) * TAU, [x, y, z] = project(w * Math.cos(lon), Math.sin(lat), w * Math.sin(lon));
      // The angle to the nearer line, seen from above the globe.
      const off = lon - spin - scan, away = off - Math.PI * Math.round(off / Math.PI);
      const lit = Math.exp(-(away * away) / 0.18) * Math.max(0, z), near = (z + 1) / 2;
      dots.push({
        x, y, z,
        r: ((o.rBase ?? 0.6) + (o.rDepth ?? 1.7) * near + (o.rBoost ?? 1) * lit) * scale,
        white: (o.inkFar ?? 0.62) - (o.inkSpan ?? 0.54) * near,
        a: dim + (1 - dim) * lit,
      });
    }
  }
  return finalizeFrame(dots, [], o.rMin);
};

/**
 * Waiting: a core that holds still, with others circling it. Each satellite pulls a short tail, so a
 * still frame shows the direction too.
 *
 * `sats`: satellites. `tail`: dots in a tail. `gap`: radians between them. `coreN`, `coreR`: dots in the
 * core and its radius as a share of the orb's. `coreDot`, `satDot`: dot radii as a share of the orb's.
 */
export const hub: ModeFrame = (size, t, o) => {
  const c = size / 2, R = c * 0.86;
  const sats = o.sats ?? 3, tail = o.tail ?? 7, gap = o.gap ?? 0.13;
  const coreN = o.coreN ?? 19, coreR = (o.coreR ?? 0.3) * R, coreDot = (o.coreDot ?? 0.055) * R, satDot = (o.satDot ?? 0.1) * R;
  const orbit = R - satDot;
  const dots: Dot[] = [];
  for (let i = 0; i < coreN; i++) {
    // A sunflower disc: even at any count, and one dot at the centre when there is one.
    const d = coreN === 1 ? 0 : coreR * Math.sqrt((i + 0.5) / coreN), a = i * 2.399963;
    dots.push({ x: c + Math.cos(a) * d, y: c + Math.sin(a) * d, z: 0, r: coreDot, white: 0.34, a: 0.9 });
  }
  for (let s = 0; s < sats; s++) {
    const head = t + (s / sats) * TAU - Math.PI / 2;
    for (let i = 0; i <= tail; i++) {
      const f = 1 - i / (tail + 1), a = head - i * gap;
      dots.push({
        x: c + Math.cos(a) * orbit,
        y: c + Math.sin(a) * orbit,
        z: f,
        r: satDot * (i === 0 ? 1 : 0.35 + 0.35 * f),
        white: i === 0 ? 0.04 : 0.6 - 0.35 * f,
        a: i === 0 ? 1 : 0.75 * f,
      });
    }
  }
  return finalizeFrame(dots, [], o.rMin);
};

/**
 * Paused: the two bars of a pause sign, dim. It ignores the clock.
 *
 * `cols`, `rows`: dots across and down one bar. `pitch`: their distance as a share of the orb's radius.
 * `gap`: from the middle to a bar's inner column, likewise. `dot`: dot radius as a share of the pitch.
 */
export const pause: ModeFrame = (size, _t, o) => {
  const c = size / 2, R = c * 0.86;
  const cols = o.cols ?? 2, rows = o.rows ?? 7, pitch = (o.pitch ?? 0.2) * R, gap = (o.gap ?? 0.26) * R;
  const dots: Dot[] = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        dots.push({
          x: c + side * (gap + i * pitch),
          y: c + (j - (rows - 1) / 2) * pitch,
          z: 0,
          r: pitch * (o.dot ?? 0.34),
          white: 0.12,
          a: 0.9,
        });
      }
    }
  }
  return finalizeFrame(dots, [], o.rMin);
};

type Point = [number, number];

/** `n` points at even distances along a line through `points`, both ends included. */
function along(points: Point[], n: number): Point[] {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i]![0], p[1] - points[i]![1]));
  const step = lengths.reduce((a, b) => a + b, 0) / (n - 1);
  const out: Point[] = [];
  let i = 0, before = 0;
  for (let k = 0; k < n; k++) {
    const at = k * step;
    while (i < lengths.length - 1 && before + lengths[i]! < at) before += lengths[i++]!;
    const f = clamp01((at - before) / lengths[i]!), p = points[i]!, q = points[i + 1]!;
    out.push([p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]);
  }
  return out;
}

/**
 * Composing: handwriting. A pen writes joined loops, and the written line moves away to the left.
 *
 * `advance`: a letter's width, `loop`: how far its line swings back, `tall`: a tall letter's height, all as
 * shares of the orb's radius. `short`: a short letter's height as a share of a tall one's. `n`: dots in a
 * letter. `dot`: dot radius as a share of the orb's. `pen`: the pen's as a share of a dot's. At 20 px the
 * loops would close up, so there `loop` is 0 and the line is a plain squiggle.
 */
export const script: ModeFrame = (size, t, o) => {
  const c = size / 2, R = c * 0.9;
  const advance = (o.advance ?? 0.4) * R, loop = (o.loop ?? 0.17) * R, tall = (o.tall ?? 1.15) * R, n = o.n ?? 26, r = (o.dot ?? 0.05) * R;
  const baseline = c + 0.42 * R, penX = c + 0.5 * R;
  // One letter's outline from its start on the baseline: up on the right, back over the top, down.
  const at = (letter: number, p: number): Point => {
    const height = tall * (hash(letter) > 0.62 ? 1 : (o.short ?? 0.52));
    return [(letter + p) * advance + loop * Math.sin(p * TAU), -height * (1 - Math.cos(p * TAU)) / 2];
  };
  // Dots stand at even distances on a letter of middle height, so they do not bunch at its turns.
  const outline = Array.from({ length: 49 }, (_, i): Point => {
    const p = i / 48;
    return [p * advance + loop * Math.sin(p * TAU), -tall * 0.7 * (1 - Math.cos(p * TAU)) / 2];
  });
  const phases: number[] = [];
  const lengths = outline.map((q, i) => (i === 0 ? 0 : Math.hypot(q[0] - outline[i - 1]![0], q[1] - outline[i - 1]![1])));
  const total = lengths.reduce((a, b) => a + b, 0);
  for (let i = 1, sum = 0; i < lengths.length; i++) {
    while (phases.length < n && (phases.length * total) / n <= sum + lengths[i]!) {
      phases.push((i - 1 + ((phases.length * total) / n - sum) / lengths[i]!) / 48);
    }
    sum += lengths[i]!;
  }
  const letter = Math.floor(t), into = t - letter, dots: Dot[] = [];
  const put = (x: number, y: number, fresh: number, dot: number, white: number) => {
    const sx = penX + x - t * advance, edge = clamp01((sx - (c - R)) / (0.45 * R));
    if (edge > 0) dots.push({ x: sx, y: baseline + y, z: fresh, r: dot, white, a: edge });
  };
  for (let k = letter; k > letter - Math.ceil(1.8 * R / advance) - 1; k--) {
    for (const p of phases) {
      if (k === letter && p > into) break;
      const age = clamp01((t - k - p) / (1.5 * R / advance)), [x, y] = at(k, p);
      put(x, y, 1 - age, r, 0.12 + 0.4 * age);
    }
  }
  const [x, y] = at(letter, into);
  put(x, y, 2, r * (o.pen ?? 2), 0);
  return finalizeFrame(dots, [], o.rMin);
};

// Two quick knocks, then a rest: 0 to 1 and back, twice, within the first 45% of the beat.
function knock(into: number): number {
  const a = Math.sin(Math.PI * clamp01(into / 0.2)), b = Math.sin(Math.PI * clamp01((into - 0.22) / 0.2));
  return Math.max(a, 0.8 * b);
}

/** A ring of `n` dots behind everything else. */
function ring(dots: Dot[], c: number, radius: number, n: number, r: number, alpha: number): void {
  if (alpha <= 0.02) return;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU - Math.PI / 2;
    dots.push({ x: c + Math.cos(a) * radius, y: c + Math.sin(a) * radius, z: -1, r, white: 0.42, a: alpha });
  }
}

/**
 * Needs you: the sign itself, `?` for a question or with `mark: 1` `!` for an approval. It knocks twice,
 * sends out a ring and rests.
 *
 * `period`: seconds from knock to knock. `strokes`, `width`: lines of dots that make up the sign's line, and
 * their distance. `n`: dots along it. `foot`: dots of its point. `ringN`: dots of the ring, 0 for none.
 */
export const sign: ModeFrame = (size, t, o) => {
  const c = size / 2, R = c * 0.9, into = (t / (o.period ?? 1.9)) % 1, beat = knock(into), scale = 1 + 0.13 * beat, dots: Dot[] = [];
  const r = (o.dot ?? 0.075) * R, strokes = o.strokes ?? 2, hook: Point[] = [];
  if (o.mark) hook.push([0, -0.62], [0, 0.2]);
  else {
    for (let i = 0; i <= 20; i++) { const a = Math.PI * 1.02 + (i / 20) * Math.PI * 1.36; hook.push([Math.cos(a) * 0.31, -0.31 + Math.sin(a) * 0.31]); }
    hook.push([0.02, 0.06], [0, 0.24]);
  }
  const width = (o.width ?? 0.13);
  const n = o.n ?? 15, line = along(hook, n);
  for (let i = 0; i < n; i++) {
    const p = line[Math.max(0, i - 1)]!, q = line[Math.min(n - 1, i + 1)]!, l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    for (let s = 0; s < strokes; s++) {
      const off = (s - (strokes - 1) / 2) * width, x = line[i]![0] - ((q[1] - p[1]) / l) * off, y = line[i]![1] + ((q[0] - p[0]) / l) * off;
      dots.push({ x: c + x * R * scale, y: c + y * R * scale, z: 1, r: r * scale, white: 0.2 - 0.2 * beat });
    }
  }
  const foot = o.foot ?? 4;
  for (let i = 0; i < foot; i++) {
    const a = (i / foot) * TAU + Math.PI / 4, d = foot === 1 ? 0 : 0.075;
    dots.push({ x: c + Math.cos(a) * d * R * scale, y: c + (0.55 + Math.sin(a) * d) * R * scale, z: 1, r: (foot === 1 ? 1.35 : 1) * r * scale, white: 0.2 - 0.2 * beat });
  }
  const out = clamp01((into - 0.1) / 0.7);
  ring(dots, c, R * (0.72 + 0.28 * (1 - (1 - out) ** 2)), o.ringN ?? 40, r * 0.5, o.ringN === 0 ? 0 : 0.8 * Math.sin(Math.PI * Math.min(1, out)) ** 0.8);
  return finalizeFrame(dots, [], o.rMin);
};
