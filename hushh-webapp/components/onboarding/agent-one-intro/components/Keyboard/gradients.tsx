import { f1 } from '../../lib/num';
import type { Bowl } from './geometry';

/** Where the color stands between the two radii (0 to 1), the color, and how strong it is. */
export type Stop = readonly [at: number, color: string, opacity?: number];

/** A gradient that bends with the keyboard, from one radius to another. */
export function ringGradient(
  id: string,
  bowl: Bowl,
  inner: number,
  outer: number,
  stops: readonly Stop[],
  drop = 0,
) {
  return (
    <radialGradient
      key={id}
      id={id}
      gradientUnits="userSpaceOnUse"
      cx={f1(bowl.centerX)}
      cy={f1(bowl.centerY + drop)}
      r={f1(outer)}
    >
      {stops.map(([at, color, opacity]) => (
        <stop
          key={at}
          offset={((inner + (outer - inner) * at) / outer).toFixed(5)}
          stopColor={color}
          stopOpacity={opacity}
        />
      ))}
    </radialGradient>
  );
}
