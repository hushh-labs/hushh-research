import type { Knot, Scene } from './flags';

const RAD = Math.PI / 180;

/** Where the rope is tied to the skateboard when One stands at the angle a: a point (x, y) of the board, turned around (0, top). */
const turn = (a: number, x: number, y: number, top: number): Knot => {
  const sin = Math.sin(a * RAD);
  const cos = Math.cos(a * RAD);
  return [x * cos + y * sin, top - x * sin + y * cos];
};

export const phoneScene: Scene = {
  box: { x: -300, y: 246, w: 550, h: 418 },
  size: 1,
  swing: { arrive: 2.7, half: 2.9, reach: 10, middle: 5.6 },
  arriving: (t) => -54 + t * (20 + t * (29.1939 + t * (-15.7114 + t * 2.1079))),
  // on a phone One comes in from outside the curve: past 22 degrees it slides along a straight line instead of turning further
  knot: (a) => {
    const m = Math.abs(a);
    const g = m <= 22 ? m : 22 + 6.5 * Math.tanh((m - 22) / 6.5);
    const f = a < 0 ? -g : g;
    const d = 450 * (m - g) * RAD * Math.sign(a);
    const [x, y] = turn(f, -73.717, 413.3886, 224);
    return [x + d * Math.cos(f * RAD), y - Math.abs(d) * Math.sin(Math.abs(f) * RAD)];
  },
  flags: [
    { x: 44, y: -329, late: 0.24, hold: 0.8, row: 0, off: 0 },
    { x: 39, y: -273, late: 0.17, hold: 0.86, row: 1, off: 0.7 },
    { x: 30, y: -217, late: 0.1, hold: 0.92, row: 2, off: 1.4 },
  ],
  bends: [
    { x: -13, y: -62, late: 0.02, hold: 0.99 },
    { x: -7, y: -140, late: 0.05, hold: 0.96 },
  ],
  tip: { x: 50, y: -349, late: 0.27, hold: 0.78 },
  wave: 2.3,
  slack: [5, 1.75],
};

export const desktopScene: Scene = {
  box: { x: -1040, y: 160, w: 1470, h: 512 },
  size: 1.7143,
  swing: { arrive: 3.5, half: 3.4, reach: 11.4, middle: 4.4 },
  arriving: (t) => -37 + t * (12 + t * (10.709 + t * (-4.1323 + t * 0.3784))),
  knot: (a) => turn(a, -131.7971, 1536.7035, -908),
  flags: [
    { x: -32, y: -346, late: 0.13, hold: 0.93, row: 0, off: 0 },
    { x: -42, y: -267, late: 0.09, hold: 0.95, row: 1, off: 0.7 },
    { x: -53, y: -188, late: 0.05, hold: 0.97, row: 2, off: 1.4 },
  ],
  bends: [
    { x: -27, y: -44, late: 0.01, hold: 1 },
    { x: -53, y: -110, late: 0.03, hold: 0.99 },
  ],
  tip: { x: -24, y: -377, late: 0.15, hold: 0.92 },
  wave: 2.6,
  slack: [8, 2.8],
};
