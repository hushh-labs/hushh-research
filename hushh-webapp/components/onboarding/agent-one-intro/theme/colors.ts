/**
 * Confident Light: every color, for the parts that are drawn in SVG.
 * `tokens.css` holds the same values for CSS, and `colors.test.ts` keeps the two equal.
 */
export const COLOR = {
  plum: '#66254f',
  plumDeep: '#501a3d',
  plumLine: '#8c5a7b',
  ground: '#fdf9fa',
  lightText: '#fff3f6',
  muted: '#574f53',
  ink: '#231e20',
  edge: '#e2d5da',
  white: '#ffffff',
} as const;

/** The three support colors. `top` to `face` is the front, `side` is the edge below it. */
export const TONE = {
  berry: { top: '#b03a66', face: '#96284f', side: '#6a1737' },
  grape: { top: '#7d4690', face: '#653277', side: '#411c4f' },
  copper: { top: '#ab4d25', face: '#9e451f', side: '#6d2b0f' },
} as const;

export type Tone = keyof typeof TONE;

/** Sculpted keys: light at the top edge, darker at the bottom, with a deep side. */
export const KEY = {
  main: { top: '#7d3263', mid: '#66254f', low: '#571c42', sideTop: '#451634', sideLow: '#2b0a20' },
  other: { top: '#dfb0c1', mid: '#cf98ad', low: '#bb7e95', sideTop: '#92506b', sideLow: '#67304a' },
  plain: { top: '#f8eef1', mid: '#f0e1e7', low: '#e4d0d8', sideTop: '#c3a3b0', sideLow: '#a98795' },
  label: '#4a1537',
  shadow: '#4a1236',
  plainShadow: '#6b2a4e',
  bedTop: '#eadae0',
  bed: '#e2ccd4',
  bedLow: '#d3b9c3',
  rim: '#7d3f66',
  rimShade: '#5a1f45',
  dishDark: '#4a0f35',
} as const;

/** The key under the mascot on the first screen. */
export const PETAL = {
  top: '#fcf1f4',
  mid: '#f2dbe3',
  low: '#e9c8d3',
  sideTop: '#ecc9d4',
  sideMid: '#d9a9ba',
  sideLow: '#c48da2',
  foot: '#8f4f69',
} as const;

/** Rope, rods and wheels. */
export const RIDE = {
  rope: '#4a1537',
  ropeTwist: '#cf98ad',
  rodShine: '#a9708f',
  fold: '#2b0a20',
  wheelMark: '#d997ae',
  wheelNut: '#f0c6d3',
  /** Behind the first letter of a person's name. */
  badge: '#f9f0f2',
} as const;
