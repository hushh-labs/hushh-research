import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarInsightsService } from "@/lib/services/calendar-insights-service";
import { readCalendarActivity, readCalendarActivityCombined } from "@/lib/services/calendar-insights-activity-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), privateRead: vi.fn(), privateCustody: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: mocks.apiFetch } }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.privateCustody }));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.privateRead,
}));

const primary = "default";
const secondary = "a".repeat(32);
const signal = new AbortController().signal;
const params = {
  today: "2026-11-04", timeZone: "America/Los_Angeles", accountEmail: null,
  getIdToken: async () => { throw new Error("A private read cannot use a Hub token"); }, signal,
};
const page = (account_id: string) => ({ account_id, events: [], complete: true, memory_complete: true, next_offset: null });
const missingRoute = new GoogleCalendarError("Not Found", null, 404);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.privateCustody.mockResolvedValue(true);
});

describe("private Calendar Insights transport", () => {
  it.each([primary, secondary])("keeps the account and mode on the Calendar-only door", async accountId => {
    mocks.privateRead.mockResolvedValue(page(accountId));
    await expect(readCalendarActivity({ ...params, accountId, mode: "activity" })).resolves.toMatchObject({ account_id: accountId });
    await expect(readCalendarActivity({ ...params, accountId, mode: "history" })).resolves.toMatchObject({ account_id: accountId });
    for (const [index, mode] of ["activity", "archive"].entries()) {
      expect(mocks.privateRead).toHaveBeenNthCalledWith(index + 1, "calendar/insights", {
        date: params.today, time_zone: params.timeZone, mode, account_id: accountId, history_offset: 0,
      }, { signal });
    }
  });

  it("uses the original archive door if the named account still supports it", async () => {
    mocks.privateRead.mockRejectedValueOnce(missingRoute).mockResolvedValueOnce(page(secondary));
    await expect(readCalendarActivity({ ...params, accountId: secondary, mode: "history" })).resolves.toMatchObject({
      account_id: secondary, complete: true,
    });
    expect(mocks.privateRead).toHaveBeenLastCalledWith("calendar/meetings/library", expect.objectContaining({
      mode: "archive", account_id: secondary,
    }), { signal });
  });

  it("reads a DST-spanning Schedule range from an older agent without inventing history or write coverage", async () => {
    const range = {
      date: "2026-10-26", through: "2026-11-08", time_zone: params.timeZone,
      events: [
        { id: "meeting", title: "Calendar meeting", start: { dateTime: "2026-11-04T18:00:00Z" }, end: { dateTime: "2026-11-04T19:00:00Z" } },
        { id: "declined", title: "Declined meeting", self_response: "declined" },
      ],
    };
    mocks.privateRead.mockRejectedValueOnce(missingRoute)
      .mockRejectedValueOnce(new GoogleCalendarError("Files disabled", "calendar_meeting_files_not_enabled", 404))
      .mockResolvedValueOnce(range)
      .mockRejectedValueOnce(missingRoute)
      .mockRejectedValueOnce(new GoogleCalendarError("Invalid mode", "calendar_window_invalid", 422));

    const result = await readCalendarActivity({ ...params, accountId: secondary, mode: "activity" });
    expect(result).toMatchObject({ account_id: secondary, complete: false, schedule_only: true, memory_complete: false });
    expect(result.events.map(event => event.id)).toEqual(["meeting"]);
    expect(mocks.privateRead).toHaveBeenNthCalledWith(3, "calendar/schedule/today", {
      date: range.date, through: range.through, time_zone: params.timeZone, account_id: secondary,
    }, { signal });

    await expect(readCalendarActivity({ ...params, accountId: secondary, mode: "history" })).rejects.toMatchObject({
      reasonCode: "calendar_insights_update_required",
    });
    expect(mocks.privateRead).toHaveBeenCalledTimes(5);
  });

  it("refuses another account's response and leaves a denied grant alone", async () => {
    mocks.privateRead.mockResolvedValueOnce(page(primary))
      .mockRejectedValueOnce(new GoogleCalendarError("Access changed", "calendar_connection_changed", 409));
    await expect(readCalendarActivity({ ...params, accountId: secondary, mode: "activity" })).rejects.toThrow("incomplete");
    await expect(readCalendarActivity({ ...params, accountId: secondary, mode: "activity" })).rejects.toMatchObject({ status: 409 });
    expect(mocks.privateRead).toHaveBeenCalledTimes(2);
  });
});

describe("Hub Calendar combined activity", () => {
  const options = { ...params, accountId: primary, getIdToken: async () => "test" };
  const combined = { account_id: primary, activity: page(primary), archive: page(primary) };

  beforeEach(() => { mocks.privateCustody.mockResolvedValue(false); });

  it("hydrates both pages in one request without applying the file-library schema", async () => {
    mocks.apiFetch.mockResolvedValueOnce(Response.json(combined));
    await expect(readCalendarActivityCombined(options)).resolves.toEqual({
      activity: combined.activity, history: combined.archive,
    });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.apiFetch.mock.calls[0][1].body)).toMatchObject({ mode: "combined", account_id: primary });
  });

  it.each(["activity", "archive"])("rejects a mismatched %s account", async key => {
    mocks.apiFetch.mockResolvedValueOnce(Response.json({ ...combined, [key]: page(secondary) }));
    await expect(readCalendarActivityCombined(options)).rejects.toThrow("This calendar returned incomplete information");
  });

  it("still rejects an activity payload for a library request", async () => {
    mocks.apiFetch.mockResolvedValueOnce(Response.json(combined));
    await expect(CalendarInsightsService.read("meetings", { account_id: primary }, "test"))
      .rejects.toThrow("Meeting information was incomplete");
  });
});
