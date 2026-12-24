import type { KeyboardSize } from '../layout';
import { Bowl, type KeySlice, type KeyStyle } from './geometry';
import { KEY_PLACES, KEYBOARD_LAYOUTS, type KeySlot } from './layouts';

export interface KeyShape {
  box: { left: number; top: number; width: number; height: number };
  face: string;
  side: string;
  shadow: string;
  corner: number;
  /** Center of the label inside the box, its turn, and the radius of its row. */
  label: { x: number; y: number; turn: number; radius: number };
}

export interface KeyboardShape {
  frame: { left: number; top: number; width: number; height: number };
  bed: string;
  edge: string;
  plain: { faces: string; sides: string; corner: number };
  keys: Record<KeySlot, KeyShape>;
}

/** Turns the numbers of a layout into SVG paths. Pure, so the result can be kept. */
export function buildKeyboard(size: KeyboardSize): KeyboardShape {
  const spec = KEYBOARD_LAYOUTS[size];
  const bowl = new Bowl(spec);
  const rows = spec.rows.map((row) => bowl.row(row));

  const take = (slot: KeySlot, style: KeyStyle): KeyShape => {
    const { row, index } = KEY_PLACES[slot];
    const key = rows[row]?.[index];
    if (!key) throw new Error(`No key for "${slot}" in the ${size} layout`);
    return shapeKey(bowl, key, style);
  };

  const labelled = new Set(
    Object.values(KEY_PLACES).map(({ row, index }) => rows[row]?.[index]),
  );
  const plain = rows.flat().filter((key) => !labelled.has(key));
  const half = spec.reach + 40;

  return {
    frame: {
      left: -half,
      top: -spec.headroom,
      width: half * 2,
      height: spec.headroom + spec.height,
    },
    bed: bowl.bed(),
    edge: bowl.edge(),
    plain: {
      faces: plain.map((key) => bowl.face(key, spec.plain.corner)).join(''),
      sides: plain.map((key) => bowl.side(key, spec.plain)).join(''),
      corner: spec.plain.corner,
    },
    keys: {
      main: take('main', spec.mainKey),
      left: take('left', spec.linkKey),
      right: take('right', spec.linkKey),
      below: take('below', spec.linkKey),
    },
  };
}

function shapeKey(bowl: Bowl, key: KeySlice, style: KeyStyle): KeyShape {
  const box = bowl.box(key, style);
  const { x, y, turn, radius } = bowl.middle(key);
  return {
    box,
    face: bowl.face(key, style.corner),
    side: bowl.side(key, style),
    shadow: bowl.side(key, { ...style, taper: style.taper + 4, depth: style.depth + 3 }),
    corner: style.corner,
    label: { x: x - box.left, y: y - box.top, turn, radius },
  };
}
