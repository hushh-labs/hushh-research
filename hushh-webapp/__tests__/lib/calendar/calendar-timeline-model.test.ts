import { describe, expect, it } from "vitest";
import {
  clashesFor, freeWindows, hourLabel, layoutTimeline, slotWithin, timelineFocusMinute, timelineScrollTop, windowFitting,
} from "@/lib/calendar/calendar-timeline-model";
import { occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import type { CalendarBoardDay, CalendarEventSummary } from "@/lib/services/google-calendar-service";

const meeting = (id: string, start: string, end: string, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary =>
  ({ id, calendar_id: "primary", account_id: "default", title: id, start: { dateTime: start }, end: { dateTime: end }, ...extra });
const instant = (value: string) => Date.parse(value);

describe("Schedule day timeline layout", () => {
  const zone = "Asia/Kolkata";
  const date = "2026-12-17";

  it("keeps consecutive short meetings separately clickable at 48 pixels per hour", () => {
    const day = layoutTimeline([
      meeting("one", "2026-12-17T09:00:00+05:30", "2026-12-17T09:10:00+05:30"),
      meeting("two", "2026-12-17T09:10:00+05:30", "2026-12-17T09:20:00+05:30"),
    ], date, zone, 0, date);
    expect(day.blocks.map(block => block.lane)).toEqual([0, 1]);
  });

  it("always draws the whole day, 12 AM to the closing midnight, whatever the meetings are", () => {
    const quiet = layoutTimeline([meeting("standup", "2026-12-17T10:00:00+05:30", "2026-12-17T10:30:00+05:30")], date, zone, 0, "2026-12-18");
    expect([quiet.startHour, quiet.endHour, quiet.height]).toEqual([0, 24, 24 * 48]);
    const empty = layoutTimeline([], date, zone, 0, "2026-12-18");
    expect([empty.startHour, empty.endHour]).toEqual([0, 24]);
    const wide = layoutTimeline([
      meeting("early", "2026-12-17T00:30:00+05:30", "2026-12-17T01:00:00+05:30"),
      meeting("late", "2026-12-17T23:00:00+05:30", "2026-12-17T23:30:00+05:30"),
    ], date, zone, 0, "2026-12-18");
    expect([wide.startHour, wide.endHour]).toEqual([0, 24]);
    // The 3 AM meeting sits 3.5 hours down a 24 hour plot.
    const night = layoutTimeline([meeting("night", "2026-12-17T03:30:00+05:30", "2026-12-17T04:00:00+05:30")], date, zone, 0, "2026-12-18");
    expect(night.blocks[0]!.startMinute).toBe(3 * 60 + 30);
    expect(hourLabel(0)).toBe("12 AM");
    expect(hourLabel(23)).toBe("11 PM");
  });

  it("opens on the next meeting that has not ended, else the clock, else 8 AM, so a late meeting is never hunted for", () => {
    const evening = [meeting("sync", "2026-12-17T23:00:00+05:30", "2026-12-17T23:30:00+05:30")];
    const day = layoutTimeline(evening, date, zone, instant("2026-12-17T09:15:00+05:30"), date);
    // Today: the sync is next, so the timeline opens at 11 PM, not at the top.
    expect(timelineFocusMinute(day, { date, today: date, now: instant("2026-12-17T09:15:00+05:30"), zone })).toBe(23 * 60);
    // Another day opens on its first meeting; an empty day on 8 AM; a finished day on the clock.
    expect(timelineFocusMinute(day, { date, today: "2026-12-16", now: 0, zone })).toBe(23 * 60);
    const empty = layoutTimeline([], date, zone, 0, "2026-12-18");
    expect(timelineFocusMinute(empty, { date, today: "2026-12-18", now: 0, zone })).toBe(8 * 60);
    const over = layoutTimeline(evening, date, zone, instant("2026-12-17T23:45:00+05:30"), date);
    expect(timelineFocusMinute(over, { date, today: date, now: instant("2026-12-17T23:45:00+05:30"), zone })).toBe(23 * 60 + 45);
    // Scrolling leaves a short lead above the minute and never goes negative.
    expect(timelineScrollTop(day, 23 * 60)).toBe(23 * 48 - 28);
    expect(timelineScrollTop(day, 0)).toBe(0);
    expect(timelineScrollTop(day, 7 * 60)).toBe(7 * 48 - 28);
  });

  it("puts overlapping meetings side by side and leaves a following meeting full width", () => {
    const layout = layoutTimeline([
      meeting("a", "2026-12-17T09:00:00+05:30", "2026-12-17T10:00:00+05:30"),
      meeting("b", "2026-12-17T09:30:00+05:30", "2026-12-17T10:30:00+05:30", { account_id: "work" }),
      meeting("c", "2026-12-17T10:30:00+05:30", "2026-12-17T11:00:00+05:30"),
    ], date, zone, 0, "2026-12-18");
    const by = Object.fromEntries(layout.blocks.map(block => [block.event.id, block]));
    expect([by.a!.lane, by.a!.lanes, by.b!.lane, by.b!.lanes]).toEqual([0, 2, 1, 2]);
    expect([by.c!.lane, by.c!.lanes]).toEqual([0, 1]);
  });

  it("clips a midnight-crossing meeting to the selected day, in the day's own time zone", () => {
    const night = meeting("night", "2026-12-17T22:00:00+05:30", "2026-12-18T01:00:00+05:30");
    const [block] = layoutTimeline([night], date, zone, 0, "2026-12-18").blocks;
    expect([block!.startMinute, block!.endMinute]).toEqual([22 * 60, 24 * 60]);
    const [next] = layoutTimeline([night], "2026-12-18", zone, 0, "2026-12-19").blocks;
    expect([next!.startMinute, next!.endMinute]).toEqual([0, 60]);
  });

  it("tints by what the provider says about the event, never by its title", () => {
    const focus = meeting("Totally normal title", "2026-12-17T09:00:00+05:30", "2026-12-17T10:00:00+05:30", { event_type: "focusTime" } as Partial<CalendarEventSummary>);
    const plain = meeting("Focus time", "2026-12-17T11:00:00+05:30", "2026-12-17T12:00:00+05:30");
    const variants = Object.fromEntries(layoutTimeline([focus, plain], date, zone, 0, "2026-12-18").blocks.map(block => [block.event.id, block.variant]));
    expect(variants["Totally normal title"]).toBe("emerald");
    expect(variants["Focus time"]).toBe("sky");
  });
});

describe("Free time", () => {
  const opening = (start: string, end: string) => ({ start_at: start, end_at: end });

  it("offers no free time on a past day and trims today's windows to what is left of them", () => {
    const openings = [opening("2026-12-17T09:00:00Z", "2026-12-17T10:00:00Z"), opening("2026-12-17T14:00:00Z", "2026-12-17T14:20:00Z")];
    expect(freeWindows(openings, { now: instant("2026-12-17T08:00:00Z"), date: "2026-12-16", today: "2026-12-17" })).toEqual([]);
    // Half past nine has already eaten half of the first window, and the second is shorter than 30 minutes.
    const today = freeWindows(openings, { now: instant("2026-12-17T09:30:00Z"), date: "2026-12-17", today: "2026-12-17" });
    expect(today).toEqual([{ start: instant("2026-12-17T09:30:00Z"), end: instant("2026-12-17T10:00:00Z"), minutes: 30 }]);
  });

  it("books the start of a window and finds the longest window for a focus block", () => {
    const short = { start: instant("2026-12-17T09:00:00Z"), end: instant("2026-12-17T09:45:00Z"), minutes: 45 };
    const long = { start: instant("2026-12-17T13:00:00Z"), end: instant("2026-12-17T16:00:00Z"), minutes: 180 };
    expect(slotWithin(short, 30)).toEqual({ start: short.start, end: short.start + 30 * 60_000 });
    expect(slotWithin(short, 120)).toEqual({ start: short.start, end: short.end });
    expect(windowFitting([short, long], 120)).toBe(long);
    expect(windowFitting([short], 120)).toBeNull();
  });

});

describe("Clash check across every connected calendar", () => {
  const board = (events: CalendarEventSummary[][]): CalendarBoardDay => ({
    date: "2026-12-17", time_zone: "UTC", accounts: events.map((list, index) => ({ account_id: index ? "second" : "default", google_email: index ? "second@example.com" : "default@example.com", events: list })),
  } as unknown as CalendarBoardDay);
  const slot = { start: instant("2026-12-17T10:00:00Z"), end: instant("2026-12-17T11:00:00Z") };

  it("names the overlapping meeting and the account it is on", () => {
    const found = clashesFor(board([[], [meeting("Client call", "2026-12-17T10:30:00Z", "2026-12-17T11:30:00Z", { account_id: "second" })]]), slot);
    expect(found).toEqual([{ title: "Client call", accountEmail: "second@example.com" }]);
  });

  it("ignores the meeting being moved, a free-time item, a declined one and a meeting that only touches", () => {
    const moving = meeting("Planning", "2026-12-17T10:00:00Z", "2026-12-17T11:00:00Z");
    const found = clashesFor(board([[
      moving,
      meeting("Held", "2026-12-17T10:15:00Z", "2026-12-17T10:45:00Z", { transparency: "transparent" }),
      meeting("Declined", "2026-12-17T10:15:00Z", "2026-12-17T10:45:00Z", { attendees: [{ email: "default@example.com", response_status: "declined", self: true }] }),
      meeting("Before", "2026-12-17T09:00:00Z", "2026-12-17T10:00:00Z"),
    ], []]), slot, occurrenceKey(moving));
    expect(found).toEqual([]);
  });

  it("counts one meeting once when two calendars carry the same invitation", () => {
    const shared = (account: string) => meeting("Board sync", "2026-12-17T10:00:00Z", "2026-12-17T11:00:00Z", { account_id: account, id: "same", ical_uid: "uid-1" } as Partial<CalendarEventSummary>);
    expect(clashesFor(board([[shared("default")], [shared("second")]]), slot)).toHaveLength(1);
  });

  it("is silent when the day has not been read", () => {
    expect(clashesFor(null, slot)).toEqual([]);
  });
});
