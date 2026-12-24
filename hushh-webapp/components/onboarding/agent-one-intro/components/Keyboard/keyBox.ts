import { whole } from '../../lib/num';
import type { Bowl, Slice, Thickness } from './geometry';

/** The smallest box of whole pixels around a key, with room for its side and its shadow. */
export function keyBox(bowl: Bowl, key: Slice, { taper, depth }: Thickness, isSmall: boolean) {
  const angles = [key.from, key.to];
  if (key.from < 0 && key.to > 0) angles.push(0);
  const points = [key.inner, key.outer].flatMap((r) => angles.map((angle) => bowl.at(r, angle)));
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const aside = taper + (isSmall ? 4 : 8);

  const left = whole(Math.min(...xs) - aside);
  const top = whole(Math.min(...ys) - (isSmall ? 20 : 6));
  const width = whole(Math.max(...xs) + aside) - left;
  const height = whole(Math.max(...ys) + depth + (isSmall ? 3 : 8)) - top;
  return { left, top, width, height, viewBox: `${left} ${top} ${width} ${height}` };
}
