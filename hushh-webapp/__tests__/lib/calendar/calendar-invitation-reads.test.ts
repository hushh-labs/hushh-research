import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ shared: vi.fn(), privateRead: vi.fn(), privateCustody: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.privateCustody }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(),
  scheduleRead: mocks.shared,
}));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.privateRead,
}));

import { readInvitationDayView, readInvitationOpenings, readInvitations } from "@/lib/calendar/calendar-invitation-reads";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";

const event = { id: "evt", calendar_id: "primary", title: "Design review", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" }, response_status: "needsAction", can_respond: true, conflicts: [] } as unknown as CalendarInvitation;
const base = { firebaseIdToken: "token", startAt: "2030-10-14T00:00:00.000Z", endAt: "2030-12-13T00:00:00.000Z", timeZone: "UTC", date: "2030-10-14" };
const wire = (over: Record<string, unknown> = {}) => ({
  date: "2030-10-14",
  you: {
    complete: true, busy: [{ start_at: "2030-10-14T09:00:00Z", end_at: "2030-10-14T10:00:00Z" }], original: { start_at: "2030-10-14T10:00:00Z", end_at: "2030-10-14T10:30:00Z" },
    accounts: [{ account_id: "second", account_email: "second@example.test", status: "incomplete", reason_code: "calendar_unreadable", unchecked_calendars: [{ id: "h", name: "Holidays" }] }],
  },
  people: [
    { key: "p0", label: "Maya Desai", organizer: true, status: "known", reason: null, busy: [{ start_at: "2030-10-14T15:00:00Z", end_at: "2030-10-14T15:30:00Z" }] },
    { key: "p1", label: "Guest One", organizer: false, status: "unknown", reason: "not_shared", busy: [{ start_at: "2030-10-14T11:00:00Z", end_at: "2030-10-14T12:00:00Z" }] },
  ],
  ...over,
});

beforeEach(() => { vi.clearAllMocks(); });

it("keeps a secondary invitation request bound to its own account on an older agent", async () => {
  const accountId = "a".repeat(32);
  mocks.privateCustody.mockResolvedValue(true);
  mocks.privateRead
    .mockResolvedValueOnce({ events: [{ ...event, id: "d".repeat(64) }], account_email: "primary@example.test", unreadable_calendars: [] })
    .mockRejectedValueOnce(new GoogleCalendarError("Invalid window", "calendar_window_invalid", 422));

  await expect(readInvitations({ ...base, accountId: "default" })).resolves.toMatchObject({
    account_email: "primary@example.test", custody: "private",
  });
  await expect(readInvitations({ ...base, accountId, accountEmail: "secondary@example.test" }))
    .rejects.toThrow("after the agent updates");
  const window = { time_zone: "UTC", start_at: base.startAt, end_at: base.endAt };
  expect(mocks.privateRead).toHaveBeenNthCalledWith(1, "calendar/invitations", window, expect.anything());
  expect(mocks.privateRead).toHaveBeenNthCalledWith(2, "calendar/invitations", { ...window, account_id: accountId }, expect.anything());
  expect(mocks.privateRead).toHaveBeenCalledTimes(2);
});

describe("the day for proposing a new time", () => {
  it("asks the hub by event and the pod by digest, for the one day, and nothing else", async () => {
    mocks.shared.mockResolvedValue(wire()); mocks.privateRead.mockResolvedValue(wire());
    await readInvitationDayView({ ...base, event, custody: "shared", accountId: "second", expectedAccountEmail: "second@example.test" });
    expect(mocks.shared).toHaveBeenCalledWith("invitations/day-view", { event_id: "evt", calendar_id: "primary", time_zone: "UTC", date: "2030-10-14", account_id: "second", expected_account_email: "second@example.test" }, expect.anything());
    const digest = "d".repeat(64);
    await readInvitationDayView({ ...base, event: { ...event, id: digest, calendar_id: "" } as CalendarInvitation, custody: "private" });
    expect(mocks.privateRead).toHaveBeenCalledWith("calendar/invitations/day-view", { id: digest, time_zone: "UTC", start_at: base.startAt, end_at: base.endAt, date: "2030-10-14" }, expect.anything());
  });

  it("reads times and names, with a person who could not be read always unknown and never free", async () => {
    mocks.shared.mockResolvedValue(wire());
    const view = await readInvitationDayView({ ...base, event, custody: "shared" });
    expect(view.you.busy).toEqual([{ start: Date.parse("2030-10-14T09:00:00Z"), end: Date.parse("2030-10-14T10:00:00Z") }]);
    expect(view.original).toEqual({ start: Date.parse("2030-10-14T10:00:00Z"), end: Date.parse("2030-10-14T10:30:00Z") });
    const [maya, guest] = view.people;
    expect(maya).toMatchObject({ key: "p0", label: "Maya Desai", organizer: true, state: "known", reason: null });
    expect(maya!.busy).toEqual([{ start: Date.parse("2030-10-14T15:00:00Z"), end: Date.parse("2030-10-14T15:30:00Z") }]);
    // Whatever busy time arrived with an unknown person is dropped: unknown is not a day with a gap in it.
    expect(guest).toMatchObject({ state: "unknown", reason: "not_shared", busy: [] });
    expect(view.you.accounts).toEqual([{ accountId: "second", email: "second@example.test", status: "incomplete", reason: "calendar_unreadable", uncheckedCalendars: ["Holidays"] }]);
  });

  it("carries the one work domain to suggest signing in with, and only ever as a bare domain", async () => {
    mocks.shared.mockResolvedValue(wire({ workspace_domain: "Hushh.AI" }));
    expect((await readInvitationDayView({ ...base, event, custody: "shared" })).workspaceDomain).toBe("hushh.ai");
    // An older server says nothing; anything that is not a bare domain is dropped, never shown to the owner.
    for (const value of [undefined, null, "", 4, "someone@hushh.ai", "hushh.ai/login", "javascript:alert(1)", "two words.com", "hushh"]) {
      mocks.shared.mockResolvedValue(wire({ workspace_domain: value }));
      expect((await readInvitationDayView({ ...base, event, custody: "shared" })).workspaceDomain).toBeNull();
    }
  });

  it("treats a person with a status it does not know as unknown, and an account status it does not know as unavailable", async () => {
    mocks.shared.mockResolvedValue(wire({
      people: [{ key: "p0", label: "A", organizer: false, status: "free?", reason: "whatever", busy: [] }],
      you: { complete: false, busy: [], accounts: [{ account_id: "x", status: "fine", reason_code: "" }] },
    }));
    const view = await readInvitationDayView({ ...base, event, custody: "shared" });
    expect(view.people[0]).toMatchObject({ state: "unknown", reason: "unavailable" });
    expect(view.you.accounts[0]).toMatchObject({ status: "unavailable", reason: null, email: null });
  });

  it("refuses an answer that is not for this day or is malformed, instead of showing an empty day", async () => {
    for (const bad of [
      wire({ date: "2030-10-15" }),
      wire({ you: undefined }),
      wire({ you: { complete: "yes", busy: [] } }),
      wire({ you: { complete: true, busy: [{ start_at: "2030-10-14T10:00:00Z", end_at: "2030-10-14T09:00:00Z" }] } }),
      wire({ you: { complete: true, busy: "none" } }),
      wire({ people: "none" }),
      wire({ people: [{ label: "No key", status: "known", busy: [] }] }),
      wire({ people: [{ key: "p0", label: "A", status: "known", busy: [{ start_at: "nope", end_at: "2030-10-14T09:00:00Z" }] }] }),
      null,
    ]) {
      mocks.shared.mockResolvedValue(bad);
      await expect(readInvitationDayView({ ...base, event, custody: "shared" })).rejects.toMatchObject({ message: "This day could not be checked." });
    }
  });
});

describe("the suggested times for a day", () => {
  const availability = (over: Record<string, unknown> = {}) => ({
    state: "free", complete: true, accounts: [], suggested_openings: [{ start_at: "2030-10-14T11:00:00Z", end_at: "2030-10-14T11:30:00Z", available_until: "x" }],
    openings_date: "2030-10-14", openings_complete: false, openings_limited: true,
    openings_accounts: [{ account_id: "second", account_email: "second@example.test", status: "unavailable", reason_code: "calendar_reauthorization_required", unchecked_calendars: [] }],
    ...over,
  });

  it("carries which account was not read and why, and keeps only the times", async () => {
    mocks.shared.mockResolvedValue({ conflicts: [], availability: availability() });
    const day = await readInvitationOpenings({ ...base, event, custody: "shared" });
    expect(day).toEqual({
      date: "2030-10-14", complete: false, limited: true, openings: [{ start_at: "2030-10-14T11:00:00Z", end_at: "2030-10-14T11:30:00Z" }],
      accounts: [{ accountId: "second", email: "second@example.test", status: "unavailable", reason: "calendar_reauthorization_required", uncheckedCalendars: [] }],
    });
  });

  it("never reads an answer that was not computed for this day as no openings", async () => {
    mocks.shared.mockResolvedValue({ conflicts: [], availability: availability({ openings_date: undefined, openings_complete: undefined }) });
    await expect(readInvitationOpenings({ ...base, event, custody: "shared" })).rejects.toMatchObject({ message: "Availability for this day could not be checked." });
  });
});
