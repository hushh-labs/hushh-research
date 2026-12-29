import { degrees, f1 } from '../../../lib/num';

/** The wave that runs through the cloth. `x` counts back from the mascot, so it is below 0. */
export const WAVE = {
  height: 4.2,
  length: 176,
  /** Seconds for one wave to pass. */
  seconds: 2.3,
} as const;

const turn = (2 * Math.PI) / WAVE.length;

/** Height of the wave at x. */
const waveY = (x: number) => WAVE.height * Math.sin(turn * x);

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

/** How much longer the way along the cloth is than the straight way. */
export const WAVE_STRETCH =
  Array.from({ length: 2000 }, (_, i) =>
    Math.hypot(
      WAVE.length / 2000,
      waveY((WAVE.length * (i + 1)) / 2000) - waveY((WAVE.length * i) / 2000),
    ),
  ).reduce((sum, step) => sum + step, 0) / WAVE.length;

/** The steepest the cloth gets. */
export const WAVE_TILT = degrees(Math.atan(WAVE.height * turn));

/**
 * A straight piece from x0 to x1 whose two ends lie on the wave: how far its middle rises, and
 * how far it leans at most (as an angle).
 */
export function pieceOnTheWave(x0: number, x1: number) {
  const half = (turn * (x1 - x0)) / 2;
  return {
    middle: (x0 + x1) / 2,
    rise: WAVE.height * Math.cos(half),
    lean: degrees(Math.atan((2 * WAVE.height * Math.sin(half)) / (x1 - x0))),
  };
}
