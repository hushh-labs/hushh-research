import { CacheService } from "@/lib/services/cache-service";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/google-calendar-service", () => ({
  GoogleCalendarService: { executeProposal: vi.fn() },
}));
vi.mock("@/lib/services/private-google-connections", () => ({
  readPrivateCalendarReplyStatus: vi.fn(),
}));

vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  calendarTodoInput: vi.fn(),
  createTodo: vi.fn(),
}));

import { calendarFailureText, runCalendarDirective } from "@/lib/agent/calendar-directive-runtime";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { readPrivateCalendarReplyStatus } from "@/lib/services/private-google-connections";
import {
  calendarTodoInput,
  createTodo,
} from "@/lib/services/todo-list-pkm-service";

const directive = {
  kind: "action" as const,
  payload: {
    type: "calendar.execute_proposal",
    proposalId: "gcal_example", action: "create", title: "Planning",
    startAt: "2026-12-02T16:00:00Z", endAt: "2026-12-02T16:30:00Z",
    timeZone: "Asia/Kolkata", attendees: ["person@example.com"], sendUpdates: true,
    accountId: "account-b", calendarId: "primary", conflicts: [], expiresAt: "2099-12-02T16:00:00Z",
  },
};

describe("runCalendarDirective", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
  });

  it("executes only the proposal id from an explicit calendar confirmation", async () => {
    vi.mocked(GoogleCalendarService.executeProposal).mockResolvedValue({
      action: "create",
      event: { id: "event-1", title: "Planning" },
    });

    const result = await runCalendarDirective(directive, "HCT:test", "user-1");

    expect(GoogleCalendarService.executeProposal).toHaveBeenCalledWith({
      vaultOwnerToken: "HCT:test",
      userId: "user-1",
      proposalId: "gcal_example",
      accountId: "account-b",
    });
    expect(CacheService.getInstance().get(calendarRefreshKey("user-1"))).toEqual(expect.any(Number));
    expect(createTodo).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      delegate_agent_id: "agent_calendar",
      status: "completed",
      detail: "Scheduled Planning.",
    });
  });

  it("creates an encrypted automatic item only after Calendar confirms a booking", async () => {
    vi.mocked(GoogleCalendarService.executeProposal).mockResolvedValue({
      action: "create",
      event: {
        id: "event-1",
        title: "Planning",
        start: { dateTime: "2026-10-08T20:30:00+05:30" },
        conference_url: "https://meet.google.com/abc-defg-hij",
      },
    });
    vi.mocked(calendarTodoInput).mockReturnValue({
      id: "calendar_event-1",
      title: "Planning",
      type: "automatic",
      source: "calendar",
      sourceId: "event-1",
      date: "2026-10-08",
      time: "20:30",
      link: "https://meet.google.com/abc-defg-hij",
    });
    vi.mocked(createTodo).mockResolvedValue({
      task: {} as never,
      result: { success: true, saveState: "saved", fullBlob: {} },
    });

    const result = await runCalendarDirective(
      directive,
      "HCT:test",
      "user-1",
      "vault-key",
    );

    expect(calendarTodoInput).toHaveBeenCalledWith({
      id: "event-1",
      title: "Planning",
      start: { dateTime: "2026-10-08T20:30:00+05:30" },
      conference_url: "https://meet.google.com/abc-defg-hij",
    });
    expect(createTodo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "calendar_event-1",
        source: "calendar",
        sourceId: "event-1",
      }),
      {
        userId: "user-1",
        vaultKey: "vault-key",
        vaultOwnerToken: "HCT:test",
      },
    );
    expect(result.detail).toBe(
      "Scheduled Planning with a Google Meet link. It is ready in the Calendar invite. It is also in your To-do list.",
    );
    // Linking the To-do never goes back to Google, so guests hear about the booking once.
    expect(GoogleCalendarService.executeProposal).toHaveBeenCalledOnce();
  });

  it.each([
    { conference_url: "https://meet.google.com/fake" },
    { conference_url: "https://meet.google.com.example.org/abc-defg-hij" },
    { conference_url: "https://meet.google.com/abc-defg-hij", conference_status: "pending" },
  ])("does not announce or copy an unverified conference $conference_url", async (conference) => {
    vi.mocked(GoogleCalendarService.executeProposal).mockResolvedValue({
      action: "create",
      event: { id: "event-1", title: "Planning", ...conference },
    });
    vi.mocked(calendarTodoInput).mockReturnValueOnce(null);
    const result = await runCalendarDirective(directive, "HCT:test", "user-1", "vault-key");
    expect(result.detail).toBe("Scheduled Planning.");
    expect(calendarTodoInput).toHaveBeenCalledWith(
      expect.objectContaining({ conference_url: null, conferenceUrl: null }),
    );
  });

  it("reports the Meet link only after Calendar returns it", async () => {
    vi.mocked(GoogleCalendarService.executeProposal).mockResolvedValue({
      action: "create",
      event: {
        id: "event-1",
        title: "Planning",
        conference_url: "https://meet.google.com/abc-defg-hij",
      },
    });

    const result = await runCalendarDirective(directive, "HCT:test", "user-1");

    expect(result.detail).toBe(
      "Scheduled Planning with a Google Meet link. It is ready in the Calendar invite.",
    );
  });

  it("does not publish a refresh or success when execution fails", async () => {
    vi.mocked(GoogleCalendarService.executeProposal).mockRejectedValueOnce(new Error("conflict"));
    await expect(runCalendarDirective(directive, "HCT:test", "user-1")).rejects.toThrow("conflict");
    expect(CacheService.getInstance().get(calendarRefreshKey("user-1"))).toBeNull();
  });

  it.each(["title", "startAt", "endAt", "timeZone", "attendees", "sendUpdates", "accountId", "calendarId", "expiresAt"])("never executes a review missing %s", async field => {
    const payload: Record<string, unknown> = { ...directive.payload };
    delete payload[field];
    await expect(runCalendarDirective({ ...directive, payload }, "HCT:test", "user-1")).rejects.toThrow("review is incomplete");
    expect(GoogleCalendarService.executeProposal).not.toHaveBeenCalled();
  });

  it.each([{ expiresAt: "2020-01-01T00:00:00Z" }, { conflicts: [null] }, { action: "cancel" }, { calendarId: "other-calendar" }])("does not execute an expired or invalid review %s", async change => {
    await expect(runCalendarDirective({ ...directive, payload: { ...directive.payload, ...change } }, "HCT:test", "user-1")).rejects.toThrow(/review/);
    expect(GoogleCalendarService.executeProposal).not.toHaveBeenCalled();
  });

  it.each([{ locationCleared: undefined }, { locationCleared: false }, { descriptionCleared: false }, { attendeesRemoved: undefined }, { attendeesAdded: undefined }])("requires every explicit removal warning before rescheduling %s", async change => {
    const payload = { ...directive.payload, action: "reschedule", eventId: "evt-1", attendees: [],
      attendeesAdded: [], attendeesRemoved: ["person@example.com"], location: "", description: "",
      locationCleared: true, descriptionCleared: true, ...change };
    await expect(runCalendarDirective({ ...directive, payload }, "HCT:test", "user-1")).rejects.toThrow("incomplete");
    expect(GoogleCalendarService.executeProposal).not.toHaveBeenCalled();
  });

  it("recovers the linked outcome without repeating either effect after losing the response", async () => {
    vi.mocked(GoogleCalendarService.executeProposal).mockRejectedValueOnce(new Error("response lost"));
    vi.mocked(readPrivateCalendarReplyStatus).mockResolvedValueOnce({ calendar: "created", gmail: "outcome_unknown" });
    const linked = { ...directive, payload: { ...directive.payload, gmailReply: { to: ["p@example.com"], subject: "Re: Call", body: "Booked." } } };
    const result = await runCalendarDirective(linked, "HCT:test", "user-1");
    expect(result.detail).toContain("Scheduled the event.");
    expect(result.detail).toContain("Gmail delivery could not be confirmed.");
    expect(GoogleCalendarService.executeProposal).toHaveBeenCalledOnce();
    expect(readPrivateCalendarReplyStatus).toHaveBeenCalledExactlyOnceWith("gcal_example");
  });

  it("rejects directives that are not a server-persisted calendar proposal", async () => {
    await expect(
      runCalendarDirective(
        { kind: "action", payload: { type: "calendar.create" } },
        "HCT:test",
        "user-1",
      ),
    ).rejects.toThrow("Calendar review is incomplete");
    expect(GoogleCalendarService.executeProposal).not.toHaveBeenCalled();
  });
});

describe("calendarFailureText (R207-12: Add to Calendar names its cause)", () => {
  it.each([
    [new GoogleCalendarError("Google Calendar request could not be completed", "calendar_unavailable", 502), /didn.t confirm/i],
    [new GoogleCalendarError("Google connection needs reauthorization", null, 401), /reconnect/i],
    [new GoogleCalendarError("Google Calendar permission is insufficient", "calendar_permission_required", 403), /permission/i],
    [new GoogleCalendarError("Google Calendar is rate limited", "calendar_rate_limited", 429), /busy/i],
    [new GoogleCalendarError("Calendar proposal expired, was already used, or needs a new review", null, 409), /prepare/i],
    [new TypeError("Load failed"), /connection/i],
    [new Error("AGENT_PRIVATE_RUNTIME_REQUIRED"), /your agent didn.t confirm/i],
    [new Error("BINDING_UNAVAILABLE:STATUS_503"), /your agent didn.t confirm/i],
  ])("explains %s in plain words without codes", (error, cause) => {
    const text = calendarFailureText(error);
    expect(text).toMatch(cause);
    expect(text).not.toMatch(/calendar_[a-z_]+|\b(401|403|409|429|502)\b|Load failed|[A-Z]+_[A-Z]+/);
  });

  it("keeps a plain cause the app itself wrote", () => {
    expect(calendarFailureText(new Error("The conversation changed before scheduling."))).toBe(
      "The conversation changed before scheduling.",
    );
  });
});
