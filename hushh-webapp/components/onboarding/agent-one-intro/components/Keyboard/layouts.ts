import type { Device } from '../../device';
import type { Row, Thickness } from './geometry';

/** The keys that do something. All the others are plain. */
export type KeySlot = 'main' | 'left' | 'right' | 'below' | 'step1' | 'step2' | 'step3' | 'step4';

/** `links` is the first screen, `steps` the carousel with its four small progress keys. */
export type KeyboardKind = 'links' | 'steps';

export interface KeyRow extends Row {
  /** Which key of the row is which slot. Keys count from the middle: right, left, right, ... */
  slots: Partial<Record<KeySlot, number>>;
}

export interface KeyboardLayout {
  /** Width and height of the drawing, and the room above it for the rim. */
  width: number;
  height: number;
  above: number;
  /** Lowest point of the rim, and the radius it bends with. */
  rim: number;
  radius: number;
  /** How far the keys run to each side of the middle. */
  reach: number;
  rows: readonly KeyRow[];
  /** Hollow in the key tops. */
  inset: number;
  raised: { main: Thickness; other: Thickness; step: Thickness };
  /** Size of the arrow on the main key. */
  arrow: number;
  /** Words on the keys: how much larger than on a phone. */
  textScale: number;
}

const row = (
  [top, bottom]: [number, number],
  middle: number,
  widths: number[],
  gap: number,
  [depth, taper, corner]: [number, number, number],
  slots: KeyRow['slots'] = {},
): KeyRow => ({ top, bottom, middle, widths, gap, depth, taper, corner, slots });

const STEPS = { step3: 0, step2: 1, step4: 2, step1: 3 } as const;
const MAIN_ROW = { main: 0, right: 1, left: 2 } as const;
const BELOW = { below: 0 } as const;

const PHONE = {
  width: 460,
  height: 376,
  above: 140,
  radius: 450,
  reach: 250,
  inset: 3.4,
  raised: {
    main: { depth: 17, taper: 5.5, corner: 9.5 },
    other: { depth: 13, taper: 4.5, corner: 8 },
    step: { depth: 8, taper: 2.6, corner: 5.5 },
  },
  arrow: 16,
  textScale: 1,
} as const;

const DESKTOP = {
  width: 2560,
  height: 563,
  above: 640,
  radius: 1600,
  reach: 1280,
  inset: 4.2,
  raised: {
    main: { depth: 21, taper: 7, corner: 11 },
    other: { depth: 16, taper: 6, corner: 9 },
    step: { depth: 10, taper: 3.4, corner: 6.5 },
  },
  arrow: 20.6,
  textScale: 18 / 14,
} as const;

const phoneRows = (kind: KeyboardKind): KeyRow[] => [
  kind === 'steps'
    ? row([7, 28], 0, [36, 36, 40], 10, [8, 2.6, 5.5], STEPS)
    : row([7, 28], 52, [44, 40, 36], 10, [8, 2.6, 5.5]),
  row([42, 97], 170, [90, 70], 11, [11, 3.6, 7], MAIN_ROW),
  row([118, 158], 140, [86, 80], 12, [11, 3.6, 7], kind === 'links' ? BELOW : {}),
  row([175, 236], 170, [110, 90], 13, [11, 3.6, 7]),
];

const desktopRows = (kind: KeyboardKind): KeyRow[] => [
  kind === 'steps'
    ? row([8, 38], 0, [60, 60, 84, 76, 72, 68], 12, [10, 3.4, 6.5], STEPS)
    : row([8, 38], 96, [84, 76, 72, 68], 12, [10, 3.4, 6.5]),
  row([54, 120], 248, [132, 118, 108], 15, [14, 4.6, 8], MAIN_ROW),
  row([145, 196], 210, [126, 120, 112], 15, [14, 4.6, 8], kind === 'links' ? BELOW : {}),
  row([217, 298], 330, [150, 140], 16, [14, 4.6, 8]),
  row([320, 420], 0, [170], 17, [14, 4.6, 8]),
  row([442, 560], 400, [190], 19, [14, 4.6, 8]),
];

/**
 * A phone always shows three rows of keys. The rim sits a little higher on the first screen, so
 * the Blog key has room.
 */
export const KEYBOARDS: Record<KeyboardKind, Record<Device, KeyboardLayout>> = {
  links: {
    phone: { ...PHONE, rim: 206, rows: phoneRows('links').slice(0, 3) },
    desktop: { ...DESKTOP, rim: 134, rows: desktopRows('links') },
  },
  steps: {
    phone: { ...PHONE, rim: 218, rows: phoneRows('steps') },
    desktop: { ...DESKTOP, rim: 154, rows: desktopRows('steps') },
  },
};
