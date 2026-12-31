import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daysSinceToday, feedDayLabel, formatFeedTimestamp } from "@/lib/feed/feed-timestamp";

describe("formatFeedTimestamp", () => {
  beforeEach(() => {
    // Pinned "now": Wed, 2026-08-12 15:45 local time.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 12, 15, 45, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a same-day instant as local time only", () => {
    const sameDay = new Date(2026, 7, 12, 15, 45, 0);
    expect(formatFeedTimestamp(sameDay)).toBe("3:45 PM");
  });

  it("does not repeat the previous calendar day in the row timestamp", () => {
    const yesterday = new Date(2026, 7, 11, 9, 5, 0);
    expect(formatFeedTimestamp(yesterday)).toBe("9:05 AM");
  });

  it("drops the leading zero from one-digit hours", () => {
    const earlyMorning = new Date(2026, 7, 12, 1, 5, 0);
    expect(formatFeedTimestamp(earlyMorning)).toBe("1:05 AM");
  });

  it("does not repeat older weekday labels in the row timestamp", () => {
    const older = new Date(2026, 7, 10, 18, 30, 0); // Mon
    expect(formatFeedTimestamp(older)).toBe("6:30 PM");
  });

  it("always renders 12-hour time, never 24-hour", () => {
    const afternoon = new Date(2026, 7, 12, 15, 45, 0); // 15:45 local
    const label = formatFeedTimestamp(afternoon);
    expect(label).toBe("3:45 PM");
    expect(label).not.toContain("15:45");
  });

  it("formats noon and midnight correctly", () => {
    expect(formatFeedTimestamp(new Date(2026, 7, 12, 12, 0, 0))).toBe(
      "12:00 PM",
    );
    expect(formatFeedTimestamp(new Date(2026, 7, 12, 0, 0, 0))).toBe(
      "12:00 AM",
    );
  });

  it("returns an empty string for an invalid or missing instant", () => {
    expect(formatFeedTimestamp("not-a-date")).toBe("");
    expect(formatFeedTimestamp(Number.NaN)).toBe("");
  });

  it("produces identical output for Date, ISO string, and epoch-number inputs", () => {
    const instant = new Date(2026, 7, 12, 15, 45, 0);
    const fromDate = formatFeedTimestamp(instant);
    const fromIso = formatFeedTimestamp(instant.toISOString());
    const fromEpoch = formatFeedTimestamp(instant.getTime());
    expect(fromIso).toBe(fromDate);
    expect(fromEpoch).toBe(fromDate);
  });
});

describe("daysSinceToday", () => {
  it("returns 0 for the same calendar day even across different times", () => {
    const now = new Date(2026, 7, 12, 23, 59, 0);
    const earlierSameDay = new Date(2026, 7, 12, 0, 1, 0);
    expect(daysSinceToday(earlierSameDay, now)).toBe(0);
  });

  it("returns 1 across a local-midnight boundary just before/after it", () => {
    const now = new Date(2026, 7, 12, 0, 1, 0);
    const justBeforeMidnight = new Date(2026, 7, 11, 23, 59, 0);
    expect(daysSinceToday(justBeforeMidnight, now)).toBe(1);
  });

  it("returns negative values for a future date", () => {
    const now = new Date(2026, 7, 12, 12, 0, 0);
    const tomorrow = new Date(2026, 7, 13, 12, 0, 0);
    expect(daysSinceToday(tomorrow, now)).toBe(-1);
  });
});

describe("feedDayLabel", () => {
  it("names recent days, adds the weekday this year, and the year only for older ones", () => {
    const now = new Date();
    const noon = (year: number, month: number, day: number) => new Date(year, month, day, 12).toISOString();
    expect(feedDayLabel(now.toISOString())).toBe("Today");
    expect(feedDayLabel(noon(now.getFullYear(), now.getMonth(), now.getDate() - 1))).toBe("Yesterday");
    const older = feedDayLabel(noon(now.getFullYear() - 1, 5, 10));
    expect(older).toContain(String(now.getFullYear() - 1));
    const sameYear = new Date(now.getFullYear(), now.getMonth() > 5 ? 0 : 11, 10, 12);
    const label = feedDayLabel(sameYear.toISOString());
    expect(label).not.toContain(String(now.getFullYear()));
    expect(label).toContain(new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(sameYear));
    expect(feedDayLabel("not a date")).toBe("Pending");
  });
});
