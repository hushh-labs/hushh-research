import type { IntroLayout } from '../layout';

/**
 * Drawing guides behind the headline, measured from the rendered text
 * (26px / 700, letter-spacing -0.4px). `x` runs from the center of the screen,
 * `y` from the top of the heading. New words need new numbers.
 */
export interface GuideLine {
  baseline: number;
  /** Start and end of each word that gets an upright. The outer two also get dots. */
  edges: readonly number[];
  /** Centers of the round letters that get a circle. */
  rounds: readonly number[];
  /** Tip of the capital A, whose legs are extended. */
  peak?: number;
}

export const HEADLINE_GUIDES: Record<
  IntroLayout,
  { reach: number; fade: number; lines: readonly GuideLine[] }
> = {
  phone: {
    reach: 165,
    fade: 0,
    lines: [
      {
        baseline: 41.2,
        edges: [-136.8, -80.8, 35.5, 136.4],
        rounds: [-113.9, 103.9],
        peak: 44.95,
      },
      {
        baseline: 78.2,
        edges: [-103.2, -66.9, -62.4, 52.1, 57.2, 100.8],
        rounds: [-85, 86.25],
      },
    ],
  },
  desktop: {
    reach: 360,
    fade: 0.2,
    lines: [
      {
        baseline: 41.2,
        edges: [-242.1, -186.2, -69.9, 31.1, 35.6, 72, 76.5, 191, 196, 239.6],
        rounds: [-219.2, -1.5, 53.9, 225.1],
        peak: -60.35,
      },
    ],
  },
};

const CAP_HEIGHT = 20;
const OVERSHOOT = 5;
const ROUND = { radius: 9.6, lift: 7.2, cross: 9.64 };
const LEG = { foot: 9.75, tip: 2.35, rise: 6 };

export const top = (guide: GuideLine) => guide.baseline - CAP_HEIGHT;

export const levels = (guide: GuideLine, reach: number) =>
  [top(guide), guide.baseline].map((y) => `M${-reach} ${y}H${reach}`).join('');

export const uprights = (guide: GuideLine) =>
  guide.edges
    .map((x) => `M${x} ${top(guide) - OVERSHOOT}V${guide.baseline + OVERSHOOT}`)
    .join('');

/** Circles and crosses on the round letters, and the long legs of the A. */
export function construction({ baseline, rounds, peak }: GuideLine) {
  const { radius: r, lift, cross: c } = ROUND;
  const y = baseline - lift;
  const circles = rounds.map(
    (x) => `M${x - r} ${y}a${r} ${r} 0 1 1 ${2 * r} 0a${r} ${r} 0 1 1 ${-2 * r} 0`,
  );
  const crosses = rounds.map(
    (x) => `M${x - c} ${y - c}L${x + c} ${y + c}M${x - c} ${y + c}L${x + c} ${y - c}`,
  );
  if (peak === undefined) return [...circles, ...crosses].join('');

  const foot = baseline + OVERSHOOT;
  const tip = baseline - CAP_HEIGHT - LEG.rise;
  const legs = [1, -1].map(
    (side) => `M${peak - side * LEG.foot} ${foot}L${peak + side * LEG.tip} ${tip}`,
  );
  return [...circles, ...crosses, ...legs].join('');
}
