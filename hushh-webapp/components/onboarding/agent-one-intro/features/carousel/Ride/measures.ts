import type { BannerText } from '../../../content';
import type { Device } from '../../../device';
import { textWidth } from '../../../lib/textWidth';

/** One round of the ride. Times are in seconds, distances in design pixels. */
export const RIDE = {
  phone: {
    seconds: 16.4,
    /** Distance after which the same picture comes round again. */
    round: 776,
    /** The moment of the round a first visit starts at: One is coming in from the left. */
    start: 3.48,
    /** Until this moment One is still in view, so Next and Back can go on with the same ride. */
    inViewUntil: 8.7,
  },
  desktop: { seconds: 30, round: 1800, start: 8.32, inViewUntil: 22.5 },
} as const satisfies Record<Device, object>;

/** After "Get started", the time One needs to leave the screen. */
export const LEAVE_MS = 1700;

/** Height of the cloth. */
export const CLOTH = 54;

/**
 * The tow line, in its own units: on a desktop everything on it is drawn 18 / 14 larger.
 * `x` counts back from the middle of the mascot, `y` from the middle of the cloth.
 */
export const LINE = {
  phone: {
    scale: 1,
    art: 1,
    /** Middle of the cloth, from the top of the stage. */
    row: 266,
    /** The tail of the skateboard, where the rope is tied. */
    tail: { x: -109, y: 107.5373 },
    rope: 50,
    bridle: 20,
    gap: 12,
  },
  desktop: {
    scale: 18 / 14,
    art: 1.3,
    row: 315.8,
    tail: { x: (-109 * 1.3) / (18 / 14), y: 108.7321 },
    rope: (54 * 1.3) / (18 / 14),
    bridle: 24,
    gap: 26,
  },
} as const satisfies Record<Device, object>;

export interface PlacedBanner extends BannerText {
  /** Front edge (near the mascot) and back edge. */
  front: number;
  back: number;
  width: number;
  /** Room for the icon before the words. */
  lead: number;
  /** The last banner of the line ends in a swallowtail. */
  isLast: boolean;
}

/**
 * Hangs the banners on the line, one behind the other. A phone shows them one at a time, so the
 * question leads. A desktop shows all three at once, so there it goes last, and the story still
 * reads from left to right.
 */
export function placeBanners(banners: readonly BannerText[], device: Device): PlacedBanner[] {
  const { tail, rope, bridle, gap } = LINE[device];
  const order = device === 'desktop' ? [...banners].reverse() : banners;
  let x = tail.x - rope - bridle;

  return order.map((banner, i) => {
    const isLast = i === order.length - 1;
    const lead = banner.icon === 'initial' ? 27 : 25;
    const first = textWidth(banner.first, 600) + lead;
    const second = banner.isQuote
      ? textWidth(banner.second, 600) + lead
      : textWidth(banner.second, 400);
    const width = Math.round(Math.max(first, second) + 30 + (isLast ? 12 : 0));
    const placed = { ...banner, front: x, back: x - width, width, lead, isLast };
    x -= width + gap;
    return placed;
  });
}
