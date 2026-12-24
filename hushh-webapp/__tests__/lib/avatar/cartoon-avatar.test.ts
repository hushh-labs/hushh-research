import { describe, expect, it, vi } from "vitest";

import {
  BACKGROUND_TINTS, HAIR_STYLES, SHIRT_COLOURS, SKIN_TONES,
  avatarInitials, avatarSeed, cartoonTraits,
} from "@/lib/avatar/cartoon-avatar";

const signature = (seed: string) => JSON.stringify(cartoonTraits(seed));

describe("cartoon avatar seed and traits", () => {
  it("gives the same person the same face every time and never reads the random source", () => {
    const random = vi.spyOn(Math, "random");
    const once = signature("priya@example.com");
    for (let render = 0; render < 20; render++) expect(signature("priya@example.com")).toBe(once);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it("treats an address's case and spaces as the same person, and prefers it over a name", () => {
    expect(avatarSeed("  Priya@Example.COM ", "Priya Mehta")).toBe("priya@example.com");
    expect(avatarSeed(null, "  Priya   Mehta ")).toBe("priya mehta");
    expect(signature(avatarSeed("PRIYA@example.com", "A")!)).toBe(signature(avatarSeed("priya@example.com", "B")!));
    // Negative control: no address and no name means there is nobody to draw.
    expect(avatarSeed("", "  ")).toBeNull();
    expect(avatarSeed(undefined, undefined)).toBeNull();
    // A name without an "@" is not mistaken for an address.
    expect(avatarSeed("not-an-address", "Sam")).toBe("sam");
  });

  it("makes different people look different, using every part of the bundled set", () => {
    const seeds = Array.from({ length: 400 }, (_, index) => `person${index}@example.com`);
    const faces = new Set(seeds.map(signature));
    expect(faces.size).toBeGreaterThanOrEqual(390);
    const traits = seeds.map(cartoonTraits);
    expect(new Set(traits.map(item => item.skin)).size).toBe(SKIN_TONES.length);
    expect(new Set(traits.map(item => item.hairStyle)).size).toBe(HAIR_STYLES.length);
    expect(new Set(traits.map(item => item.shirt)).size).toBe(SHIRT_COLOURS.length);
    expect(new Set(traits.map(item => item.background)).size).toBe(BACKGROUND_TINTS.length);
    expect(traits.some(item => item.glasses)).toBe(true);
    expect(traits.some(item => !item.glasses)).toBe(true);
  });

  it("varies only with the hash, never with what a name might suggest", () => {
    // The same address under any name is the same face; a name never steers skin or hair.
    const names = ["Aiko Tanaka", "Olumide Adeyemi", "Sofia Rossi", "Mei Chen"];
    const faces = new Set(names.map(name => signature(avatarSeed("same@example.com", name)!)));
    expect(faces.size).toBe(1);
    // Spread is even enough that no single skin tone dominates across many people.
    const counts = new Map<string, number>();
    for (let index = 0; index < 3000; index++) {
      const skin = cartoonTraits(`user${index}@example.org`).skin;
      counts.set(skin, (counts.get(skin) ?? 0) + 1);
    }
    for (const count of counts.values()) expect(count).toBeGreaterThan(3000 / SKIN_TONES.length / 1.5);
  });

  it("keeps initials as a clean last resort", () => {
    expect(avatarInitials("Priya Mehta")).toBe("PM");
    expect(avatarInitials("Priya")).toBe("P");
    expect(avatarInitials("", "dana.shaw@example.com")).toBe("DS");
    expect(avatarInitials("", "")).toBe("?");
  });
});
