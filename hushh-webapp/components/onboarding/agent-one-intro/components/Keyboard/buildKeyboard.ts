import type { Device } from '../../device';
import { Bowl, type Slice } from './geometry';
import { KEYBOARDS, type KeyboardKind, type KeyboardLayout, type KeyRow, type KeySlot } from './layouts';

export interface PlacedKey {
  slice: Slice;
  row: number;
}

export interface BuiltKeyboard {
  layout: KeyboardLayout;
  bowl: Bowl;
  rows: readonly { spec: KeyRow; keys: readonly Slice[] }[];
  slots: Partial<Record<KeySlot, PlacedKey>>;
}

const built = new Map<string, BuiltKeyboard>();

/** Lays out one keyboard. The result is kept, because it never changes. */
export function buildKeyboard(kind: KeyboardKind, device: Device): BuiltKeyboard {
  const name = `${kind} ${device}`;
  const known = built.get(name);
  if (known) return known;

  const layout = KEYBOARDS[kind][device];
  const bowl = new Bowl(layout.width / 2, layout.rim, layout.radius);
  const slots: Partial<Record<KeySlot, PlacedKey>> = {};

  const rows = layout.rows.map((spec, row) => {
    const keys = bowl.row(spec, layout.reach);
    for (const [slot, index] of Object.entries(spec.slots) as [KeySlot, number][]) {
      const slice = keys[index];
      if (!slice) throw new Error(`Row ${row} has no key ${index} for "${slot}"`);
      slots[slot] = { slice, row };
    }
    return { spec, keys };
  });

  const result: BuiltKeyboard = { layout, bowl, rows, slots };
  built.set(name, result);
  return result;
}

/** The keys of a row that carry no word on this screen. The first slide has no Back key. */
export function plainKeys(keyboard: BuiltKeyboard, row: number, used: readonly KeySlot[]) {
  const taken = new Set(used.map((slot) => keyboard.slots[slot]?.slice));
  return keyboard.rows[row]?.keys.filter((slice) => !taken.has(slice)) ?? [];
}
