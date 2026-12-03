import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import type { CalendarBoardAccount, CalendarBoardDay } from "@/lib/services/google-calendar-service";

const mocks = vi.hoisted(() => ({ readPrivate: vi.fn() }));
vi.mock("@/lib/calendar/calendar-schedule-reads", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/calendar/calendar-schedule-reads")>(), readPrivateMeetingLibrary: mocks.readPrivate,
}));

import { clearRefusedMeetingFiles, useScheduleFiles } from "@/components/calendar/use-schedule-files";

const account = {
  account_id: "default", google_email: "owner@example.com", connection_status: "connected", status: "complete", free_windows: [], unreadable_calendars: [],
  events: [{ id: "one", account_id: "default", calendar_id: "primary", title: "Planning review", start: { dateTime: "2026-10-21T08:00:00Z" }, end: { dateTime: "2026-10-21T09:00:00Z" } }],
} as unknown as CalendarBoardAccount;
const board = { date: "2026-10-21", time_zone: "UTC", accounts: [account], complete: true } as unknown as CalendarBoardDay;
const files = (scopeKey: string, privateOwner = true) => renderHook(({ key }) => useScheduleFiles({
  enabled: true, userId: "owner", board, accounts: [account], date: "2026-10-21", zone: "UTC", scopeKey: key, privateOwner,
  now: Date.parse("2026-10-21T12:00:00Z"), getIdToken: async () => "token",
}), { initialProps: { key: scopeKey } });

describe("private meeting file checks", () => {
  beforeEach(() => { vi.clearAllMocks(); clearRefusedMeetingFiles(); });

  it("stops asking a private agent whose meeting-file doors are switched off", async () => {
    mocks.readPrivate.mockRejectedValue(new GoogleCalendarError("Not available", "calendar_meeting_files_not_enabled", 404));
    const view = files("day:1");
    await waitFor(() => expect(mocks.readPrivate).toHaveBeenCalledTimes(1));
    // The schedule refreshes every minute and after any change; the same refusal is not asked for again.
    for (const key of ["day:2", "day:3", "day:4"]) { view.rerender({ key }); await new Promise(resolve => setTimeout(resolve, 30)); }
    expect(mocks.readPrivate).toHaveBeenCalledTimes(1);
    expect(view.result.current(account.events[0]!)).toBeNull();
  });

  it("still looks again after any other failure, which may be temporary", async () => {
    mocks.readPrivate.mockRejectedValue(new GoogleCalendarError("Try later", "calendar_unavailable", 503));
    const view = files("day:1");
    await waitFor(() => expect(mocks.readPrivate).toHaveBeenCalledTimes(1));
    view.rerender({ key: "day:2" });
    await waitFor(() => expect(mocks.readPrivate).toHaveBeenCalledTimes(2));
  });

  it("is forgotten for a different owner session, so a later approval is noticed", async () => {
    mocks.readPrivate.mockRejectedValue(new GoogleCalendarError("Not available", "calendar_meeting_files_not_enabled", 404));
    const first = files("day:1");
    await waitFor(() => expect(mocks.readPrivate).toHaveBeenCalledTimes(1));
    first.unmount();
    clearRefusedMeetingFiles();
    files("day:1");
    await waitFor(() => expect(mocks.readPrivate).toHaveBeenCalledTimes(2));
  });
});
