import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ custody: vi.fn(), private: vi.fn(), scheduleRead: vi.fn(), invitations: vi.fn(), holds: vi.fn(), pod: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.pod } }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(), scheduleRead: mocks.scheduleRead }));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.private, GoogleCalendarService: { invitations: mocks.invitations, holds: mocks.holds },
}));

import { readInvitationCheck, readInvitationHolds, readInvitations } from "@/lib/calendar/calendar-invitation-reads";
import { answerPrivately } from "@/lib/calendar/calendar-invitation-replies";
import { GoogleCalendarError, type CalendarInvitation } from "@/lib/services/google-calendar-service";

const auth = { firebaseIdToken: "token" };
const window = { startAt: "2030-10-14T00:00:00.000Z", endAt: "2030-12-13T00:00:00.000Z" };
const digest = "b".repeat(64);
const privateEvent = { id: digest, title: "Design review", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" }, response_status: "needsAction",
  can_respond: true, conflicts: [], organizer: { email: "maya@example.test", display_name: "Maya Desai" } };
const listed = { events: [privateEvent], account_email: "me@example.test", pending_count: 1, time_zone: "UTC", start_at: window.startAt, end_at: window.endAt, unreadable_calendars: [] };
const availability = { state: "busy", complete: true, checked_at: "2030-10-14T09:00:00Z", suggested_openings: [{ start_at: "2030-10-14T11:00:00Z", end_at: "2030-10-14T11:30:00Z" }],
  accounts: [{ account_id: "default", account_email: "me@example.test", invited: true, status: "checked", calendars: [{ id: "p", name: "Work" }], unchecked_calendars: [{ id: "q", name: "Holidays" }] }] };

describe("Invitations reads for either hosting", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads a private agent's own invitations from its pod, by digest, with the window the pod requires", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.private.mockResolvedValue(listed);
    const result = await readInvitations({ ...auth, ...window, timeZone: "UTC", accountEmail: "me@example.test" });
    expect(mocks.invitations).not.toHaveBeenCalled();
    expect(mocks.private).toHaveBeenCalledWith("calendar/invitations", { time_zone: "UTC", start_at: window.startAt, end_at: window.endAt }, expect.anything());
    expect(result.custody).toBe("private");
    expect(result.events[0]).toMatchObject({ id: digest, calendar_id: "", organizer: { email: "maya@example.test", displayName: "Maya Desai" } });
  });

  it("refuses an answer that is not a keyed digest, and a different Calendar account than the one on screen", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.private.mockResolvedValue({ ...listed, events: [{ ...privateEvent, id: "provider-event-id" }] });
    await expect(readInvitations({ ...auth, ...window, timeZone: "UTC" })).rejects.toThrow("Invitations could not be checked.");
    mocks.private.mockResolvedValue(listed);
    await expect(readInvitations({ ...auth, ...window, timeZone: "UTC", accountEmail: "someone-else@example.test" })).rejects.toMatchObject({ reasonCode: "calendar_connection_changed" });
  });

  it("sends a shared owner to the hub and never asks the pod", async () => {
    mocks.custody.mockResolvedValue(false);
    mocks.invitations.mockResolvedValue({ events: [], pending_count: 0, unreadable_calendars: [] });
    expect((await readInvitations({ ...auth, ...window, timeZone: "UTC" })).custody).toBe("shared");
    expect(mocks.private).not.toHaveBeenCalled();
  });

  it("checks the whole interval for a private agent by digest alone, and for a shared owner by calendar and event", async () => {
    mocks.private.mockResolvedValue({ account_email: "me@example.test", conflicts: [{ title: "Client call", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" } }], availability });
    const priv = await readInvitationCheck({ ...auth, ...window, event: { ...privateEvent, calendar_id: "" } as unknown as CalendarInvitation, timeZone: "UTC", custody: "private" });
    expect(mocks.private).toHaveBeenCalledWith("calendar/invitations/decision", { id: digest, time_zone: "UTC", start_at: window.startAt, end_at: window.endAt }, expect.anything());
    expect(priv).toMatchObject({ state: "busy", complete: true, clashes: [{ title: "Client call" }], openings: [{ start_at: "2030-10-14T11:00:00Z" }] });
    expect(priv.calendars).toEqual([{ name: "Work", email: "me@example.test" }]);
    expect(priv.unchecked).toEqual([{ name: "Holidays", email: "me@example.test" }]);

    mocks.scheduleRead.mockResolvedValue({ conflicts: [], availability: { ...availability, state: "free" } });
    await readInvitationCheck({ ...auth, ...window, event: { id: "evt", calendar_id: "primary" } as CalendarInvitation, timeZone: "UTC", custody: "shared", accountId: "second", expectedAccountEmail: "me@example.test" });
    expect(mocks.scheduleRead).toHaveBeenCalledWith("invitations/decision", { event_id: "evt", calendar_id: "primary", time_zone: "UTC", account_id: "second", expected_account_email: "me@example.test" }, expect.anything());
  });

  it("refuses a check it cannot read rather than guessing the time is free", async () => {
    mocks.private.mockResolvedValue({ conflicts: [], availability: { ...availability, state: "maybe" } });
    await expect(readInvitationCheck({ ...auth, ...window, event: { id: digest, calendar_id: "" } as CalendarInvitation, timeZone: "UTC", custody: "private" })).rejects.toBeInstanceOf(GoogleCalendarError);
  });

  it("finds an offer's hold by the invitation it was made for: a private agent asks itself, a shared owner the hub", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.pod.mockResolvedValue(Response.json({ holds: [], hold_hours: 24, enabled: false }));
    expect(await readInvitationHolds(auth)).toMatchObject({ offersEnabled: false });
    expect(mocks.pod.mock.calls[0]![0]).toBe("actions/calendar/holds");
    expect(mocks.holds).not.toHaveBeenCalled();
    mocks.custody.mockResolvedValue(false);
    const hold = { hold_id: "h", state: "active", reason: null, calendar_id: "primary", start_at: "2030-10-15T10:00:00Z", end_at: "2030-10-15T10:30:00Z", expires_at: "2030-10-15T09:00:00Z", invitation: { calendar_id: "work", event_id: "evt" } };
    mocks.holds.mockResolvedValue({ holds: [hold, { ...hold, hold_id: "g", state: "released" }, { ...hold, hold_id: "n", invitation: null }], hold_hours: 24, enabled: true });
    const found = await readInvitationHolds(auth);
    expect([...found.open.keys()]).toEqual(["work:evt"]);
    expect(found.open.get("work:evt")).toMatchObject({ holdId: "h" });
    expect(found.offersEnabled).toBe(true);
  });
});

describe("a private agent's answer", () => {
  const ctx = { event: { id: digest, calendar_id: "" } as CalendarInvitation, custody: "private" as const, zone: "UTC", ...window, accountId: "default", expectedAccountEmail: "me@example.test", getIdToken: async () => "t" };
  beforeEach(() => vi.clearAllMocks());

  it("sends only the digest, the window, the answer and the owner's own words to the pod", async () => {
    mocks.pod.mockResolvedValue(Response.json({ calendar: "declined", email: "not_sent", calendar_error: null, email_error: null }));
    const result = await answerPrivately(ctx, { response: "declined", reason: "  I have another commitment. " });
    const [route, init] = mocks.pod.mock.calls[0]!;
    expect(route).toBe("actions/calendar/invitation-response");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ id: digest, time_zone: "UTC", start_at: window.startAt, end_at: window.endAt, response_status: "declined", reason: "I have another commitment.", expected_account_email: "me@example.test" });
    expect(result.calendar).toBe("declined");
  });

  it("says a clash was accepted only when the owner said so, and reports a refusal with its reason", async () => {
    mocks.pod.mockResolvedValue(Response.json({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null }));
    await answerPrivately(ctx, { response: "accepted", acceptConflicts: true });
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toMatchObject({ accept_conflicts: true });
    mocks.pod.mockResolvedValue(Response.json({ detail: { message: "This time is already booked.", reason_code: "calendar_conflict_unconfirmed" } }, { status: 409 }));
    await expect(answerPrivately(ctx, { response: "accepted" })).rejects.toMatchObject({ reasonCode: "calendar_conflict_unconfirmed", status: 409 });
    expect(JSON.parse(mocks.pod.mock.calls[1]![1].body)).not.toHaveProperty("accept_conflicts");
  });

  it("does not report an answer Calendar never confirmed", async () => {
    mocks.pod.mockResolvedValue(Response.json({ calendar: "done", email: "not_sent" }));
    await expect(answerPrivately(ctx, { response: "accepted" })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });
});
