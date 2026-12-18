/**
 * Deterministic cartoon avatars.
 *
 * The same person always gets the same face, on every screen and every render, because every choice is a pure
 * function of one stable seed (their email address, else their name). Nothing here is random, nothing is fetched
 * and nothing about a person is guessed: skin, hair, clothes and background come only from the hash of the seed,
 * never from what the name might suggest. The parts live in this file; the drawing is in
 * `components/app-ui/person-avatar.tsx`.
 */

export const SKIN_TONES = ["#FFDBB4", "#F1C27D", "#E0A877", "#C68642", "#8D5524", "#5C3A21"] as const;
export const HAIR_COLOURS = ["#2B2118", "#4A312C", "#724D2B", "#B55239", "#D8B46A", "#9A9A9A", "#1F2A44"] as const;
export const SHIRT_COLOURS = ["#3B82F6", "#10B981", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#14B8A6", "#64748B"] as const;
export const BACKGROUND_TINTS = ["#DBEAFE", "#D1FAE5", "#FEF3C7", "#FEE2E2", "#EDE9FE", "#FCE7F3", "#CCFBF1", "#E2E8F0"] as const;
export const HAIR_STYLES = ["buzz", "short", "swept", "long", "bob", "curly", "bun", "bald"] as const;

export type HairStyle = (typeof HAIR_STYLES)[number];
export type CartoonTraits = {
  skin: string;
  hair: string;
  hairStyle: HairStyle;
  shirt: string;
  background: string;
  glasses: boolean;
};

/** An address names a person better than a display name, so it wins; spelling and case never change the face. */
export function avatarSeed(email?: string | null, name?: string | null): string | null {
  const address = (email ?? "").trim().toLowerCase();
  if (address.includes("@")) return address;
  const words = (name ?? "").normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  return words || null;
}

/** 32-bit FNV-1a with a murmur3 finaliser, so near-identical seeds still pick unrelated parts. */
function hash(value: string): number {
  let h = 0x811c9dc5;
  for (const character of value) {
    h ^= character.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Each part is chosen by its own salted hash, so no part predicts another. */
function pick<T>(seed: string, part: string, options: readonly T[]): T {
  return options[hash(`${part}\u0000${seed}`) % options.length]!;
}

export function cartoonTraits(seed: string): CartoonTraits {
  return {
    skin: pick(seed, "skin", SKIN_TONES),
    hair: pick(seed, "hair", HAIR_COLOURS),
    hairStyle: pick(seed, "style", HAIR_STYLES),
    shirt: pick(seed, "shirt", SHIRT_COLOURS),
    background: pick(seed, "background", BACKGROUND_TINTS),
    glasses: hash(`glasses\u0000${seed}`) % 4 === 0,
  };
}

/** Two initials at most, the last resort when no face can be drawn. */
export function avatarInitials(name?: string | null, email?: string | null): string {
  const source = (name ?? "").trim() || (email ?? "").split("@")[0] || "";
  const words = source.normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters = words.length > 1 ? [words[0]![0], words.at(-1)![0]] : Array.from(words[0] ?? "").slice(0, 1);
  return letters.join("").toUpperCase() || "?";
}
