import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatConversationTime,
  formatMessageFeedMarker,
  formatMessageTime,
  parseMessageTimestamp,
} from "@/lib/direct-messages/message-timestamps";

describe("message-timestamps", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("treats naive ISO date-time strings as UTC to prevent timezone flips and future jumps", () => {
    const naive = parseMessageTimestamp("2026-12-27T17:15:00");
    const utc = parseMessageTimestamp("2026-12-27T17:15:00Z");
    const spaceSeparated = parseMessageTimestamp("2026-12-27 17:15:00.123");
    expect(naive?.toISOString()).toBe("2026-12-27T17:15:00.000Z");
    expect(naive?.getTime()).toBe(utc?.getTime());
    expect(spaceSeparated?.toISOString()).toBe("2026-12-27T17:15:00.123Z");
    expect(parseMessageTimestamp("not-a-date")).toBeNull();
    expect(parseMessageTimestamp("")).toBeNull();
  });

  it("clamps slight future clock skew to now instead of displaying future minutes or tomorrow", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-12-27T12:00:00Z");
    vi.setSystemTime(now);

    const twoMinutesAhead = "2026-12-27T12:02:00Z";
    expect(formatMessageTime(twoMinutesAhead)).toBe(formatMessageTime(now.toISOString()));
    expect(formatConversationTime(twoMinutesAhead)).toBe(formatConversationTime(now.toISOString()));
    expect(formatMessageFeedMarker(twoMinutesAhead)).toBe("Today");
  });

  it("formats today, yesterday, and older conversation timestamps consistently", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T15:00:00Z"));

    expect(formatConversationTime("2026-12-27T11:30:00")).toBe(
      formatConversationTime("2026-12-27T11:30:00Z"),
    );
    expect(formatConversationTime("2026-12-26T11:30:00Z")).toBe("Yesterday");
    expect(formatConversationTime("2026-10-01T08:30:00Z")).not.toMatch(/AM|PM/i);
    expect(formatMessageFeedMarker("2026-12-27T11:30:00Z")).toBe("Today");
    expect(formatMessageFeedMarker("2026-12-26T11:30:00Z")).toBe("Yesterday");
  });
});
