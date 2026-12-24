/**
 * The architect's drawing around the "One" lettering, in logo units.
 * Everything here is measured from the letter shapes in `letterforms.ts`.
 */

const n = (value: number) => String(Math.round(value * 10) / 10);

const line = (x1: number, y1: number, x2: number, y2: number) =>
  `M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}`;

const circle = (cx: number, cy: number, r: number) =>
  `M${n(cx - r)} ${n(cy)}A${r} ${r} 0 1 1 ${n(cx + r)} ${n(cy)}A${r} ${r} 0 1 1 ${n(cx - r)} ${n(cy)}`;

/** Two diagonals through a round letter, run on a little past it. */
const cross = (cx: number, cy: number, reach: number) =>
  line(cx - reach, cy - reach, cx + reach, cy + reach) +
  line(cx - reach, cy + reach, cx + reach, cy - reach);

const HATCH_STEP = 2.25 * Math.SQRT2;

/** 45 degree lines that cover a box. The letter shape clips them. */
function hatch(x1: number, x2: number, y1: number, y2: number, direction: 'up' | 'down') {
  const height = y2 - y1;
  let path = '';
  for (let x = x1 - height; x < x2 + height; x += HATCH_STEP) {
    path +=
      direction === 'up' ? line(x, y2, x + height, y1) : line(x, y1, x + height, y2);
  }
  return path;
}

export const HATCH = {
  O: hatch(-1, 89.5, -1, 91.5, 'up'),
  n: hatch(93, 154.5, 24, 90, 'down'),
  e: hatch(157, 222, 24, 91.5, 'up'),
} as const;

/** Top of the O, x-height, bar of the e (two lines) and baseline. */
export function levelLines(from: number, to: number) {
  return (
    line(from, 0, to, 0) +
    line(from, 25.3, to, 25.3) +
    line(from, 89.6, to, 89.6) +
    line(152, 51.1, to, 51.1) +
    line(152, 63, to, 63)
  );
}

export const UPRIGHTS = [
  [0.1, -20, 101],
  [88.4, -20, 101],
  [93.6, 8, 101],
  [113.4, 15, 98],
  [133.6, 15, 98],
  [153.7, 8, 101],
  [158, 12, 101],
  [221, 12, 101],
  [44.2, -20, 102.5],
  [189.5, 12, 102.5],
]
  .map(([x = 0, top = 0, bottom = 0]) => line(x, top, x, bottom))
  .join('');

export const DIAGONALS =
  cross(44.2, 45.4, 51.3) + cross(189.5, 57.9, 36.85) + line(93.6, 89.6, 131, 16);

export const CIRCLES =
  circle(44.2, 45.4, 48.6) +
  circle(44.2, 45.4, 19.6) +
  circle(189.5, 57.9, 35.9) +
  circle(189.5, 57.9, 12.2) +
  circle(123.6, 55.6, 30.2);

export const CENTERS = [
  { x: 44.2, y: 45.4, r: 1.7 },
  { x: 189.5, y: 57.9, r: 1.5 },
  { x: 123.6, y: 55.6, r: 1.5 },
] as const;

/** Small open dots where the construction lines meet. */
export const JOINTS = [
  ...[0.1, 88.4].flatMap((x) => [0, 89.6].map((y) => ({ x, y }))),
  ...[93.6, 153.7, 158, 221].flatMap((x) => [25.3, 89.6].map((y) => ({ x, y }))),
];
