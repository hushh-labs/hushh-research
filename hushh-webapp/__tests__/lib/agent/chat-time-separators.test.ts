import { describe, expect, it, vi } from "vitest";

import {
  CHAT_TIME_GROUP_GAP_MS,
  computeChatTimeSeparators,
  formatChatTimeSeparator,
} from "@/lib/agent/chat-time-separators";

// Local-time construction keeps day boundaries in the runner's own timezone.
const at = (y: number, m: number, d: number, h: number, min: number) =>
  new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 9, 29, 22, 0);

describe("computeChatTimeSeparators", () => {
  it("opens a group on the first message and after a meaningful gap, not per message", () => {
    const separators = computeChatTimeSeparators(
      [
        { id: "welcome", atMs: at(2026, 9, 29, 19, 18) },
        { id: "name-prompt", atMs: at(2026, 9, 29, 19, 18) },
        { id: "call-me", atMs: at(2026, 9, 29, 21, 23) },
        { id: "reply", atMs: at(2026, 9, 29, 21, 23) },
        { id: "calendar", atMs: at(2026, 9, 29, 21, 30) },
      ],
      NOW,
      "en-US",
    );
    expect([...separators.keys()]).toEqual(["welcome", "call-me"]);
    expect(separators.get("welcome")?.text).toBe("Today, 7:18 PM");
    expect(separators.get("call-me")?.dateTime).toBe(new Date(at(2026, 9, 29, 21, 23)).toISOString());
  });

  it("starts a new group when the calendar day changes even inside the gap", () => {
    const separators = computeChatTimeSeparators(
      [
        { id: "late", atMs: at(2026, 9, 28, 23, 55) },
        { id: "after-midnight", atMs: at(2026, 9, 29, 0, 5) },
      ],
      NOW,
      "en-US",
    );
    expect(separators.get("late")?.text).toBe("Yesterday, 11:55 PM");
    expect(separators.get("after-midnight")?.text).toBe("Today, 12:05 AM");
  });

  it("never invents a time for an untimed message", () => {
    const separators = computeChatTimeSeparators(
      [
        { id: "timed", atMs: at(2026, 9, 29, 9, 0) },
        { id: "untimed", atMs: null },
        { id: "later", atMs: at(2026, 9, 29, 9, 0) + CHAT_TIME_GROUP_GAP_MS },
      ],
      NOW,
      "en-US",
    );
    expect(separators.has("untimed")).toBe(false);
    expect(separators.has("later")).toBe(true);
    // A leading untimed item may only show the label it was already given.
    expect(computeChatTimeSeparators([{ id: "a", atMs: null }], NOW).size).toBe(0);
    expect(
      computeChatTimeSeparators([{ id: "a", atMs: null, label: "7:18 PM" }], NOW).get("a")?.text,
    ).toBe("7:18 PM");
  });

  it("deduplicates repeated item ids so out-of-order replays never emit phantom day dividers", () => {
    const dec18 = at(2026, 9, 25, 14, 52);
    const today = at(2026, 9, 29, 16, 36);
    const separators = computeChatTimeSeparators(
      [
        { id: "old-1", atMs: dec18 },
        { id: "old-2", atMs: dec18 },
        { id: "today-1", atMs: today },
        { id: "today-2", atMs: today + 60_000 },
        // Duplicate historical ids re-appended at the end must be ignored without resetting previousMs.
        { id: "old-1", atMs: dec18 },
        { id: "old-2", atMs: dec18 },
        { id: "today-3", atMs: today + 120_000 },
      ],
      NOW,
      "en-GB",
    );
    expect([...separators.keys()]).toEqual(["old-1", "today-1"]);
    expect(separators.get("old-1")?.text).toBe("25 Sept, 14:52");
    expect(separators.get("today-1")?.text).toBe("Today, 16:36");
    expect(separators.has("today-3")).toBe(false);
  });

  it("builds each formatter once however often the transcript is drawn, and again after a minute", () => {
    const items = Array.from({ length: 32 }, (_, index) => ({
      id: `message-${index}`,
      atMs: at(2026 - Math.floor(index / 24), 9, 29 - Math.floor((index % 24) / 8), index % 8, 0),
    }));
    const expected = items.map((item) => [item.id, formatChatTimeSeparator(item.atMs, NOW, "en-US")]);
    const expectedOther = formatChatTimeSeparator(items[0].atMs, NOW, "en-GB");
    const DateFormat = Intl.DateTimeFormat;
    const RelativeFormat = Intl.RelativeTimeFormat;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2041-01-01T00:00:00Z"));
    const dates = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
      return new DateFormat(locale, options);
    });
    const relative = vi.spyOn(Intl, "RelativeTimeFormat").mockImplementation(function (locale, options) {
      return new RelativeFormat(locale, options);
    });
    try {
      expect(computeChatTimeSeparators([], NOW, "en-US").size).toBe(0);
      expect(computeChatTimeSeparators([{ id: "untimed" }], NOW, "en-US").size).toBe(0);
      expect(dates).not.toHaveBeenCalled();
      expect(relative).not.toHaveBeenCalled();
      expect([...computeChatTimeSeparators(items, NOW, "en-US")]).toEqual(expected);
      for (let word = 0; word < 40; word += 1) computeChatTimeSeparators(items, NOW, "en-US");
      expect(dates).toHaveBeenCalledTimes(4);
      expect(relative).toHaveBeenCalledTimes(1);
      const other = computeChatTimeSeparators([items[0]], NOW, "en-GB");
      expect(other.get(items[0].id)).toEqual(expectedOther);
      expect(dates).toHaveBeenCalledTimes(6);
      expect(relative).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(61_000);
      computeChatTimeSeparators([items[0]], NOW, "en-GB");
      expect(relative).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      dates.mockRestore();
      relative.mockRestore();
    }
  });
});

describe("formatChatTimeSeparator", () => {
  it("names older days by date and includes the year only when it differs", () => {
    expect(formatChatTimeSeparator(at(2026, 9, 25, 19, 50), NOW, "en-GB").text).toBe("25 Sept, 19:50");
    expect(formatChatTimeSeparator(at(2025, 12, 31, 8, 5), NOW, "en-US").text).toBe("Dec 31, 2025, 8:05 AM");
    expect(formatChatTimeSeparator(at(2026, 9, 25, 19, 50), NOW, "en-US").accessibleLabel).toMatch(
      /^Messages from Friday, September 25, 2026/,
    );
  });
});
