import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ private: vi.fn(), boardDay: vi.fn(), scheduleRead: vi.fn(), custody: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(), scheduleRead: mocks.scheduleRead }));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.private, GoogleCalendarService: { boardDay: mocks.boardDay },
}));

import { privateMeetingFileLink, readMeetingWorkspace, readPrivateEventDetail, readPrivateMeetingFiles, readScheduleBrief, readScheduleDay, readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";

const auth = { firebaseIdToken: "token" };
const day = { date: "2026-11-25", timeZone: "Asia/Kolkata", durationMinutes: 15 as const };
const event = { id: "a".repeat(64), title: "Product sync", calendar_id: "primary", start: { dateTime: "2026-11-25T10:30:00+05:30" }, end: { dateTime: "2026-11-25T11:00:00+05:30" } };

describe("one Schedule read for either hosting", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends a shared owner to the multi-account board and a private owner to their own agent, never both", async () => {
    mocks.custody.mockResolvedValue(false);
    mocks.boardDay.mockResolvedValue({ accounts: [] });
    await readScheduleDay({ ...auth, ...day });
    expect(mocks.boardDay).toHaveBeenCalledOnce();
    expect(mocks.private).not.toHaveBeenCalled();

    mocks.custody.mockResolvedValue(true);
    mocks.private.mockImplementation(async (path: string) => path.endsWith("today")
      ? { date: day.date, time_zone: day.timeZone, events: [event], calendars: [{ id: "primary" }], unreadable_calendars: [] }
      : { date: day.date, time_zone: day.timeZone, windows: [{ start_at: "2026-11-25T06:30:00Z", end_at: "2026-11-25T09:30:00Z", duration_minutes: 180 }], full_count: 1 });
    mocks.boardDay.mockClear();
    const result = await readScheduleDay({ ...auth, ...day, accountId: "default", accountEmail: "me@example.com" });
    expect(mocks.boardDay).not.toHaveBeenCalled();
    // The private day has the board's shape: one account, tagged events, its own free time as the shared free time.
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ account_id: "default", google_email: "me@example.com", status: "complete" });
    expect(result.accounts[0]!.events[0]).toMatchObject({ title: "Product sync", account_id: "default", account_email: "me@example.com" });
    expect(result.shared_free_windows).toEqual([{ start_at: "2026-11-25T06:30:00Z", end_at: "2026-11-25T09:30:00Z" }]);
    expect(result.conflicts).toEqual([]);
    const partial = await readScheduleDay({ ...auth, ...day, unsupportedAccountCount: 1 });
    expect(partial).toMatchObject({ complete: false, shared_free_windows: [], accounts: [{ free_windows: [] }] });
    await expect(readScheduleDay({ ...auth, ...day, accountId: "work" })).rejects.toMatchObject({ reasonCode: "calendar_account_unavailable" });
    expect(mocks.private.mock.calls.find(call => String(call[0]).endsWith("availability"))![1]).toMatchObject({ all_windows: true, duration_minutes: 15 });
  });

  it("refuses a private answer for another day instead of showing it", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.private.mockResolvedValue({ date: "2026-11-24", time_zone: day.timeZone, events: [], calendars: [], unreadable_calendars: [], windows: [], full_count: 0 });
    await expect(readScheduleDay({ ...auth, ...day })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("bounds a range to six weeks and checks the answer is the range asked for", async () => {
    mocks.custody.mockResolvedValue(false);
    await expect(readScheduleRange({ ...auth, startDate: "2026-11-01", endDate: "2026-12-31", timeZone: "UTC" })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
    mocks.scheduleRead.mockResolvedValue({ start_date: "2026-11-23", end_date: "2026-11-29", time_zone: "UTC", accounts: [], complete: true, checked_at: "" });
    await expect(readScheduleRange({ ...auth, startDate: "2026-11-23", endDate: "2026-11-29", timeZone: "UTC" })).resolves.toMatchObject({ complete: true });
    mocks.scheduleRead.mockResolvedValue({ start_date: "2026-11-16", end_date: "2026-11-22", time_zone: "UTC", accounts: [] });
    await expect(readScheduleRange({ ...auth, startDate: "2026-11-23", endDate: "2026-11-29", timeZone: "UTC" })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("opens a private meeting only when the agent returns that exact meeting", async () => {
    mocks.private.mockResolvedValue({ event: { ...event, id: "b".repeat(64) }, detail: { attendees: [] } });
    await expect(readPrivateEventDetail({ ...auth, id: event.id, date: day.date, timeZone: day.timeZone })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("asks the same brief of the shared hub or the owner's own agent, and refuses an over-long or malformed answer", async () => {
    const facts = { date: day.date, time_zone: day.timeZone, meetings: [], overlaps: [], tasks: [], prep_sources: [] };
    mocks.custody.mockResolvedValue(false);
    mocks.scheduleRead.mockResolvedValue({ model_ran: true, items: [] });
    await readScheduleBrief({ ...auth, facts });
    expect(mocks.scheduleRead).toHaveBeenCalledWith("schedule/brief", facts, expect.anything());
    mocks.custody.mockResolvedValue(true);
    mocks.private.mockResolvedValue({ model_ran: true, items: [] });
    await readScheduleBrief({ ...auth, facts });
    expect(mocks.private).toHaveBeenCalledWith("calendar/schedule/brief", facts, expect.anything());
    const item = { kind: "overlap", headline: "x", detail: "" };
    mocks.private.mockResolvedValue({ model_ran: true, items: [item, item, item, item] });
    await expect(readScheduleBrief({ ...auth, facts })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
    mocks.private.mockResolvedValue({ model_ran: true, items: [{ kind: "invented", headline: "x" }] });
    await expect(readScheduleBrief({ ...auth, facts })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("names a meeting by its keyed id for a private agent and by its exact calendar and event for the shared hub", async () => {
    const current = { event: { ...event, id: "a".repeat(64) }, date: day.date, timeZone: day.timeZone, accountId: "default" };
    const earlier = { event: { ...event, id: "b".repeat(64) }, date: "2026-11-24", timeZone: day.timeZone, accountId: "default" };
    const reply = { has_notes: true, earlier_dates: [], developments: null, original: null };
    mocks.custody.mockResolvedValue(true);
    mocks.private.mockResolvedValue(reply);
    await readMeetingWorkspace({ ...auth, current, earlier: [earlier], known: [{ ref: "r", text: "Send invites" }] });
    const [path, body] = mocks.private.mock.calls.at(-1)!;
    expect(path).toBe("calendar/meetings/workspace");
    expect(body).toEqual({ id: current.event.id, date: day.date, time_zone: day.timeZone, earlier: [{ id: earlier.event.id, date: "2026-11-24" }], known: [{ ref: "r", text: "Send invites" }] });
    expect(JSON.stringify(body)).not.toContain("primary");

    mocks.custody.mockResolvedValue(false);
    mocks.scheduleRead.mockResolvedValue(reply);
    await expect(readMeetingWorkspace({ ...auth, current, earlier: [], known: [] })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
    await readMeetingWorkspace({ ...auth, current: { ...current, occurrenceId: "o".repeat(64), expectedGrant: "g".repeat(64) }, earlier: [earlier], known: [] });
    expect(mocks.scheduleRead.mock.calls.at(-1)![1]).toMatchObject({ account_id: "default", calendar_id: "primary", event_id: current.event.id, occurrence_id: "o".repeat(64), earlier: [{ event_id: earlier.event.id }] });
  });

  it("opens a private file only through the exact meeting and file the agent just checked", async () => {
    mocks.private.mockResolvedValue({ event: { id: "b".repeat(64) }, artifacts: [], availability: {}, discovery: null, complete: true });
    await expect(readPrivateMeetingFiles({ ...auth, id: "a".repeat(64), date: day.date, timeZone: day.timeZone })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
    mocks.private.mockResolvedValue({ url: "https://drive.google.com/file/d/x/view", format: "open" });
    await expect(privateMeetingFileLink({ ...auth, id: "a".repeat(64), date: day.date, timeZone: day.timeZone, artifactRef: "c".repeat(16), download: false })).resolves.toBe("https://drive.google.com/file/d/x/view");
    expect(mocks.private.mock.calls.at(-1)![1]).toEqual({ id: "a".repeat(64), date: day.date, time_zone: day.timeZone, artifact_ref: "c".repeat(16), download: false });
    mocks.private.mockResolvedValue({});
    await expect(privateMeetingFileLink({ ...auth, id: "a".repeat(64), date: day.date, timeZone: day.timeZone, artifactRef: "c".repeat(16), download: true })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });
});
