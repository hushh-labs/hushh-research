import { degrees, f1 } from '../../lib/num';

/**
 * A keyboard whose rows bend like a bowl. Every row lies on a circle whose center sits high above
 * the keys, on the middle line of the screen. `y` is 0 at the top of the section with the headline.
 */

/** One key: a slice of a ring, between two radii and two angles. Angle 0 points straight down. */
export interface Slice {
  inner: number;
  outer: number;
  from: number;
  to: number;
}

/** How thick a key is. */
export interface Thickness {
  /** How far the cap stands above the keyboard. */
  depth: number;
  /** How much wider the foot is than the cap, per side. */
  taper: number;
  corner: number;
}

export interface Row extends Thickness {
  /** Distance from the rim to the top and the bottom edge of the row. */
  top: number;
  bottom: number;
  /** Width of the middle key. 0 puts a gap in the middle instead. */
  middle: number;
  /** Widths from the middle outward. The last one repeats. */
  widths: readonly number[];
  gap: number;
}

type Point = readonly [x: number, y: number];

const xy = ([x, y]: Point) => `${f1(x)} ${f1(y)}`;

export class Bowl {
  readonly centerX: number;
  readonly centerY: number;

  /** `middleX` is the middle line of the screen, `rim` the lowest point of the curved edge. */
  constructor(
    middleX: number,
    private readonly rimY: number,
    readonly radius: number,
  ) {
    this.centerX = middleX;
    this.centerY = rimY - radius;
  }

  /** The same bowl in another place. */
  shifted(right: number, down: number): Bowl {
    return new Bowl(this.centerX + right, this.rimY + down, this.radius);
  }

  at(radius: number, angle: number): Point {
    return [
      this.centerX + radius * Math.sin(angle),
      this.centerY + radius * Math.cos(angle),
    ];
  }

  /** The keys of one row, out to `reach`: the middle key first, then right and left in turn. */
  row({ top, bottom, middle, widths, gap }: Row, reach: number): Slice[] {
    const inner = this.radius + top;
    const outer = this.radius + bottom;
    const r = (inner + outer) / 2;
    const keys: Slice[] = [];
    if (middle > 0) keys.push({ inner, outer, from: -middle / 2 / r, to: middle / 2 / r });

    let x = middle > 0 ? middle / 2 + gap : gap / 2;
    for (let i = 0; x < reach; i += 1) {
      const width = widths[Math.min(i, widths.length - 1)] ?? 0;
      if (width <= 0) throw new Error('A keyboard row needs at least one key width');
      keys.push({ inner, outer, from: x / r, to: (x + width) / r });
      keys.push({ inner, outer, from: -(x + width) / r, to: -x / r });
      x += width + gap;
    }
    return keys;
  }

  /** The top of a key, with round corners. */
  face({ inner, outer, from, to }: Slice, corner: number): string {
    const p = (radius: number, angle: number) => xy(this.at(radius, angle));
    const a = corner / inner;
    const b = corner / outer;
    return (
      `M${p(inner, from + a)}A${f1(inner)} ${f1(inner)} 0 0 0 ${p(inner, to - a)}` +
      `Q${p(inner, to)} ${p(inner + corner, to)}L${p(outer - corner, to)}` +
      `Q${p(outer, to)} ${p(outer, to - b)}A${f1(outer)} ${f1(outer)} 0 0 1 ${p(outer, from + b)}` +
      `Q${p(outer, from)} ${p(outer - corner, from)}L${p(inner + corner, from)}` +
      `Q${p(inner, from)} ${p(inner, from + a)}Z`
    );
  }

  /** The shallow hollow in the top of a key, `inset` away from its edge. */
  dish({ inner, outer, from, to }: Slice, corner: number, inset: number): string {
    const r = (inner + outer) / 2;
    return this.face(
      {
        inner: inner + inset,
        outer: outer - inset * 1.35,
        from: from + (inset * 1.25) / r,
        to: to - (inset * 1.25) / r,
      },
      corner,
    );
  }

  /** The side of a key, from the cap down to the wider foot. A round line around it softens it. */
  side({ inner, outer, from, to }: Slice, { depth, taper, corner }: Thickness): string {
    const inset = corner * 0.7;
    const high = inner + inset;
    const low = outer - inset;
    const a = inset / inner;
    const b = inset / outer;
    const shift = ([x, y]: Point, dx: number, dy: number): Point => [x + dx, y + dy];
    const steps = (to - from) * outer > 90 ? 5 : 1;
    const between = Array.from({ length: steps }, (_, i) => i + 1);

    const points: Point[] = [
      this.at(high, from + a),
      ...between.map((i) => this.at(high + 2, from + a + ((to - from - 2 * a) * i) / (steps + 1))),
      this.at(high, to - a),
      shift(this.at(high, to - a), taper, depth * 0.55),
      shift(this.at(low, to - b), taper, depth),
      ...between.map((i) =>
        shift(this.at(low, to - b - ((to - from - 2 * b) * i) / (steps + 1)), 0, depth),
      ),
      shift(this.at(low, from + b), -taper, depth),
      shift(this.at(high, from + a), -taper, depth * 0.55),
    ];
    return `M${points.map(xy).join('L')}Z`;
  }

  /** The curved upper edge of the keyboard, out to `reach`. */
  rim(reach: number): string {
    const [start, end] = this.rimEnds(reach);
    const r = f1(this.radius);
    return `M${xy(start)}A${r} ${r} 0 0 0 ${xy(end)}`;
  }

  /** Everything below the rim, down to `floor`. */
  bed(reach: number, floor: number): string {
    const [start, end] = this.rimEnds(reach);
    return `${this.rim(reach)}L${f1(end[0])} ${floor}L${f1(start[0])} ${floor}Z`;
  }

  private rimEnds(reach: number): [Point, Point] {
    const angle = Math.asin(reach / this.radius);
    return [this.at(this.radius, -angle), this.at(this.radius, angle)];
  }

  /** Middle of a key, and how much a word there has to turn. */
  middle({ inner, outer, from, to }: Slice) {
    const angle = (from + to) / 2;
    const radius = (inner + outer) / 2;
    const [x, y] = this.at(radius, angle);
    return { x, y, radius, turn: -degrees(angle) };
  }
}
