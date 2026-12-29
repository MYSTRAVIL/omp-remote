// A copy from the omp-orbs project, which keeps this folder equal in omp-remote and llm-fleet-wallpaper.
// What an agent does, and the orb that shows it.
import type { OrbState } from 'thinking-orbs/engine';
import { MODE_FRAMES, resolvePreset } from 'thinking-orbs/engine';
import type { Activity } from './activity.js';
import { globe, hub, pause, script, sign, terminal } from './drawings.js';
import type { ModeFrame, ModeOpts, OrbSize } from './types.js';

export type { Dot, Line, ModeFrame, ModeOpts, OrbFrame, OrbSize } from './types.js';
export { ACTIVITIES, activityOf, toolActivity, type Activity, type AgentFacts, type ToolActivity } from './activity.js';

/** A drawing with its settings for one size. Its dots at `t` seconds: `frame(size, t * speed, opts)`. */
export interface Orb {
  frame: ModeFrame;
  opts: ModeOpts;
  speed: number;
  /** Nothing happens in this state, so the orb holds still. */
  still: boolean;
}

/** An orb of the library as it comes. */
function library(state: OrbState, still = false): Record<OrbSize, Orb> {
  const at = (size: OrbSize): Orb => {
    const { mode, speed, opts } = resolvePreset(state, size);
    return { frame: MODE_FRAMES[mode], speed, opts, still };
  };
  return { 64: at(64), 20: at(20) };
}

/** One of our own orbs. */
function own(frame: ModeFrame, speed: number, opts: Record<OrbSize, ModeOpts>, still = false): Record<OrbSize, Orb> {
  return { 64: { frame, speed, opts: opts[64], still }, 20: { frame, speed, opts: opts[20], still } };
}

export const ORBS: Readonly<Record<Activity, Record<OrbSize, Orb>>> = {
  thinking: library('working'),
  // 3.5 radians a second is 20° between two frames of the wallpaper.
  searching: own(globe, 1, { 64: resolvePreset('searching', 64).opts, 20: resolvePreset('searching', 20).opts }),
  running: own(terminal, 1, { 64: {}, 20: { rows: 5, cols: 7, dot: 0.27, ghost: 0.3 } }),
  composing: own(script, 1, { 64: {}, 20: { advance: 0.6, loop: 0, tall: 1.05, short: 0.6, n: 12, dot: 0.085, pen: 1.9 } }),
  waiting: own(hub, 1.3, {
    64: {},
    20: { coreN: 1, coreDot: 0.3, satDot: 0.17, tail: 3, gap: 0.3 },
  }),
  paused: own(pause, 0, { 64: {}, 20: { cols: 1, rows: 5, pitch: 0.32, gap: 0.34, dot: 0.45 } }, true),
  question: own(sign, 1, { 64: {}, 20: { strokes: 1, n: 9, dot: 0.12, foot: 1, ringN: 0 } }),
  approval: own(sign, 1, { 64: { mark: 1, n: 10 }, 20: { mark: 1, strokes: 1, n: 6, dot: 0.15, foot: 1, ringN: 0 } }),
  idle: library('breathing', true),
};
