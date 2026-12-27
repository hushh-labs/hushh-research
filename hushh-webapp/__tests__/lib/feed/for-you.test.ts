import { describe, expect, it } from "vitest";

import {
  canJoinNow,
  defaultFeedTab,
  feedFocusPrompt,
  feedTopicsPrompt,
  forYouMemoryState,
  notificationsTabLabel,
  todayCalendarCards,
} from "@/lib/feed/for-you";
import type { RedactedCalendarEvent } from "@/lib/calendar/use-calendar-upcoming-events";

// 27 Dec 2026, 10:00 local time.
const now = new Date(2026, 11, 27, 10, 0).getTime();
const at = (hour: number, minute = 0, day = 27) => new Date(2026, 11, day, hour, minute).toISOString();
const event = (patch: Partial<RedactedCalendarEvent>): RedactedCalendarEvent => ({
  id: "e1", title: "Standup", start: { dateTime: at(11) }, end: { dateTime: at(11, 30) }, status: "confirmed", ...patch,
});

describe("forYouMemoryState", () => {
  it("is empty only for a loaded single-file memory that holds nothing but headings", () => {
    expect(forYouMemoryState({ format: "v2", pages: [{ body: "# memory\n\n## Facts" }], loading: false, failed: false })).toBe("empty");
    expect(forYouMemoryState({ format: "v2", pages: [], loading: false, failed: false })).toBe("empty");
    expect(forYouMemoryState({ format: "v2", pages: [{ body: "# memory\n\n- Likes chai" }], loading: false, failed: false })).toBe("has-memory");
  });

  it("never claims an empty memory it could not read", () => {
    expect(forYouMemoryState({ format: null, pages: [], loading: false, failed: false })).toBe("unknown");
    expect(forYouMemoryState({ format: "v1", pages: [], loading: false, failed: false })).toBe("unknown");
    expect(forYouMemoryState({ format: "v2", pages: [], loading: true, failed: false })).toBe("unknown");
    expect(forYouMemoryState({ format: "v2", pages: [], loading: false, failed: true })).toBe("unknown");
  });
});

describe("todayCalendarCards", () => {
  it("keeps today's remaining events in start order and drops finished, cancelled and tomorrow's", () => {
    const cards = todayCalendarCards([
      event({ id: "late", title: "Review", start: { dateTime: at(15) }, end: { dateTime: at(16) } }),
      event({ id: "done", title: "Breakfast", start: { dateTime: at(8) }, end: { dateTime: at(9) } }),
      event({ id: "gone", title: "Cancelled sync", status: "cancelled" }),
      event({ id: "next", title: "Tomorrow", start: { dateTime: at(9, 0, 28) }, end: { dateTime: at(10, 0, 28) } }),
      event({ id: "soon", title: "Standup" }),
      event({ id: "now", title: "Running", start: { dateTime: at(9, 30) }, end: { dateTime: at(10, 30) } }),
    ], now, "en-GB");
    expect(cards.map((card) => card.title)).toEqual(["Running", "Standup", "Review"]);
    expect(cards[1]).toMatchObject({ id: "calendar:soon", kind: "today", source: "From Calendar", when: "11:00 – 11:30" });
  });

  it("labels all-day events and Meet calls, and caps the list", () => {
    const allDay = todayCalendarCards([
      event({ id: "a", title: "Holiday", start: { date: "2026-12-27" }, end: { date: "2026-12-28" } }),
    ], now);
    expect(allDay[0]!.when).toBe("All day");
    const meet = todayCalendarCards([event({ conferenceUrl: "https://meet.google.com/abc-defg-hij" })], now, "en-GB");
    expect(meet[0]!.when).toBe("11:00 – 11:30 · Google Meet");
    const many = todayCalendarCards(Array.from({ length: 7 }, (_, index) =>
      event({ id: `m${index}`, title: `Meeting ${index}`, start: { dateTime: at(11 + index) }, end: { dateTime: at(12 + index) } })), now);
    expect(many).toHaveLength(4);
  });

  it("names an untitled event and ignores one without a readable start", () => {
    const cards = todayCalendarCards([event({ title: "  " }), event({ id: "bad", start: { dateTime: "not a date" } })], now);
    expect(cards.map((card) => card.title)).toEqual(["Untitled event"]);
  });
});

describe("canJoinNow", () => {
  const card = { startsAt: Date.parse(at(10, 5)), endsAt: Date.parse(at(10, 30)), conferenceUrl: "https://meet.google.com/x" };
  it("offers Join from ten minutes before until the call ends", () => {
    expect(canJoinNow(card, now)).toBe(true);
    expect(canJoinNow({ ...card, startsAt: Date.parse(at(10, 30)) }, now)).toBe(false);
    expect(canJoinNow({ ...card, endsAt: now }, now)).toBe(false);
    expect(canJoinNow({ ...card, conferenceUrl: undefined }, now)).toBe(false);
  });
});

describe("defaultFeedTab", () => {
  const quiet = { waiting: 0, live: false, linkedCase: false, searching: false };
  it("opens on For you unless the owner is needed in Notifications", () => {
    expect(defaultFeedTab(quiet)).toBe("for-you");
    expect(defaultFeedTab({ ...quiet, waiting: 2 })).toBe("notifications");
    expect(defaultFeedTab({ ...quiet, live: true })).toBe("notifications");
    expect(defaultFeedTab({ ...quiet, linkedCase: true })).toBe("notifications");
    expect(defaultFeedTab({ ...quiet, searching: true })).toBe("notifications");
  });
});

it("counts waiting requests on the Notifications tab", () => {
  expect(notificationsTabLabel(0)).toBe("Notifications");
  expect(notificationsTabLabel(3)).toBe("Notifications (3)");
  expect(notificationsTabLabel(140)).toBe("Notifications (99+)");
});

it("asks One to save what the owner wants as a Feed preference", () => {
  expect(feedFocusPrompt("  more F1  ")).toBe("For my Feed: more F1\n\nSave this to my memory as a Feed preference so For you follows it.");
  expect(feedTopicsPrompt(["AI", "Travel"])).toContain("I'm interested in AI, Travel.");
});
