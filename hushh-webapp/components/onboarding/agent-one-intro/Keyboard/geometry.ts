/**
 * A keyboard whose rows bend like a bowl. Every row lies on a circle whose
 * center sits high above the keys. `x` is 0 at the middle of the screen and
 * `y` is 0 at the top of the section that holds the keyboard.
 */

export interface KeyStyle {
  /** How much wider the base is than the cap, per side. */
  taper: number;
  /** How far the cap stands above the base. */
  depth: number;
  corner: number;
}

export interface RowSpec {
  /** Distance from the rim to the top and bottom edge of the row. */
  top: number;
  bottom: number;
  /** Width of the middle key. 0 puts a gap in the middle instead. */
  middle: number;
  /** Widths from the middle outward. The last one repeats. */
  widths: readonly number[];
  gap: number;
}

export interface KeyboardSpec {
  /** Lowest point of the curved edge. */
  rim: number;
  /** Radius of the curved edge. */
  radius: number;
  /** How far the keys run to each side, and how far down the bed goes. */
  reach: number;
  height: number;
  plain: KeyStyle;
  rows: readonly RowSpec[];
}

/** One key: a slice of a ring, between two radii and two angles. */
export interface KeySlice {
  inner: number;
  outer: number;
  from: number;
  to: number;
}

type Point = readonly [x: number, y: number];

const n = (value: number) => String(Math.round(value * 10) / 10);
const xy = ([x, y]: Point) => `${n(x)} ${n(y)}`;

export class Bowl {
  readonly centerY: number;

  constructor(readonly spec: KeyboardSpec) {
    this.centerY = spec.rim - spec.radius;
  }

  /** Point at a distance from the center of the circle; angle 0 is straight down. */
  at(radius: number, angle: number): Point {
    return [radius * Math.sin(angle), this.centerY + radius * Math.cos(angle)];
  }

  /** Keys of one row: the middle key first, then right and left in turn. */
  row({ top, bottom, middle, widths, gap }: RowSpec): KeySlice[] {
    const inner = this.spec.radius + top;
    const outer = this.spec.radius + bottom;
    const r = (inner + outer) / 2;
    const keys: KeySlice[] = [];
    if (middle > 0) keys.push({ inner, outer, from: -middle / 2 / r, to: middle / 2 / r });

    let x = middle > 0 ? middle / 2 + gap : gap / 2;
    for (let i = 0; x < this.spec.reach; i += 1) {
      const width = widths[Math.min(i, widths.length - 1)] ?? 0;
      if (width <= 0) throw new Error('A keyboard row needs at least one key width');
      keys.push({ inner, outer, from: x / r, to: (x + width) / r });
      keys.push({ inner, outer, from: -(x + width) / r, to: -x / r });
      x += width + gap;
    }
    return keys;
  }

  /** Top of a key: curved along the row, with rounded corners. */
  face({ inner, outer, from, to }: KeySlice, corner: number): string {
    const p = (radius: number, angle: number) => xy(this.at(radius, angle));
    const a = corner / inner;
    const b = corner / outer;
    return (
      `M${p(inner, from + a)}A${inner} ${inner} 0 0 0 ${p(inner, to - a)}` +
      `Q${p(inner, to)} ${p(inner + corner, to)}L${p(outer - corner, to)}` +
      `Q${p(outer, to)} ${p(outer, to - b)}A${outer} ${outer} 0 0 1 ${p(outer, from + b)}` +
      `Q${p(outer, from)} ${p(outer - corner, from)}L${p(inner + corner, from)}` +
      `Q${p(inner, from)} ${p(inner, from + a)}Z`
    );
  }

  /** Side of a key: from the cap down to the wider base. A round-joined stroke softens it. */
  side(key: KeySlice, { taper, depth, corner }: KeyStyle): string {
    const { inner, outer, from, to } = key;
    const inset = corner * 0.7;
    const top = inner + inset;
    const low = outer - inset;
    const shift = ([x, y]: Point, dx: number, dy: number): Point => [x + dx, y + dy];
    const steps = (to - from) * outer > 90 ? 5 : 1;
    const along = Array.from({ length: steps }, (_, i) => (i + 1) / (steps + 1));

    const points: Point[] = [
      this.at(top, from + inset / inner),
      ...along.map((t) =>
        this.at(top + 2, from + inset / inner + (to - from - (2 * inset) / inner) * t),
      ),
      this.at(top, to - inset / inner),
      shift(this.at(top, to - inset / inner), taper, depth * 0.55),
      shift(this.at(low, to - inset / outer), taper, depth),
      ...along.map((t) =>
        shift(this.at(low, to - inset / outer - (to - from - (2 * inset) / outer) * t), 0, depth),
      ),
      shift(this.at(low, from + inset / outer), -taper, depth),
      shift(this.at(top, from + inset / inner), -taper, depth * 0.55),
    ];
    return `M${points.map(xy).join('L')}Z`;
  }

  /** The curved edge of the keyboard, and the bed below it. */
  edge(): string {
    const { radius, reach } = this.spec;
    const angle = Math.asin((reach + 40) / radius);
    return `M${xy(this.at(radius, -angle))}A${radius} ${radius} 0 0 0 ${xy(this.at(radius, angle))}`;
  }

  bed(): string {
    const half = this.spec.reach + 40;
    return `${this.edge()}V${this.spec.height}H${-half}Z`;
  }

  /** Smallest whole-pixel box around a key, with room for its side and shadow. */
  box(key: KeySlice, { taper, depth }: KeyStyle) {
    const angles = [key.from, key.to];
    if (key.from < 0 && key.to > 0) angles.push(0);
    const points = [key.inner, key.outer].flatMap((r) => angles.map((a) => this.at(r, a)));
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const left = Math.round(Math.min(...xs) - taper - 8);
    const top = Math.round(Math.min(...ys) - 6);
    return {
      left,
      top,
      width: Math.round(Math.max(...xs) + taper + 8) - left,
      height: Math.round(Math.max(...ys) + depth + 8) - top,
    };
  }

  /** Middle of a key, and how much a label there must turn (in degrees). */
  middle({ inner, outer, from, to }: KeySlice) {
    const angle = (from + to) / 2;
    const radius = (inner + outer) / 2;
    const [x, y] = this.at(radius, angle);
    return { x, y, radius, turn: (-angle * 180) / Math.PI };
  }
}

/** Places items of known width side by side along an arc, centered on the bottom of it. */
export function alongArc(widths: readonly number[], gaps: readonly number[], radius: number) {
  const total = [...widths, ...gaps].reduce((sum, w) => sum + w, 0);
  let x = -total / 2;
  return widths.map((width, i) => {
    const angle = (x + width / 2) / radius;
    x += width + (gaps[i] ?? 0);
    return {
      x: radius * Math.sin(angle),
      y: radius * Math.cos(angle) - radius,
      turn: (-angle * 180) / Math.PI,
    };
  });
}
