import type { KeyboardSize } from '../layout';
import type { KeyboardSpec, KeyStyle, RowSpec } from './geometry';

export type KeySlot = 'main' | 'left' | 'right' | 'below';

export interface KeyboardLayout extends KeyboardSpec {
  /** Room above the section for the parts of the curve that rise at the sides. */
  headroom: number;
  mainKey: KeyStyle;
  linkKey: KeyStyle;
}

/** Row and place of each labelled key. In a row, 0 is the middle, 1 its right, 2 its left. */
export const KEY_PLACES: Record<KeySlot, { row: number; index: number }> = {
  main: { row: 1, index: 0 },
  right: { row: 1, index: 1 },
  left: { row: 1, index: 2 },
  below: { row: 2, index: 0 },
};

const PHONE_MAIN_ROW: RowSpec = { top: 43, bottom: 105, middle: 172, widths: [86, 70], gap: 10 };

const PHONE: KeyboardLayout = {
  rim: 134,
  radius: 450,
  reach: 390,
  height: 800,
  headroom: 270,
  plain: { taper: 3, depth: 8, corner: 7 },
  mainKey: { taper: 5, depth: 12, corner: 10 },
  linkKey: { taper: 4, depth: 9, corner: 8 },
  rows: [
    { top: 7, bottom: 31, middle: 54, widths: [46, 42, 38], gap: 9 },
    PHONE_MAIN_ROW,
    { top: 123, bottom: 171, middle: 140, widths: [88, 82], gap: 12 },
    { top: 188, bottom: 266, middle: 176, widths: [116, 96], gap: 13 },
    { top: 284, bottom: 374, middle: 0, widths: [124], gap: 14 },
    { top: 392, bottom: 496, middle: 210, widths: [136], gap: 15 },
    { top: 514, bottom: 632, middle: 0, widths: [150], gap: 16 },
  ],
};

/** Same keyboard, with a tighter row for the main key and its neighbours. */
const COMPACT: KeyboardLayout = {
  ...PHONE,
  rows: PHONE.rows.map((row) =>
    row === PHONE_MAIN_ROW ? { ...row, middle: 146, widths: [82, 70], gap: 6 } : row,
  ),
};

const DESKTOP: KeyboardLayout = {
  rim: 97,
  radius: 1600,
  reach: 1440,
  height: 1400,
  headroom: 1040,
  plain: { taper: 4, depth: 10, corner: 7 },
  mainKey: { taper: 6, depth: 15, corner: 10 },
  linkKey: { taper: 5, depth: 11, corner: 8 },
  rows: [
    { top: 8, bottom: 40, middle: 96, widths: [84, 76, 72, 68], gap: 11 },
    { top: 52, bottom: 118, middle: 250, widths: [132, 118, 108], gap: 13 },
    { top: 136, bottom: 188, middle: 210, widths: [126, 120, 112], gap: 14 },
    { top: 206, bottom: 290, middle: 330, widths: [150, 140], gap: 15 },
    { top: 308, bottom: 410, middle: 0, widths: [170], gap: 16 },
    { top: 429, bottom: 550, middle: 400, widths: [190], gap: 18 },
    { top: 569, bottom: 710, middle: 0, widths: [210], gap: 19 },
    { top: 730, bottom: 890, middle: 440, widths: [230], gap: 20 },
  ],
};

export const KEYBOARD_LAYOUTS: Record<KeyboardSize, KeyboardLayout> = {
  compact: COMPACT,
  phone: PHONE,
  desktop: DESKTOP,
};
