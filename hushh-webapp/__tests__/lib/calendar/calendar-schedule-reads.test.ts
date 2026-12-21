import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ private: vi.fn(), boardDay: vi.fn(), scheduleRead: vi.fn(), custody: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(), scheduleRead: mocks.scheduleRead }));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.private, GoogleCalendarService: { boardDay: mocks.boardDay },
}));

import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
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
    const result = await readScheduleDay({ ...auth, ...day, accounts: [{ account_id: "default", google_email: "me@example.com", connected: true }] });
    expect(mocks.boardDay).not.toHaveBeenCalled();
    // The private day has the board's shape: one account, tagged events, its own free time as the shared free time.
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ account_id: "default", google_email: "me@example.com", status: "complete" });
    expect(result.accounts[0]!.events[0]).toMatchObject({ title: "Product sync", account_id: "default", account_email: "me@example.com" });
    expect(result.shared_free_windows).toEqual([{ start_at: "2026-11-25T06:30:00Z", end_at: "2026-11-25T09:30:00Z" }]);
    expect(result.conflicts).toEqual([]);
    const partial = await readScheduleDay({ ...auth, ...day, unsupportedAccountCount: 1 });
    expect(partial).toMatchObject({ complete: false, shared_free_windows: [], accounts: [{ free_windows: [] }] });
    // Nothing is sent to the primary's door that an older agent would refuse as an unknown field.
    expect(mocks.private.mock.calls.every(call => !("account_id" in (call[1] as object)))).toBe(true);
    expect(mocks.private.mock.calls.find(call => String(call[0]).endsWith("availability"))![1]).toMatchObject({ all_windows: true, duration_minutes: 15 });
  });

  describe("a private owner with several Calendar accounts", () => {
    const second = "ab".repeat(16), lapsed = "cd".repeat(16);
    const accounts = [
      { account_id: "default", google_email: "me@example.com", connected: true },
      { account_id: second, google_email: "work@example.com", connected: true },
    ];
    const window = (start: string, end: string) => ({ start_at: `2026-11-25T${start}:00Z`, end_at: `2026-11-25T${end}:00Z`, duration_minutes: 60 });
    const answer = (windows: Record<string, ReturnType<typeof window>[]>) => async (path: string, body: { account_id?: string }) => path.endsWith("today")
      ? { date: day.date, time_zone: day.timeZone, events: [{ ...event, id: (body.account_id ?? "default").padEnd(64, "0") }], calendars: [], unreadable_calendars: [] }
      : { date: day.date, time_zone: day.timeZone, windows: windows[body.account_id ?? "default"] ?? [], full_count: 1 };
    beforeEach(() => mocks.custody.mockResolvedValue(true));

    it("reads each account on its own login and shares only the time every account is free", async () => {
      mocks.private.mockImplementation(answer({ default: [window("06:00", "10:00")], [second]: [window("08:00", "12:00")] }));
      const result = await readScheduleDay({ ...auth, ...day, accounts });
      expect(result.accounts.map(account => [account.account_id, account.google_email, account.status])).toEqual([["default", "me@example.com", "complete"], [second, "work@example.com", "complete"]]);
      // Events are tagged with the account that read them, so one meeting is never shown under two names.
      expect(result.accounts.map(account => account.events[0]!.account_id)).toEqual(["default", second]);
      expect(result.shared_free_windows).toEqual([{ start_at: "2026-11-25T08:00:00.000Z", end_at: "2026-11-25T10:00:00.000Z" }]);
      expect(result.complete).toBe(true);
      // An authoritative read on both accounts proves the cross-account check completed.
      expect(result.conflicts_complete).toBe(true);
      expect(result.conflicts).toEqual([expect.objectContaining({ left: expect.objectContaining({ account_id: "default" }), right: expect.objectContaining({ account_id: second }) })]);
      const sent = mocks.private.mock.calls.map(call => (call[1] as { account_id?: string }).account_id);
      expect(sent).toEqual(expect.arrayContaining([second]));
      expect(sent.filter(id => id === second)).toHaveLength(2);
    });

    it("names the one account that could not be read and keeps the others on the board", async () => {
      const healthy = answer({ default: [window("06:00", "10:00")] });
      mocks.private.mockImplementation(async (path: string, body: { account_id?: string }) => {
        if (body.account_id === second) throw new GoogleCalendarError("Calendar is slow.", "calendar_timeout", 503);
        return healthy(path, body);
      });
      const result = await readScheduleDay({ ...auth, ...day, accounts });
      expect(result.accounts[0]).toMatchObject({ account_id: "default", status: "complete" });
      expect(result.accounts[0]!.events).toHaveLength(1);
      expect(result.accounts[1]).toMatchObject({ account_id: second, status: "incomplete", reason_code: "calendar_timeout", error: "work@example.com could not be checked." });
      // Free time is never reported while one account is unknown.
      expect(result).toMatchObject({ complete: false, shared_free_windows: [] });
      expect(result.accounts.every(account => account.free_windows.length === 0)).toBe(true);
    });

    it("does not read a signed-out account, and asks to sign in again instead of calling it empty", async () => {
      mocks.private.mockImplementation(answer({ default: [window("06:00", "10:00")] }));
      const result = await readScheduleDay({ ...auth, ...day, accounts: [...accounts.slice(0, 1), { account_id: lapsed, google_email: "old@example.com", connected: false }] });
      expect(result.accounts[1]).toMatchObject({ account_id: lapsed, status: "needs_reauth", error: "old@example.com needs you to sign in again." });
      expect(mocks.private.mock.calls.some(call => (call[1] as { account_id?: string }).account_id === lapsed)).toBe(false);
      expect(result.complete).toBe(false);
    });

    it("still fails the read when no account can be read, as the single account always did", async () => {
      mocks.private.mockRejectedValue(new GoogleCalendarError("Calendar is slow.", "calendar_timeout", 503));
      await expect(readScheduleDay({ ...auth, ...day, accounts })).rejects.toMatchObject({ reasonCode: "calendar_timeout" });
      await expect(readScheduleRange({ ...auth, startDate: "2026-11-23", endDate: "2026-11-29", timeZone: "UTC", accounts })).rejects.toMatchObject({ reasonCode: "calendar_timeout" });
    });

    it("reads at most three accounts and says the rest were not checked", async () => {
      mocks.private.mockImplementation(answer({ default: [window("06:00", "10:00")] }));
      const four = Array.from({ length: 4 }, (_, index) => ({ account_id: index ? String(index).padStart(32, "0") : "default", google_email: `a${index}@example.com`, connected: true }));
      const result = await readScheduleDay({ ...auth, ...day, accounts: four });
      expect(result.accounts).toHaveLength(3);
      expect(result).toMatchObject({ complete: false, over_limit: true, reason_code: "account_cap_exceeded", shared_free_windows: [] });
    });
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
    await readMeetingWorkspace({ ...auth, current: { ...current, accountId: "work" }, earlier: [], known: [] });
    expect(mocks.private.mock.calls.at(-1)![1]).toMatchObject({ account_id: "work", id: current.event.id });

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
    await expect(privateMeetingFileLink({ ...auth, accountId: "work", id: "a".repeat(64), date: day.date, timeZone: day.timeZone, artifactRef: "c".repeat(16), download: false })).resolves.toBe("https://drive.google.com/file/d/x/view");
    expect(mocks.private.mock.calls.at(-1)![1]).toEqual({ account_id: "work", id: "a".repeat(64), date: day.date, time_zone: day.timeZone, artifact_ref: "c".repeat(16), download: false });
    mocks.private.mockResolvedValue({});
    await expect(privateMeetingFileLink({ ...auth, id: "a".repeat(64), date: day.date, timeZone: day.timeZone, artifactRef: "c".repeat(16), download: true })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });
});
