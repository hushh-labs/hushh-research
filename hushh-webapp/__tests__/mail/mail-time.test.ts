import { describe, expect, it } from "vitest";

import { formatMailTime } from "@/lib/mail/mail-overview-copy";

/** Local times, so the test reads the same in every time zone. */
const at = (...parts: [number, number, number, number, number]) => new Date(...parts);
const now = at(2026, 11, 22, 8, 0);
const shown = (date: Date) => formatMailTime(date.toISOString(), now, "en-US")?.replace(/\s/g, " ");

describe("the time on a mail row", () => {
  it.each([
    ["this morning", at(2026, 11, 22, 7, 57), "7:57 AM"],
    ["just after midnight", at(2026, 11, 22, 0, 5), "12:05 AM"],
    ["last night", at(2026, 11, 21, 21, 5), "Dec 21"],
    ["earlier this year", at(2026, 11, 14, 9, 0), "Dec 14"],
    ["a different year", at(2025, 11, 14, 9, 0), "Dec 14, 2025"],
    ["a device clock a minute behind", at(2026, 11, 22, 8, 1), "8:01 AM"],
    ["later today", at(2026, 11, 22, 18, 0), "Dec 22"],
    ["next year", at(2027, 0, 2, 9, 0), "Jan 2, 2027"],
  ])("shows %s", (_name, date, expected) => {
    expect(shown(date)).toBe(expected);
  });

  it("shows the day and the year for an email from last night, once a new year has begun", () => {
    expect(formatMailTime(at(2026, 11, 31, 23, 30).toISOString(), at(2027, 0, 1, 7, 0), "en-US")).toBe("Dec 31, 2026");
  });

  it("shows nothing for a missing or unreadable date", () => {
    expect(formatMailTime(null, now)).toBeNull();
    expect(formatMailTime("not a date", now)).toBeNull();
  });
});
