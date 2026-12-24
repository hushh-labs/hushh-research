import { degrees, f1, roundHalfEven } from '../../../lib/num';

/** The wave that runs through the cloth. `x` counts back from the mascot, so it is below 0. */
export const WAVE = {
  height: 4.2,
  length: 176,
  /** Seconds for one wave to pass. */
  seconds: 2.3,
} as const;

/** In how many steps a movement along the wave is written down. */
const STEPS = 12;
const turn = (2 * Math.PI) / WAVE.length;

/** Height of the wave at x, a part `t` (0 to 1) of one wave later. */
export const waveY = (x: number, t = 0) => WAVE.height * Math.sin(turn * (x + WAVE.length * t));

const slope = (x: number) => WAVE.height * turn * Math.cos(turn * x);

/** The wave from x0 to x1 as smooth curves, a quarter wave at a time, `offset` below the middle. */
export function waveCurve(x0: number, x1: number, offset: number, backward = false) {
  const count = Math.ceil((x1 - x0) / (WAVE.length / 4));
  const xs = Array.from({ length: count + 1 }, (_, i) => x0 + ((x1 - x0) * i) / count);
  if (backward) xs.reverse();

  let curve = '';
  for (let i = 1; i < xs.length; i += 1) {
    const p = xs[i - 1] ?? 0;
    const q = xs[i] ?? 0;
    const third = (q - p) / 3;
    curve +=
      `C${f1(p + third)} ${f1(waveY(p) + slope(p) * third + offset)} ` +
      `${f1(q - third)} ${f1(waveY(q) - slope(q) * third + offset)} ` +
      `${f1(q)} ${f1(waveY(q) + offset)}`;
  }
  const first = xs[0] ?? 0;
  return { start: `${f1(first)} ${f1(waveY(first) + offset)}`, curve };
}

/** How far one wave is when you follow the cloth itself. */
export const WAVE_ARC = Array.from({ length: 2000 }, (_, i) =>
  Math.hypot(
    WAVE.length / 2000,
    waveY((WAVE.length * (i + 1)) / 2000) - waveY((WAVE.length * i) / 2000),
  ),
).reduce((sum, step) => sum + step, 0);

/** One value for every step of a wave, joined for an SVG animation. */
export const eachStep = (value: (t: number) => string) =>
  Array.from({ length: STEPS + 1 }, (_, i) => value(i / STEPS)).join(';');

/** Something small that lies on the cloth at x: how it goes up and down, and how it tilts. */
export function onTheWave(x: number) {
  const tilt = (t: number) =>
    roundHalfEven(degrees(Math.atan(WAVE.height * turn * Math.cos(turn * x + 2 * Math.PI * t))), 1);
  return {
    y: roundHalfEven(waveY(x), 2),
    tilt: tilt(0),
    heights: eachStep((t) => `0 ${roundHalfEven(waveY(x, t), 2)}`),
    tilts: eachStep(tilt),
  };
}
