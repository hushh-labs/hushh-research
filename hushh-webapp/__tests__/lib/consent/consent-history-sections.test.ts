import { describe, expect, it } from "vitest";

import { consentHistorySections } from "@/lib/consent/consent-history-sections";

const at = (...parts: [number, number, number, number?, number?]) =>
  new Date(parts[0], parts[1], parts[2], parts[3] ?? 0, parts[4] ?? 0).getTime();
const keys = (items: Array<{ issued_at?: number | string | null; expires_at?: number | null }>, now: number) =>
  consentHistorySections(items, now).map((section) => [section.key, section.items.length]);

describe("consentHistorySections", () => {
  // Thursday 24 December 2026.
  const now = at(2026, 11, 24, 12);

  it("splits on midnight and on Monday, in the reader's own calendar", () => {
    expect(
      keys(
        [
          { issued_at: at(2026, 11, 24) },
          { issued_at: at(2026, 11, 23, 23, 59) },
          { issued_at: at(2026, 11, 21) },
          { issued_at: at(2026, 11, 20, 23, 59) },
        ],
        now,
      ),
    ).toEqual([["today", 1], ["week", 2], ["earlier", 1]]);
  });

  it("starts a new week on Monday and still counts Sunday in the week before it", () => {
    const sunday = { issued_at: at(2026, 11, 20, 9) };
    expect(keys([sunday], at(2026, 11, 21, 9))).toEqual([["earlier", 1]]);
    expect(keys([{ issued_at: at(2026, 11, 14, 9) }], at(2026, 11, 20, 9))).toEqual([["week", 1]]);
  });

  it("reads epoch seconds, falls back to the end time, and never calls an undated row recent", () => {
    expect(
      keys(
        [
          { issued_at: String(at(2026, 11, 24, 8) / 1000) },
          { issued_at: null, expires_at: at(2026, 11, 22) },
          { issued_at: "not a date" },
        ],
        now,
      ),
    ).toEqual([["today", 1], ["week", 1], ["earlier", 1]]);
  });

  it("keeps the server's order inside a heading and leaves empty headings out", () => {
    const items = [5, 3, 4].map((day) => ({ id: day, issued_at: at(2026, 10, day) }));
    const sections = consentHistorySections(items, now);
    expect(sections.map((section) => section.label)).toEqual(["Earlier"]);
    expect(sections[0]!.items.map((item) => item.id)).toEqual([5, 3, 4]);
  });
});
