import { describe, expect, it } from "vitest";

import { calendarResponse, canReplyToInvitation, isCalendarEventEnded, mergeMeetingResponse } from "@/lib/calendar/calendar-event-status";

it.each(["accepted", "declined"] as const)("preserves a final %s reply across private detail and day refreshes", answer => {
  for (const previous of ["needsAction", "tentative"]) {
    expect(mergeMeetingResponse(previous, answer)).toBe(answer);
    expect(mergeMeetingResponse(answer, previous)).toBe(answer);
  }
  expect(mergeMeetingResponse("tentative", "needsAction")).toBe("tentative");
  expect(mergeMeetingResponse("needsAction", "tentative")).toBe("tentative");
});

describe("calendar event elapsed state", () => {
  it("changes at the exact timed end regardless of display timezone", () => {
    const event = { end: { dateTime: "2026-10-22T23:30:00+05:30" } };
    expect(isCalendarEventEnded(event, Date.parse("2026-10-22T17:59:59Z"), "America/Los_Angeles")).toBe(false);
    expect(isCalendarEventEnded(event, Date.parse("2026-10-22T18:00:00Z"), "America/Los_Angeles")).toBe(true);
  });

  it("uses Google's source time zone for an offset-free end", () => {
    const event = { end: { dateTime: "2026-10-23T10:00:00", timeZone: "America/Los_Angeles" } };
    expect(isCalendarEventEnded(event, Date.parse("2026-10-23T16:59:59Z"), "Asia/Kolkata")).toBe(false);
    expect(isCalendarEventEnded(event, Date.parse("2026-10-23T17:00:00Z"), "Asia/Kolkata")).toBe(true);
  });

  it("waits for the later occurrence of a repeated wall time", () => {
    const event = { end: { dateTime: "2026-11-01T01:30:00", timeZone: "America/Los_Angeles" } };
    expect(isCalendarEventEnded(event, Date.parse("2026-11-01T08:30:00Z"), "UTC")).toBe(false);
    expect(isCalendarEventEnded(event, Date.parse("2026-11-01T09:30:00Z"), "UTC")).toBe(true);
  });

  it("keeps milliseconds when an offset-free end includes them", () => {
    const event = { end: { dateTime: "2026-10-23T10:00:00.500", timeZone: "UTC" } };
    expect(isCalendarEventEnded(event, Date.parse("2026-10-23T10:00:00Z"), "UTC")).toBe(false);
    expect(isCalendarEventEnded(event, Date.parse("2026-10-23T10:00:00.500Z"), "UTC")).toBe(true);
  });

  it("uses the exclusive all-day end in the source calendar timezone", () => {
    const event = { end: { date: "2026-10-23" }, source_time_zone: "Asia/Kolkata" };
    expect(isCalendarEventEnded(event, Date.parse("2026-10-22T18:29:59Z"), "America/Los_Angeles")).toBe(false);
    expect(isCalendarEventEnded(event, Date.parse("2026-10-22T18:30:00Z"), "America/Los_Angeles")).toBe(true);
  });

  it("leaves missing or invalid end times unclassified", () => {
    const now = Date.parse("2026-10-23T00:00:00Z");
    expect(isCalendarEventEnded({ end: null }, now, "UTC")).toBe(false);
    expect(isCalendarEventEnded({ end: { dateTime: "invalid" } }, now, "UTC")).toBe(false);
    expect(isCalendarEventEnded({ end: { date: "2026-02-30" } }, now, "UTC")).toBe(false);
  });
});

describe("invitation response policy", () => {
  it.each([
    ["needsAction", [true, true, true]],
    ["tentative", [true, true, false]],
    ["accepted", [false, false, false]],
    ["declined", [false, false, false]],
  ] as const)("allows only the remaining options for %s", (current, allowed) => {
    expect((["accepted", "declined", "tentative"] as const).map(next => canReplyToInvitation(current, next))).toEqual(allowed);
  });

  it("reads the invited account on shared calendars and the owner response on private days", () => {
    const event = { title: "Sync", account_email: "me@example.com", attendees: [
      { email: "shared@example.com", self: true, response_status: "declined" },
      { email: "ME@example.com", response_status: "accepted" },
    ] };
    expect(calendarResponse(event)).toBe("accepted");
    expect(calendarResponse({ ...event, attendees: [], self_response: "tentative" })).toBe("tentative");
  });
});
