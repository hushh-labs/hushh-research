import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ custody: vi.fn(), status: vi.fn(), list: vi.fn(), detail: vi.fn(), change: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/calendar-followups-service", () => ({
  CalendarFollowupsService: { status: mocks.status, list: mocks.list, detail: mocks.detail, change: mocks.change },
}));

import { bookingWindow, dismissEmailMeeting, isFindable, readEmailMeetings, senderName } from "@/lib/calendar/calendar-invitation-email";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";

const NOW = Date.parse("2030-10-14T09:00:00Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const request = (over: Partial<FollowupRequest> = {}): FollowupRequest => ({
  id: uuid(1), kind: "meeting", state: "open", title: "Design sync", original_due_wording: null, due_date: null, proposed_date: "2030-10-16", ambiguities: [],
  meeting_state: "proposed", source_excerpt: "Could we meet Wednesday at 4pm?", due_relation: null, proposed_at: "2030-10-16T10:30:00Z", time_zone: "Asia/Kolkata",
  responsibility: "owner", reminder_at: null, source_internal_date_ms: 1, revision: 3, booking_state: "not_booked", linked_event: null, ...over,
} as FollowupRequest);
const auth = { userId: "owner", accountId: "default", idToken: "t", zone: "UTC", now: NOW };

describe("which email suggestions are shown", () => {
  it("shows only a proposed meeting with a clear future start that is not already on the Calendar", () => {
    expect(isFindable(request(), NOW)).toBe(true);
    expect(isFindable(request({ meeting_state: "confirmed" }), NOW)).toBe(false);
    expect(isFindable(request({ meeting_state: "none" }), NOW)).toBe(false);
    expect(isFindable(request({ state: "dismissed" }), NOW)).toBe(false);
    expect(isFindable(request({ state: "cancelled" }), NOW)).toBe(false);
    expect(isFindable(request({ booking_state: "booked" }), NOW)).toBe(false);
    expect(isFindable(request({ linked_event: ["e", "Design sync", "2030-10-16T10:30:00Z"] }), NOW)).toBe(false);
    expect(isFindable(request({ proposed_at: null }), NOW)).toBe(false);
    expect(isFindable(request({ proposed_at: "2030-10-13T10:30:00Z" }), NOW)).toBe(false);
  });

  it("never guesses a time, a day or a zone the email left open, but asks for a missing length", () => {
    for (const ambiguity of ["time", "date", "time_zone"]) expect(isFindable(request({ ambiguities: [ambiguity] }), NOW)).toBe(false);
    expect(isFindable(request({ ambiguities: ["duration"] }), NOW)).toBe(true);
  });
});

describe("reading what email suggested", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.custody.mockResolvedValue(false);
    mocks.status.mockResolvedValue({ mail_connected: true, monitoring_enabled: true });
  });

  it("finds nothing for a private agent, which has no such source, and does not ask", async () => {
    mocks.custody.mockResolvedValue(true);
    expect(await readEmailMeetings(auth)).toEqual([]);
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it("finds nothing, and asks for nothing, while Mail follow-ups are not on for the account", async () => {
    mocks.status.mockResolvedValue({ mail_connected: false, monitoring_enabled: false });
    expect(await readEmailMeetings(auth)).toEqual([]);
    mocks.status.mockResolvedValue({ mail_connected: true, monitoring_enabled: false });
    expect(await readEmailMeetings(auth)).toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("opens only the conversations that suggest a meeting, and lists the soonest first with the original words", async () => {
    mocks.list.mockResolvedValue({ conversations: [
      { id: uuid(10), subject: "Quarterly numbers", sender: "x@example.test", preview_requests: [{ id: uuid(2), meeting_state: "none", state: "open" }] },
      { id: uuid(11), subject: "Design sync", sender: "Maya Desai <maya@example.test>", preview_requests: [{ id: uuid(1), meeting_state: "proposed", state: "open" }] },
      { id: uuid(12), subject: "Lunch", sender: "Ravi <ravi@example.test>", preview_requests: [{ id: uuid(3), meeting_state: "proposed", state: "open" }] },
    ] });
    mocks.detail.mockImplementation(async (_u: string, _a: string, id: string) => id === uuid(11)
      ? { subject: "Design sync", sender: "Maya Desai <maya@example.test>", requests: [request()] }
      : { subject: "Lunch", sender: "Ravi <ravi@example.test>", requests: [request({ id: uuid(3), title: "Lunch", proposed_at: "2030-10-15T07:00:00Z", ambiguities: ["duration"] })] });
    const found = await readEmailMeetings(auth);
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    expect(found.map(item => item.request.title)).toEqual(["Lunch", "Design sync"]);
    expect(found[0]).toMatchObject({ durationMinutes: null, subject: "Lunch", timeZone: "Asia/Kolkata" });
    expect(found[1]).toMatchObject({ durationMinutes: 30, startAt: "2030-10-16T10:30:00Z" });
    expect(found[1]!.request.source_excerpt).toBe("Could we meet Wednesday at 4pm?");
  });

  it("surfaces a failed read instead of reporting that nothing was found", async () => {
    mocks.list.mockRejectedValue(new Error("down"));
    await expect(readEmailMeetings(auth)).rejects.toThrow("down");
  });
});

describe("acting on one", () => {
  it("dismisses it through the follow-up the email came from, once and for good", async () => {
    mocks.change.mockResolvedValue({ id: uuid(1), revision: 4, state: "dismissed", reminder_at: null });
    const meeting = { key: uuid(1), request: request(), subject: "s", sender: "m", startAt: "2030-10-16T10:30:00Z", timeZone: "UTC", durationMinutes: 30 };
    await dismissEmailMeeting({ userId: "owner", accountId: "default", idToken: "t", meeting });
    expect(mocks.change).toHaveBeenCalledWith("owner", "default", meeting.request, "dismiss", null, "t");
  });

  it("books exactly the length the owner chose, from the start the email gave, in the email's zone", () => {
    const meeting = { key: "k", request: request(), subject: "s", sender: "m", startAt: "2030-10-16T10:30:00Z", timeZone: "Asia/Kolkata", durationMinutes: null };
    expect(bookingWindow(meeting, 45)).toEqual({ startAt: "2030-10-16T10:30:00.000Z", endAt: "2030-10-16T11:15:00.000Z", timeZone: "Asia/Kolkata" });
  });

  it("shows a sender the way a person would say it", () => {
    expect(senderName("Maya Desai <maya@example.test>")).toBe("Maya Desai");
    expect(senderName('"Maya" <maya@example.test>')).toBe("Maya");
    expect(senderName("maya@example.test")).toBe("maya@example.test");
  });
});
