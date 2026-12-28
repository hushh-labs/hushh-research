import { describe, expect, it } from "vitest";
import {
  dayBounds, dayMeetingCount, dedupeOccurrences, longestOpening, meetingPhase, monthGrid, nextMeetingLine, nextOverlap, openingSlots, overlappingEvents,
  shiftMonth, summarizeDay, timeSensitiveMeetings, weekDays, bookedLabel,
} from "@/lib/calendar/calendar-schedule-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

const meeting = (id: string, start: string, end: string, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary =>
  ({ id, calendar_id: "primary", account_id: "default", title: id, start: { dateTime: start }, end: { dateTime: end }, ...extra });

describe("Schedule day arithmetic", () => {
  it("counts overlapping meetings once in booked time", () => {
    const zone = "Asia/Kolkata";
    const events = [
      meeting("client", "2026-11-25T15:00:00+05:30", "2026-11-25T16:00:00+05:30"),
      meeting("supplier", "2026-11-25T15:15:00+05:30", "2026-11-25T15:45:00+05:30", { account_id: "work" }),
      meeting("standup", "2026-11-25T09:30:00+05:30", "2026-11-25T10:00:00+05:30"),
    ];
    expect(summarizeDay(events, dayBounds("2026-11-25", zone))).toEqual({ count: 3, bookedMinutes: 90 });
  });

  it("leaves declined, free-time, cancelled and all-day items out of booked time", () => {
    const zone = "UTC";
    const events = [
      meeting("kept", "2026-11-25T09:00:00Z", "2026-11-25T10:00:00Z"),
      meeting("declined", "2026-11-25T10:00:00Z", "2026-11-25T11:00:00Z", { attendees: [{ email: "me@example.com", response_status: "declined", self: true }] }),
      meeting("free", "2026-11-25T11:00:00Z", "2026-11-25T12:00:00Z", { transparency: "transparent" }),
      meeting("cancelled", "2026-11-25T12:00:00Z", "2026-11-25T13:00:00Z", { status: "cancelled" }),
      { id: "holiday", title: "Holiday", start: { date: "2026-11-25" }, end: { date: "2026-11-26" } } as CalendarEventSummary,
    ];
    expect(summarizeDay(events, dayBounds("2026-11-25", zone))).toEqual({ count: 1, bookedMinutes: 60 });
  });

  it("counts only the part of a midnight-crossing meeting inside the selected day", () => {
    const zone = "UTC";
    const late = meeting("late", "2026-11-25T23:00:00Z", "2026-11-26T01:00:00Z");
    expect(summarizeDay([late], dayBounds("2026-11-25", zone)).bookedMinutes).toBe(60);
    expect(summarizeDay([late], dayBounds("2026-11-26", zone)).bookedMinutes).toBe(60);
  });

  it("uses the real 23 and 25 hour days around daylight saving", () => {
    const hours = (date: string) => { const { start, end } = dayBounds(date, "America/New_York"); return (end - start) / 3_600_000; };
    expect(hours("2026-03-08")).toBe(23);
    expect(hours("2026-11-01")).toBe(25);
    expect(hours("2026-11-25")).toBe(24);
  });

  it("formats booked time without padding", () => {
    expect([bookedLabel(45), bookedLabel(165), bookedLabel(120)]).toEqual(["45m", "2h 45m", "2h"]);
  });
});

describe("Live now, Starting soon and overlaps", () => {
  const now = Date.parse("2026-11-25T11:00:00Z");
  const live = meeting("live", "2026-11-25T10:30:00Z", "2026-11-25T11:30:00Z");
  const soon = meeting("soon", "2026-11-25T11:09:00Z", "2026-11-25T11:30:00Z");
  const later = meeting("later", "2026-11-25T11:11:00Z", "2026-11-25T12:00:00Z");

  it("derives the phase from the supplied clock", () => {
    expect([live, soon, later].map(event => meetingPhase(event, now))).toEqual(["live", "soon", "scheduled"]);
    expect(meetingPhase(live, Date.parse("2026-11-25T11:30:00Z"))).toBe("ended");
  });

  it("prefers live meetings, otherwise the earliest meetings starting within ten minutes", () => {
    expect(timeSensitiveMeetings([later, soon, live], now)?.phase).toBe("live");
    const upcoming = timeSensitiveMeetings([later, soon], now);
    expect(upcoming).toMatchObject({ phase: "soon", startsInMinutes: 9 });
    expect(upcoming?.meetings.map(event => event.id)).toEqual(["soon"]);
    expect(timeSensitiveMeetings([later], now)).toBeNull();
  });

  it("treats back-to-back meetings as separate and names the shared stretch of a clash", () => {
    const first = meeting("first", "2026-11-25T09:00:00Z", "2026-11-25T10:00:00Z");
    const next = meeting("next", "2026-11-25T10:00:00Z", "2026-11-25T11:00:00Z");
    const clash = meeting("clash", "2026-11-25T10:30:00Z", "2026-11-25T11:30:00Z", { account_id: "work" });
    expect(overlappingEvents(first, [first, next])).toEqual([]);
    expect(overlappingEvents(next, [first, next, clash]).map(event => event.id)).toEqual(["clash"]);
    const segment = nextOverlap([first, next, clash], Date.parse("2026-11-25T08:00:00Z"));
    expect(segment && [new Date(segment.start).toISOString(), new Date(segment.end).toISOString(), segment.events.map(event => event.id)])
      .toEqual(["2026-11-25T10:30:00.000Z", "2026-11-25T11:00:00.000Z", ["next", "clash"]]);
    expect(nextOverlap([first, next, clash], Date.parse("2026-11-25T11:00:00Z"))).toBeNull();
  });
});

describe("Periods and free windows", () => {
  it("builds Monday-first weeks and whole-week month grids across a year boundary", () => {
    expect(weekDays("2026-11-25")[0]).toBe("2026-11-23");
    const grid = monthGrid("2026-12-10");
    expect(grid.length % 7).toBe(0);
    expect(grid[0]).toBe("2026-11-30");
    expect(grid.at(-1)).toBe("2027-01-03");
    expect(shiftMonth("2026-01-31", 1)).toBe("2026-02-28");
    expect(shiftMonth("2026-12-15", 1)).toBe("2027-01-15");
  });

  it("picks the longest opening of at least thirty minutes", () => {
    const windows = [
      { start_at: "2026-11-25T09:00:00Z", end_at: "2026-11-25T09:20:00Z" },
      { start_at: "2026-11-25T10:00:00Z", end_at: "2026-11-25T11:00:00Z" },
      { start_at: "2026-11-25T12:00:00Z", end_at: "2026-11-25T15:15:00Z" },
    ];
    expect(longestOpening(windows)?.minutes).toBe(195);
    expect(longestOpening(windows.slice(0, 1))).toBeNull();
  });

  it("shows one occurrence when two accounts carry the same meeting", () => {
    const left = meeting("a", "2026-11-25T09:00:00Z", "2026-11-25T10:00:00Z", { ical_uid: "uid-1", account_id: "default" });
    const right = meeting("b", "2026-11-25T09:00:00Z", "2026-11-25T10:00:00Z", { ical_uid: "uid-1", account_id: "work" });
    const other = meeting("c", "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { ical_uid: "uid-1", account_id: "work" });
    expect(dedupeOccurrences([left, right, other]).map(event => event.id)).toEqual(["a", "c"]);
  });
});

describe("the day's banner", () => {
  const bounds = dayBounds("2026-11-25", "UTC");
  it("counts one way everywhere: busy meetings, or the free ones when there are no others, never all-day items", () => {
    const busy = meeting("a", "2026-11-25T09:00:00Z", "2026-11-25T10:00:00Z");
    const open = meeting("b", "2026-11-25T11:00:00Z", "2026-11-25T12:00:00Z", { transparency: "transparent" });
    const leave = { ...meeting("c", "", ""), start: { date: "2026-11-25" }, end: { date: "2026-11-26" } };
    expect(dayMeetingCount([busy, open, leave], bounds)).toBe(1);
    expect(dayMeetingCount([open, leave], bounds)).toBe(1);
    expect(dayMeetingCount([leave], bounds)).toBe(0);
  });

  it("names the next meeting still ahead today, and the first one on any other day", () => {
    const starts = ["2026-11-25T14:00:00Z", "2026-11-25T09:00:00Z"].map(value => Date.parse(value));
    const line = (now: string, today = true) => nextMeetingLine(starts, { now: Date.parse(now), today, zone: "UTC" });
    expect(line("2026-11-25T08:00:00Z")).toBe("First at 9:00 AM");
    expect(line("2026-11-25T12:00:00Z")).toBe("Next at 2:00 PM");
    expect(line("2026-11-25T18:00:00Z")).toBe("No more today");
    expect(line("2026-11-25T18:00:00Z", false)).toBe("First at 9:00 AM");
    expect(nextMeetingLine([], { now: 0, today: true, zone: "UTC" })).toBeNull();
  });
});

describe("free time slots", () => {
  const starts = (from: string, to: string, options: { minutes?: number; now?: string; zone?: string; all?: boolean } = {}) =>
    openingSlots([{ start_at: from, end_at: to }], options.minutes ?? 30, Date.parse(options.now ?? "2026-11-20T00:00:00Z"), options.zone ?? "UTC", options.all)
      .map(slot => new Date(slot.start).toISOString().slice(0, 16));

  it("never starts at an odd minute, and keeps a quarter hour", () => {
    expect(starts("2026-11-25T15:29:00Z", "2026-11-25T16:35:00Z")).toEqual(["2026-11-25T15:30", "2026-11-25T16:00"]);
    expect(starts("2026-11-25T12:15:00Z", "2026-11-25T13:00:00Z")).toEqual(["2026-11-25T12:15", "2026-11-25T12:30"]);
    expect(starts("2026-11-25T14:00:00Z", "2026-11-25T15:30:00Z", { now: "2026-11-25T14:10:31Z" })).toEqual(["2026-11-25T14:30", "2026-11-25T15:00"]);
  });

  it("gives at least fifteen minutes' notice before a slot starts", () => {
    const at = (now: string) => starts("2026-11-25T10:00:00Z", "2026-11-25T12:00:00Z", { now })[0];
    expect(at("2026-11-25T10:29:00Z")).toBe("2026-11-25T10:45");
    expect(at("2026-11-25T10:30:00Z")).toBe("2026-11-25T10:45");
    expect(at("2026-11-25T10:31:00Z")).toBe("2026-11-25T11:00");
    // A later day is untouched.
    expect(at("2026-11-24T10:29:00Z")).toBe("2026-11-25T10:00");
  });

  it("offers weekdays, 9 am to 6 pm, in the owner's zone", () => {
    const day = starts("2026-11-24T18:30:00Z", "2026-11-25T18:30:00Z", { zone: "Asia/Kolkata" });
    expect(day[0]).toBe("2026-11-25T03:30");
    expect(day.at(-1)).toBe("2026-11-25T12:00");
    expect(day).toHaveLength(18);
    expect(starts("2026-11-28T00:00:00Z", "2026-11-29T23:59:00Z")).toEqual([]);
  });

  it("offers the rest of the day, and weekends, only when asked", () => {
    expect(starts("2026-11-25T00:00:00Z", "2026-11-26T00:00:00Z", { all: true })).toHaveLength(48);
    expect(starts("2026-11-28T10:00:00Z", "2026-11-28T11:00:00Z", { all: true })).toEqual(["2026-11-28T10:00", "2026-11-28T10:30"]);
  });
});
