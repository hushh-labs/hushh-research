import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  loadTodos: vi.fn(),
  updateMail: vi.fn(),
  applyMailReply: vi.fn(),
  claimReminder: vi.fn(),
  mailAccount: vi.fn(),
  mailCheck: vi.fn(),
  getRoutingStatus: vi.fn(),
  privateMailAccounts: vi.fn(),
  readCalendarActivity: vi.fn(),
  readCalendarActivityCombined: vi.fn(),
}));

vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  TODO_LIST_PKM_DOMAIN: "one_todos",
  TodoListPkmService: {
    load: mocks.loadTodos,
    updateMail: mocks.updateMail,
    applyMailReply: mocks.applyMailReply,
    claimReminder: mocks.claimReminder,
  },
}));

vi.mock("@/lib/services/mail-followups-service", () => ({
  MailFollowupsService: {
    account: mocks.mailAccount,
    check: mocks.mailCheck,
  },
}));

vi.mock("@/lib/services/private-google-connections", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/services/private-google-connections")>();
  return {
    ...original,
    privateMailAccounts: mocks.privateMailAccounts,
  };
});

vi.mock("@/lib/services/calendar-insights-activity-service", () => ({
  readCalendarActivity: mocks.readCalendarActivity,
  readCalendarActivityCombined: mocks.readCalendarActivityCombined,
  changeCalendarActivity: vi.fn(),
  saveCalendarOutcome: vi.fn(),
}));

import {
  MailFollowupsSessionWatch,
  resetMailFollowupsWatchStateForTest,
} from "@/components/gmail/mail-followups-session-watch";
import {
  normalizeConnectorCardProvider,
  pruneSupersededConnectorSurfaces,
} from "@/components/agent/agent-chat-workspace";
import {
  activityPageKey,
  readActivityPage,
  readActivityPair,
} from "@/lib/calendar/calendar-warm-reads";
import { ApiService } from "@/lib/services/api-service";
import { CacheService } from "@/lib/services/cache-service";
import { publishPkmDomainChange } from "@/lib/pkm/pkm-domain-change-events";

describe("Calendar Milestone 1 regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
    resetMailFollowupsWatchStateForTest();
    ApiService.resetWakePodCacheForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
  });

  it("suppresses self-originated PKM writes in MailFollowupsSessionWatch so check does not loop", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/one/tasks");

    const task = {
      id: "task-1",
      title: "Lease copy",
      status: "pending",
      sourceAgent: "gmail",
      revision: 1,
      mailFollowup: {
        account: "acct-1",
        connection: "conn-1",
        source_kind: "mail_thread",
        key: "k".repeat(64),
        thread: "ms1.thread12345678901234567890",
        source: "ms1.source12345678901234567890",
        title: "Lease copy",
        participant: "Alex",
        debtor: "alex@example.test",
        waiting_on: "participant",
        fulfilment: "Signed lease",
        quote: "Will send",
        document: "lease",
        promised_wording: null,
        watching: true,
      },
    };

    mocks.loadTodos.mockResolvedValue({ tasks: [task] });
    mocks.getRoutingStatus.mockResolvedValue({ hostingMode: "hussh_pods" });
    vi.spyOn(ApiService, "getPersonalAgentStatusForRouting").mockImplementation(mocks.getRoutingStatus);
    mocks.privateMailAccounts.mockResolvedValue([
      { accountId: "acct-1", credentialId: "conn-1", capabilities: { read: true } },
    ]);
    mocks.mailAccount.mockResolvedValue({ account: "acct-1", connection: "conn-1", address: "owner@example.test" });
    mocks.mailCheck.mockResolvedValue({ source: null, filename: null, due: { due: "2026-12-30", source: "ms1.later12345678901234567890" } });
    mocks.updateMail.mockImplementation(async () => {
      publishPkmDomainChange({ userId: "owner-1", domain: "one_todos" });
      return { success: true };
    });

    const view = render(
      <MailFollowupsSessionWatch session={{ userId: "owner-1", vaultKey: "vk", vaultOwnerToken: "vt" }} />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(mocks.mailCheck).toHaveBeenCalledTimes(1);
    expect(mocks.updateMail).toHaveBeenCalledTimes(1);

    // Even after advancing past debounce, the self-originated PKM event must not re-trigger mailCheck.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.mailCheck).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("never triggers background Gmail follow-up network checks on Calendar routes", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/one/calendar");

    const task = {
      id: "task-2",
      title: "Invoice",
      status: "pending",
      sourceAgent: "gmail",
      revision: 1,
      mailFollowup: {
        account: "acct-1",
        connection: "conn-1",
        watching: true,
      },
    };
    mocks.loadTodos.mockResolvedValue({ tasks: [task] });
    const routingSpy = vi.spyOn(ApiService, "getPersonalAgentStatusForRouting");

    const view = render(
      <MailFollowupsSessionWatch session={{ userId: "owner-1", vaultKey: "vk", vaultOwnerToken: "vt" }} />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(routingSpy).not.toHaveBeenCalled();
    expect(mocks.mailCheck).not.toHaveBeenCalled();
    view.unmount();
  });

  it("normalizes connector provider aliases and deduplicates workspace_connector_setup against connector_status", () => {
    expect(normalizeConnectorCardProvider("google_calendar")).toBe("calendar");
    expect(normalizeConnectorCardProvider("google_mail")).toBe("gmail");
    expect(normalizeConnectorCardProvider("google_drive")).toBe("drive");
    expect(normalizeConnectorCardProvider("google_contacts")).toBe("contacts");

    const messages = [
      {
        id: "m1",
        role: "assistant" as const,
        text: "Connect your calendar",
        timestamp: "10:00 AM",
        status: "done" as const,
        structuredExperiences: [
          {
            id: "exp-setup",
            experience: {
              type: "one.workspace_connector_setup.v1",
              provider: "calendar",
              status: "connect_required",
            },
          },
          {
            id: "exp-a2ui",
            experience: {
              type: "one.a2ui_surface.v1",
              surfaceId: "surf-cal-1",
              surface: {
                dataModel: {
                  surfaceKind: "connector_status",
                  provider: "google_calendar",
                  status: "disconnected",
                },
              },
            },
          },
        ],
      },
    ] as never;

    const pruned = pruneSupersededConnectorSurfaces(messages);
    expect(pruned[0]?.structuredExperiences).toHaveLength(1);
    expect(pruned[0]?.structuredExperiences?.[0]?.id).toBe("exp-a2ui");
  });

  it("reuses fresh CacheService entries in readActivityPage and uses one combined call in readActivityPair", async () => {
    const page = {
      account_id: "default",
      events: [],
      complete: true,
      memory_complete: true,
      next_offset: null,
    };
    mocks.readCalendarActivity.mockResolvedValue(page);
    mocks.readCalendarActivityCombined.mockResolvedValue({ activity: page, history: page });

    const key = activityPageKey({
      userId: "owner-1",
      accountId: "default",
      mode: "activity",
      today: "2026-10-14",
      zone: "UTC",
      ownerGeneration: 1,
      epoch: 1,
      grant: [1, "subj"],
    });
    const historyKey = activityPageKey({
      userId: "owner-1",
      accountId: "default",
      mode: "history",
      today: "2026-10-14",
      zone: "UTC",
      ownerGeneration: 1,
      epoch: 1,
      grant: [1, "subj"],
    });

    const signal = new AbortController().signal;
    await readActivityPair({
      activityKey: key,
      historyKey,
      accountId: "default",
      accountEmail: "me@example.test",
      today: "2026-10-14",
      zone: "UTC",
      getIdToken: async () => "token",
      signal,
    });
    expect(mocks.readCalendarActivityCombined).toHaveBeenCalledTimes(1);
    expect(mocks.readCalendarActivity).not.toHaveBeenCalled();

    // Second call within TTL must hit fresh cache with zero network requests.
    await readActivityPage({
      key,
      accountId: "default",
      accountEmail: "me@example.test",
      today: "2026-10-14",
      zone: "UTC",
      mode: "activity",
      getIdToken: async () => "token",
      signal,
    });
    await readActivityPair({
      activityKey: key,
      historyKey,
      accountId: "default",
      accountEmail: "me@example.test",
      today: "2026-10-14",
      zone: "UTC",
      getIdToken: async () => "token",
      signal,
    });
    expect(mocks.readCalendarActivityCombined).toHaveBeenCalledTimes(1);
    expect(mocks.readCalendarActivity).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent ApiService.wakePod calls and caches within cooldown", async () => {
    vi.spyOn(ApiService, "getFirebaseToken").mockResolvedValue("fb-token");
    const fetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(JSON.stringify({ state: "awake", etaMs: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const [a, b, c] = await Promise.all([
      ApiService.wakePod(),
      ApiService.wakePod(),
      ApiService.wakePod(),
    ]);
    expect(a.state).toBe("awake");
    expect(b.state).toBe("awake");
    expect(c.state).toBe("awake");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Subsequent call inside cooldown also reuses cached answer.
    await ApiService.wakePod();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("prevents CalendarInvitationsBoard from poisoning a >60-day resourceKey with old-window data", async () => {
    const invReads = await import("@/lib/calendar/calendar-invitation-reads");
    const { invitationBoardKey, invitationWindow } = await import("@/lib/calendar/calendar-warm-reads");
    const { CalendarInvitationsBoard } = await import("@/components/calendar/calendar-invitations-board");

    const now = Date.parse("2030-10-14T09:00:00Z");
    const today = "2030-10-14";
    const farDay = "2031-02-15"; // > 60 days ahead
    const oldWin = invitationWindow(today, today, "UTC");
    const farWin = invitationWindow(today, farDay, "UTC");
    expect(farWin.startAt).not.toBe(oldWin.startAt);

    let resolveFar!: (value: unknown) => void;
    const readInvSpy = vi.spyOn(invReads, "readInvitations")
      .mockResolvedValueOnce({
        events: [{
          id: "old-invite",
          calendar_id: "primary",
          title: "Old window event",
          start: { dateTime: "2030-10-14T10:00:00Z" },
          end: { dateTime: "2030-10-14T10:30:00Z" },
          response_status: "needsAction",
          can_respond: true,
          conflicts: [],
          organizer: { email: "org@example.test", displayName: "Org" },
        }],
        custody: "private",
        account_email: "me@example.test",
        pending_count: 1,
        unreadable_calendars: [],
        complete: true,
        time_zone: "UTC",
        start_at: oldWin.startAt,
        end_at: oldWin.endAt,
      } as never)
      .mockImplementationOnce(() => new Promise(resolve => { resolveFar = resolve; }) as never);
    vi.spyOn(invReads, "readInvitationHolds").mockResolvedValue({ open: new Map(), offersEnabled: false });
    vi.spyOn(invReads, "readInvitationCheck").mockResolvedValue({
      state: "free", complete: true, clashes: [], calendars: [], unchecked: [], openings: [],
    });

    const view = render(
      <CalendarInvitationsBoard
        userId="owner-1"
        accountId="default"
        accountEmail="me@example.test"
        zone="UTC"
        now={now}
        sharedDate={today}
        getIdToken={async () => "token"}
        onConnect={vi.fn()}
        onSchedule={vi.fn()}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(readInvSpy).toHaveBeenCalledTimes(1);

    // Jump >60 days ahead while the new window request is still pending.
    view.rerender(
      <CalendarInvitationsBoard
        userId="owner-1"
        accountId="default"
        accountEmail="me@example.test"
        zone="UTC"
        now={now}
        sharedDate={farDay}
        getIdToken={async () => "token"}
        onConnect={vi.fn()}
        onSchedule={vi.fn()}
      />,
    );
    await act(async () => { await Promise.resolve(); });

    const farKey = invitationBoardKey("owner-1", {
      accountId: "default",
      accountEmail: "me@example.test",
      zone: "UTC",
      window: farWin,
    });
    // Old-window data MUST NOT have been written under farKey.
    expect(CacheService.getInstance().peek(farKey)).toBeNull();
    resolveFar({
      events: [],
      custody: "private",
      account_email: "me@example.test",
      pending_count: 0,
      unreadable_calendars: [],
      complete: true,
      time_zone: "UTC",
      start_at: farWin.startAt,
      end_at: farWin.endAt,
    });
    view.unmount();
  });
});
