import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  readPrivateMeetingLibrary: vi.fn(),
  readScheduleRange: vi.fn(),
  readPrivateEventDetail: vi.fn(),
  readInvitations: vi.fn(),
  readInvitationHolds: vi.fn(),
  readInvitationCheck: vi.fn(),
  readInvitationDayView: vi.fn(),
  pathname: "/profile/google/return",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/calendar/calendar-schedule-reads", async importOriginal => {
  const orig = await importOriginal<typeof import("@/lib/calendar/calendar-schedule-reads")>();
  return {
    ...orig,
    readPrivateMeetingLibrary: mocks.readPrivateMeetingLibrary,
    readScheduleRange: mocks.readScheduleRange,
    readPrivateEventDetail: mocks.readPrivateEventDetail,
  };
});

vi.mock("@/lib/calendar/calendar-invitation-reads", async importOriginal => {
  const orig = await importOriginal<typeof import("@/lib/calendar/calendar-invitation-reads")>();
  return {
    ...orig,
    readInvitations: mocks.readInvitations,
    readInvitationHolds: mocks.readInvitationHolds,
    readInvitationCheck: mocks.readInvitationCheck,
    readInvitationDayView: mocks.readInvitationDayView,
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: null, loading: false }),
}));

vi.mock("@/components/auth/phone-mandate-guard", () => ({
  PhoneMandateGuard: () => <div data-testid="phone-mandate-guard" />,
}));

vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: () => <div data-testid="vault-lock-guard" />,
}));

vi.mock("@/components/observability/location-funnel-observer", () => ({
  LocationFunnelObserver: () => null,
  LocationVaultUnlockedObserver: () => null,
}));

vi.mock("@/lib/referral/use-redeem-referral-attribution", () => ({
  useRedeemReferralAttribution: () => {},
}));

vi.mock("@/components/consent/scope-commerce-hosted-return", () => ({
  ScopeCommerceHostedReturn: () => null,
}));

import { FILE_INDEX_DAYS, useMeetingFileIndex } from "@/components/calendar/use-meeting-file-index";
import { CalendarMeetingInspector } from "@/components/calendar/calendar-meeting-inspector";
import { CalendarInvitationsBoard } from "@/components/calendar/calendar-invitations-board";
import { OneAuthGate } from "@/app/one/one-auth-gate";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ROUTES } from "@/lib/navigation/routes";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { CacheService } from "@/lib/services/cache-service";

describe("Calendar Milestone 2 regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
    mocks.pathname = ROUTES.PROFILE_GOOGLE_OAUTH_RETURN;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("collapses useMeetingFileIndex into one bounded cached summary request per account", async () => {
    mocks.readPrivateMeetingLibrary.mockResolvedValue({
      meetings: [{ id: "e1", ids: ["e1"], occurrence_id: "occ1", file_state: "available", artifact_kinds: ["notes"], availability: { notes: "available" }, discovery: "checked" }],
      complete: true,
      next_cursor: null,
      limitations: [],
      meeting_file_access: "ready",
      date: "2026-10-14",
      time_zone: "UTC",
    });

    const props = {
      enabled: true,
      privateOwner: true,
      userId: "owner-1",
      accountIds: ["default"],
      today: "2026-10-14",
      zone: "UTC",
      getIdToken: async () => "token",
    };

    const first = renderHook(() => useMeetingFileIndex(props));
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    expect(mocks.readPrivateMeetingLibrary).toHaveBeenCalledTimes(1);
    expect(mocks.readPrivateMeetingLibrary).toHaveBeenCalledWith(
      expect.objectContaining({ date: "2026-10-14", days: FILE_INDEX_DAYS }),
    );
    first.unmount();

    // Remounting within TTL reuses fresh cached index with zero additional network calls.
    const second = renderHook(() => useMeetingFileIndex(props));
    await waitFor(() => expect(second.result.current.state).toBe("ready"));
    expect(mocks.readPrivateMeetingLibrary).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it.each([503, 403])("preserves verified pages only for a transient continuation failure (%i)", async status => {
    mocks.readPrivateMeetingLibrary.mockResolvedValueOnce({
      meetings: [{ id: "e1", ids: ["e1"], artifact_kinds: ["notes"] }],
      complete: false, next_cursor: "more", meeting_file_access: "ready",
    }).mockRejectedValueOnce(new GoogleCalendarError("Unavailable", null, status));
    const props = { enabled: true, privateOwner: true, userId: "owner-1", accountIds: ["default"],
      today: "2026-10-14", zone: "UTC", getIdToken: async () => "token" };
    const first = renderHook(() => useMeetingFileIndex(props));
    await waitFor(() => expect(mocks.readPrivateMeetingLibrary).toHaveBeenCalledTimes(2));
    expect(first.result.current.files.size).toBe(status === 503 ? 1 : 0);
    first.unmount();
    mocks.readPrivateMeetingLibrary.mockResolvedValueOnce({
      meetings: [], complete: true, next_cursor: null, meeting_file_access: "ready",
    });
    const second = renderHook(() => useMeetingFileIndex(props));
    await waitFor(() => expect(second.result.current.state).toBe("ready"));
    expect(mocks.readPrivateMeetingLibrary).toHaveBeenCalledTimes(3);
    second.unmount();
  });

  it("uses the heading's local meeting date for Team sync, including across a year boundary", () => {
    const event = {
      title: "Year-end standup", id: "standup",
      start: { dateTime: "2030-12-31T21:00:00Z" }, end: { dateTime: "2030-12-31T21:30:00Z" },
    };
    const inspect = (zone: string) => (
      <Dialog open>
        <DialogContent>
          <CalendarMeetingInspector event={event} zone={zone} now={Date.parse("2030-12-31T20:00:00Z")}
            userId="owner-1" account={undefined} board={null} getIdToken={async () => "token"}
            disabled={false} onClose={vi.fn()} />
        </DialogContent>
      </Dialog>
    );
    const view = render(inspect("UTC"));
    const day = () => screen.getByRole("dialog").querySelector("[data-meeting-day]");
    expect(screen.getByText(/December 31/)).toBeVisible();
    expect(day()).toHaveAttribute("data-meeting-day", "31");
    expect(day()?.childElementCount).toBe(2);
    view.rerender(inspect("Asia/Kolkata"));
    expect(screen.getByText(/January 1/)).toBeVisible();
    expect(day()).toHaveAttribute("data-meeting-day", "1");
    expect(day()?.childElementCount).toBe(1);
    expect(mocks.readScheduleRange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("does not trigger redundant schedule/today range fetch purely on opening CalendarMeetingInspector", async () => {
    const recurringEvent = {
      id: "evt-rec-1",
      calendar_id: "primary",
      account_id: "default",
      account_email: "me@example.test",
      title: "Weekly standup",
      recurring_event_id: "series-1",
      start: { dateTime: "2030-10-14T10:00:00Z" },
      end: { dateTime: "2030-10-14T10:30:00Z" },
      attendees: [{ email: "me@example.test", response_status: "accepted" }],
      conference_url: "https://meet.google.com/abc-defg-hij",
      description: "Weekly notes",
    };

    const view = render(
      <Dialog open>
        <DialogContent>
          <CalendarMeetingInspector
            userId="owner-1"
            event={recurringEvent}
            account={{ account_id: "default", google_email: "me@example.test", connection_status: "connected", status: "complete", events: [recurringEvent], free_windows: [], unreadable_calendars: [] }}
            zone="UTC"
            now={Date.parse("2030-10-14T09:00:00Z")}
            board={null}
            range={null}
            getIdToken={async () => "token"}
            disabled={false}
            onClose={vi.fn()}
          />
        </DialogContent>
      </Dialog>,
    );

    await act(async () => { await Promise.resolve(); });
    expect(mocks.readScheduleRange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("deduplicates invitations/decision checks, passes AbortSignal, and shows Accept loading cue", async () => {
    const now = Date.parse("2030-10-14T09:00:00Z");
    const invite = {
      id: "a".repeat(64),
      calendar_id: "primary",
      title: "Architecture sync",
      start: { dateTime: "2030-10-14T11:00:00Z" },
      end: { dateTime: "2030-10-14T11:30:00Z" },
      response_status: "needsAction" as const,
      can_respond: true,
      conflicts: [],
      organizer: { email: "maya@example.test", displayName: "Maya" },
    };
    mocks.readInvitations.mockResolvedValue({
      events: [invite],
      custody: "private",
      account_email: "me@example.test",
      pending_count: 1,
      unreadable_calendars: [],
      complete: true,
      time_zone: "UTC",
      start_at: "2030-10-14T00:00:00.000Z",
      end_at: "2030-12-13T00:00:00.000Z",
    });
    mocks.readInvitationHolds.mockResolvedValue({ open: new Map(), offersEnabled: false });

    let capturedSignal: AbortSignal | undefined;
    let resolveCheck!: (value: unknown) => void;
    mocks.readInvitationCheck.mockImplementation(({ signal }) => {
      capturedSignal = signal;
      return new Promise(resolve => { resolveCheck = resolve; });
    });

    const view = render(
      <CalendarInvitationsBoard
        userId="owner-1"
        accountId="default"
        accountEmail="me@example.test"
        zone="UTC"
        now={now}
        sharedDate="2030-10-14"
        getIdToken={async () => "token"}
        onConnect={vi.fn()}
        onSchedule={vi.fn()}
      />,
    );

    const acceptBtn = await screen.findByRole("button", { name: "Accept" });
    expect(acceptBtn).toBeDisabled();
    expect(acceptBtn).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("invitation-accept-loading")).toBeInTheDocument();
    // CalendarInvitationsBoard triggers readInvitationCheck inside a passive useEffect
    // after awaiting getIdToken(), which can run on the next macrotask after DOM commit
    // when React Scheduler yields under parallel worker load.
    await waitFor(() => {
      expect(mocks.readInvitationCheck).toHaveBeenCalledTimes(1);
    });
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    // Unmounting aborts the in-flight invitation decision request.
    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    resolveCheck({ state: "free", complete: true, clashes: [], calendars: [], unchecked: [], openings: [] });
  });

  it("exempts PROFILE_GOOGLE_OAUTH_RETURN from SignedInGate and PhoneMandateGuard in OneAuthGate", () => {
    mocks.pathname = ROUTES.PROFILE_GOOGLE_OAUTH_RETURN;
    render(
      <OneAuthGate>
        <div data-testid="oauth-callback-child">OAuth callback ready</div>
      </OneAuthGate>,
    );
    expect(screen.getByTestId("oauth-callback-child")).toBeInTheDocument();
    expect(screen.queryByTestId("phone-mandate-guard")).toBeNull();
    expect(screen.queryByTestId("vault-lock-guard")).toBeNull();
  });
});
