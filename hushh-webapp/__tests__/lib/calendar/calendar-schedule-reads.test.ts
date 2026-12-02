import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ private: vi.fn(), boardDay: vi.fn(), scheduleRead: vi.fn(), custody: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(), scheduleRead: mocks.scheduleRead }));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.private, GoogleCalendarService: { boardDay: mocks.boardDay },
}));

import { readPrivateEventDetail, readScheduleDay, readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";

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
});
