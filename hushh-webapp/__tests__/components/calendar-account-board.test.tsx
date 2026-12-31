import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { WeekStrip } from "@/components/calendar/calendar-schedule-periods";
import { CalendarFollowupRow } from "@/components/calendar/calendar-followup-row";
import { measureCalendarPager, swipeCalendar } from "./calendar-swipe";
import { cloneElement, useEffect, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as replies from "@/lib/calendar/calendar-meeting-reply";
import { clearConfirmedChanges } from "@/lib/calendar/calendar-confirmed-changes";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { minutesOf, timeOfMinutes } from "@/lib/calendar/calendar-booking-time";
import { bookingInstant } from "@/lib/calendar/calendar-booking-time";
import { calendarDate } from "@/components/calendar/calendar-schedule-presentation";
import type { FollowupTask } from "@/lib/calendar/use-schedule-tasks";
import { clearScheduleBriefAnswers } from "@/components/calendar/use-schedule-brief";
import { CacheService } from "@/lib/services/cache-service";
import { forgetCalendarCopies, invalidateScheduleSnapshots } from "@/lib/calendar/calendar-schedule-resource";

const mocks = vi.hoisted(() => ({
  readActivity: vi.fn(), readRange: vi.fn(), readLibrary: vi.fn(), readBrief: vi.fn(), readWorkspace: vi.fn(), fileStates: { notes: "unavailable", recording: "unavailable" } as { notes: string; recording: string },
  taskActions: { recordFocusBlock: vi.fn(), trackFollowup: vi.fn(), completeFollowup: vi.fn() },
  boardDay: vi.fn(), reviewBoardBooking: vi.fn(), executeProposal: vi.fn(), reviewWorkspaceConflict: vi.fn(), confirmWorkspaceConflict: vi.fn(),
  reviewWorkspaceAttendance: vi.fn(), confirmWorkspaceAttendance: vi.fn(),
  onChat: vi.fn(), onMailConnect: vi.fn(), onDisconnect: vi.fn(),
  mailSession: vi.fn(), nativeEnabled: false, nativeProjection: vi.fn(), openBrowser: vi.fn(), privateOwner: false,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner", user: null }) }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: mocks.mailSession, useMailOnScreen: vi.fn() }));
vi.mock("@capacitor/browser", () => ({ Browser: { open: mocks.openBrowser } }));
vi.mock("@/components/calendar/native-calendar-workspace", async importOriginal => {
  const original = await importOriginal<typeof import("@/components/calendar/native-calendar-workspace")>();
  return { ...original, useNativeCalendarEnabled: () => mocks.nativeEnabled,
    NativeCalendarLayer: (props: Parameters<typeof original.NativeCalendarLayer>[0]) => { mocks.nativeProjection(props); return props.fallback; } };
});

vi.mock("next/navigation", async importOriginal => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  GoogleCalendarService: {
    boardDay: mocks.boardDay,
    reviewBoardBooking: mocks.reviewBoardBooking,
    executeProposal: mocks.executeProposal,
    reviewWorkspaceConflict: mocks.reviewWorkspaceConflict,
    confirmWorkspaceConflict: mocks.confirmWorkspaceConflict,
    reviewWorkspaceAttendance: mocks.reviewWorkspaceAttendance,
    confirmWorkspaceAttendance: mocks.confirmWorkspaceAttendance,
  },
}));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: async () => false, knownConnectorCustody: () => mocks.privateOwner, ownerUsesPrivateConnectorCustody: async () => false, hasPrivateConnectorCustody: () => false, rememberPrivateConnectorCustody: vi.fn() }));
vi.mock("@/lib/calendar/calendar-schedule-reads", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/calendar/calendar-schedule-reads")>(), readScheduleRange: mocks.readRange, readScheduleBrief: mocks.readBrief, readMeetingWorkspace: mocks.readWorkspace }));
vi.mock("@/components/calendar/calendar-meeting-files", async importOriginal => ({ ...await importOriginal<typeof import("@/components/calendar/calendar-meeting-files")>(), readLibrary: mocks.readLibrary, CalendarMeetingFiles: ({ onFiles }: { onFiles?: (files: { notes: string; recording: string; done: boolean }) => void }) => { useEffect(() => { onFiles?.({ ...mocks.fileStates, done: true }); }, [onFiles]); return <div data-testid="meeting-files" />; } }));
vi.mock("@/lib/perf/use-periodic-task", () => ({ usePeriodicTask: vi.fn(), useCoarseClock: () => Date.now() }));
vi.mock("@/components/calendar/calendar-invitations", () => ({ CalendarInvitations: () => <div /> }));
vi.mock("@/lib/services/calendar-insights-activity-service", () => ({
  readCalendarActivity: mocks.readActivity, changeCalendarActivity: vi.fn(), saveCalendarOutcome: vi.fn(),
}));
vi.mock("@/components/calendar/calendar-insights", () => ({
  CalendarInsights: ({ account, initialLibrary }: { account: { account_id: string }; initialLibrary?: { day: string } | null }) => {
    const [initial] = useState(initialLibrary);
    return <div><div data-testid="insights-account">{account.account_id}</div><div data-testid="insights-restored-day">{initial?.day || "none"}</div></div>;
  },
}));

import { CalendarAccountBoard, invitationsEmpty } from "@/components/calendar/calendar-account-board";
import type { CalendarBoardDay, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { markCalendarMeetingOAuthReturn } from "@/lib/calendar/calendar-oauth-journey";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";

const date = "2026-10-21";
const event = (account: string, id: string, title: string, start: string, end: string) => ({
  account_id: account, id, calendar_id: "primary", title,
  start: { dateTime: start }, end: { dateTime: end }, etag: `etag-${id}`,
  organizer: { email: `organizer-${id}@example.com` }, can_decline: true,
  attendees: [{ email: `${account}@example.com`, response_status: "needsAction" }],
});
const meetingA = event("default", "one", "Planning review", "2026-10-21T10:00:00Z", "2026-10-21T11:00:00Z");
const meetingB = event("second", "two", "Client call", "2026-10-21T10:30:00Z", "2026-10-21T11:30:00Z");
const board = {
  date, time_zone: "UTC", duration_minutes: 30, complete: true, conflicts_complete: true,
  checked_at: "2026-10-21T08:00:00Z", shared_free_windows: [{ start_at: "2026-10-21T12:00:00Z", end_at: "2026-10-21T13:00:00Z" }],
  conflicts: [{ left: { account_id: "default", calendar_id: "primary", event_id: "one" }, right: { account_id: "second", calendar_id: "primary", event_id: "two" }, start_at: "2026-10-21T10:30:00Z", end_at: "2026-10-21T11:00:00Z" }],
  accounts: [
    { account_id: "default", google_email: "default@example.com", connection_status: "connected", status: "complete", events: [meetingA], free_windows: [], unreadable_calendars: [], calendar_options: [{ id: "primary", name: "Primary calendar", availability_default_included: true }, { id: "work", name: "Work calendar", availability_default_included: true }] },
    { account_id: "second", google_email: "second@example.com", connection_status: "connected", status: "complete", events: [meetingB], free_windows: [], unreadable_calendars: [] },
    { account_id: "third", google_email: "third@example.com", connection_status: "connected", status: "complete", events: [], free_windows: [], unreadable_calendars: [] },
  ],
} satisfies CalendarBoardDay;
const status = {
  configured: true, connected: true, status: "connected", access_level: "manage", google_email: "default@example.com", scope_csv: "", calendar_list_access: true,
  accounts: board.accounts.map(account => ({ account_id: account.account_id, google_email: account.google_email, google_email_verified: account.account_id === "default", status: "connected" as const, connected: true, access_level: "manage" as const, calendar_list_access: true })),
} satisfies GoogleCalendarStatus;

function page(currentStatus: GoogleCalendarStatus = status, calendarPeople = new Map(), tasks: { tasks?: { id: string; title: string; dueDate: string; dueTime?: string | null }[]; followups?: FollowupTask[]; settled?: boolean } = {}) {
  return <CalendarAccountBoard userId="owner" status={currentStatus} calendarPeople={calendarPeople} busy={false} token="owner-token"
    scheduleTasks={{ tasks: tasks.tasks ?? [], followups: tasks.followups ?? [], refresh: vi.fn(), settled: tasks.settled }} taskActions={mocks.taskActions}
    getIdToken={async () => "firebase-token"} onAddAccount={vi.fn()} onReconnectAccount={vi.fn()}
    onDisconnectAccount={mocks.onDisconnect} onConnect={vi.fn()} onMailConnect={mocks.onMailConnect}
    onChat={mocks.onChat} />;
}

/** The Schedule lists a meeting as a card; opening it shows its overlaps, guests and actions. */
const openMeeting = async (title: RegExp | string) => {
  // The block on the day, not the same meeting listed under Busy times.
  const found = await screen.findAllByRole("button", { name: typeof title === "string" ? new RegExp(`^${title}`) : title });
  const card = found.find(button => button.closest("[data-calendar-timeline]")) ?? found[0]!;
  fireEvent.click(card);
  return card;
};
async function chooseFreeTimeOption(free: ReturnType<typeof within>, name: "Duration" | "Availability", value: string) {
  const control = free.getByRole("combobox", { name });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("option", { name: value }));
  expect(control).toHaveTextContent(value);
}

/** Free time is collapsed by default under "Find free time" (Screenshot 7); click to expand it. */
const showFreeTime = async () => {
  const existing = screen.queryByRole("region", { name: "Free time" });
  if (!existing) {
    fireEvent.click(await screen.findByRole("button", { name: /Find free time/ }));
  }
  const free = within(await screen.findByRole("region", { name: "Free time" }));
  // Fixture openings are fixed instants, so on some machines they fall outside local working hours.
  const availability = free.queryByRole("combobox", { name: "Availability" });
  if (availability && !availability.textContent?.includes("All hours")) await chooseFreeTimeOption(free, "Availability", "All hours");
  return free;
};
/** Move the Schedule to a day through the Choose date dialog opened from the month. */
const chooseDate = async (day: string) => {
  // Return to the fixture date before opening the month.
  const home = screen.queryByRole("button", { name: "Today" });
  if (home) fireEvent.click(home);
  fireEvent.click(within(await screen.findByRole("heading", { level: 2, name: "Oct 2026" })).getByRole("button"));
  const dialog = await screen.findByRole("dialog", { name: "Choose date" });
  fireEvent.click(dialog.querySelector(`[data-date="${day}"]`)!);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose date" })).toBeNull());
};
const firstSlot = (free: ReturnType<typeof within>) => free.getAllByRole("button").find(button => button.hasAttribute("data-opening"))!;
async function scheduleFirstSlot() {
  const card = await showFreeTime();
  const first = firstSlot(card);
  fireEvent.click(first);
  expect(screen.queryByRole("dialog", { name: "Schedule meeting" })).toBeNull();
  const schedule = card.getByRole("button", { name: "Schedule meeting" });
  expect(schedule).toHaveAttribute("data-book-start", first.dataset.opening);
  fireEvent.click(schedule);
}
const openMenu = (name: RegExp) => { fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" }); };

describe("the one empty message for Invitations", () => {
  const accountsOn = [{ account_id: "a" }, { account_id: "b" }] as Parameters<typeof invitationsEmpty>[0];
  const summary = (accountId: string, over: Partial<{ ready: boolean; failed: boolean; total: number; date: string }> = {}) =>
    ({ accountId, date, needs: 0, overlaps: 0, ready: true, failed: false, total: 0, ...over });

  it("says nothing is left only when every account has read the day and none lists anything", () => {
    const all = (a = {}, b = {}) => ({ a: summary("a", a), b: summary("b", b) });
    expect(invitationsEmpty(accountsOn, date, all())).toBe(true);
    // One account with a single invitation means the day is not empty, whichever account it is.
    expect(invitationsEmpty(accountsOn, date, all({ total: 1 }))).toBe(false);
    expect(invitationsEmpty(accountsOn, date, all({}, { total: 2 }))).toBe(false);
    // Still reading, failed to read, or read for another day: not known to be empty.
    expect(invitationsEmpty(accountsOn, date, all({ ready: false }))).toBe(false);
    expect(invitationsEmpty(accountsOn, date, all({}, { failed: true }))).toBe(false);
    expect(invitationsEmpty(accountsOn, date, all({ date: "2026-10-22" }))).toBe(false);
    expect(invitationsEmpty(accountsOn, date, { a: summary("a") })).toBe(false);
    expect(invitationsEmpty([], date, {})).toBe(false);
  });
});

describe("three-account Calendar board", () => {
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    window.sessionStorage.clear();
    clearConfirmedChanges();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${date}T08:00:00Z`));
    vi.clearAllMocks();
    mocks.nativeEnabled = false;
    mocks.mailSession.mockReset();
    mocks.privateOwner = false;
    mocks.openBrowser.mockResolvedValue(undefined);
    mocks.boardDay.mockImplementation(async ({ date, timeZone }: { date: string; timeZone: string }) => ({ ...board, date, time_zone: timeZone }));
    mocks.readRange.mockImplementation(async ({ startDate, endDate, timeZone }: { startDate: string; endDate: string; timeZone: string }) => ({ start_date: startDate, end_date: endDate, time_zone: timeZone, complete: true, checked_at: board.checked_at,
      accounts: board.accounts.map(account => ({ account_id: account.account_id, google_email: account.google_email, connection_status: "connected", status: "complete", events: account.events, unreadable_calendars: [] })) }));
    mocks.readActivity.mockResolvedValue({ events: [], complete: true, next_offset: null });
    mocks.readLibrary.mockRejectedValue(new Error("Meeting files are checked in their own tests"));
    clearScheduleBriefAnswers();
    // Every test starts like a fresh page load: no remembered Schedule from an earlier test.
    CacheService.getInstance().clear();
    mocks.readBrief.mockResolvedValue({ model_ran: true, items: [] });
    mocks.readWorkspace.mockRejectedValue(new Error("Notes are read in their own tests"));
    mocks.fileStates.notes = "unavailable"; mocks.fileStates.recording = "unavailable";
    mocks.taskActions.recordFocusBlock.mockResolvedValue(undefined); mocks.taskActions.trackFollowup.mockResolvedValue(undefined); mocks.taskActions.completeFollowup.mockResolvedValue(undefined);
    mocks.reviewBoardBooking.mockImplementation(async (input: { accountId: string; title: string; startAt: string; endAt: string; timeZone: string; attendees: string[]; meetingType: string }) => ({
      proposal_id: "gcal_reviewed_booking", expires_at: "2999-01-01T00:00:00Z", confirmation_required: true,
      plan: { account_id: input.accountId, title: input.title, start_at: input.startAt, end_at: input.endAt, time_zone: input.timeZone, attendees: input.attendees, meeting_type: input.meetingType, description: "", location: "", board_conflicts: [], board_accounts: status.accounts.map(account => ({ account_id: account.account_id, account_email: account.google_email, binding: [account.account_id], calendar_ids: ["primary"] })) },
    }));
    mocks.executeProposal.mockResolvedValue({ action: "create", event: { id: "created-event", title: "Bug Bash" } });
    mocks.reviewWorkspaceConflict.mockImplementation(async ({ decline }: { decline: { message: string }[] }) => ({ review_id: "review-conflict", review_token: "sealed-review", expires_at: "2999-01-01T00:00:00Z", previews: [
      { kind: "keep", ref: board.conflicts[0].right, title: meetingB.title, account_email: "second@example.com", start: meetingB.start, end: meetingB.end, action: "accept" },
      { kind: "decline", ref: board.conflicts[0].left, title: meetingA.title, account_email: "default@example.com", start: meetingA.start, end: meetingA.end, action: "decline and send note", sender_label: "Owner <mail@example.com>", recipient: "organizer-one@example.com", subject: "Unable to attend", message: decline[0].message },
    ] }));
    mocks.confirmWorkspaceConflict.mockResolvedValue({ complete: true, results: [
      { kind: "keep", ref: board.conflicts[0].right, calendar: "accepted", email: "not_sent" },
      { kind: "decline", ref: board.conflicts[0].left, calendar: "declined", email: "sent" },
    ] });
    mocks.reviewWorkspaceAttendance.mockImplementation(async ({ message }: { message: string }) => ({ review_id: "retry-review", review_token: "sealed-retry", expires_at: "2999-01-01T00:00:00Z", title: meetingA.title, start: meetingA.start, end: meetingA.end, recipient: "organizer-one@example.com", sender_label: "Owner <mail@example.com>", subject: "Unable to attend", message }));
    mocks.confirmWorkspaceAttendance.mockResolvedValue({ calendar: "declined", email: "sent", calendar_error: null, email_error: null });
  });

  afterEach(() => vi.useRealTimers());

  it("clears day and range snapshots for every coverage level of the changed owner", async () => {
    const cache = CacheService.getInstance();
    const keys = new Set<string>();
    const unsubscribe = cache.subscribe(event => {
      if (event.type === "set" && event.key.startsWith("calendar_schedule_")) keys.add(event.key);
    });
    try {
      const view = render(page());
      await waitFor(() => expect(keys.size).toBe(2));
      view.rerender(page({ ...status, unsupported_account_count: 1 }));
      await waitFor(() => expect(keys.size).toBe(4));
      expect(mocks.readRange).toHaveBeenLastCalledWith(expect.objectContaining({ unsupportedAccountCount: 1 }));
      invalidateScheduleSnapshots("other");
      for (const key of keys) expect(cache.peek(key)).not.toBeNull();
      invalidateScheduleSnapshots("owner");
      for (const key of keys) expect(cache.peek(key)).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("offers Add account in the top-right account menu only while fewer than three accounts are connected and the runtime admits another", async () => {
    // Like Mail's mailbox menu. Three is a menu rule, not the capacity: the backend keeps five, nothing
    // already connected is hidden, and a runtime that admits fewer (an agent that cannot list its Calendar
    // logins reports one) is never offered a second.
    const openAccounts = async () => { openMenu(/Show schedule for/); await screen.findByRole("menuitem", { name: "Manage calendars" }); };
    const close = async () => { fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" }); await waitFor(() => expect(screen.queryByRole("menu")).toBeNull()); };
    const withAccounts = (count: number, limit?: number): GoogleCalendarStatus => ({
      ...status, ...(limit === undefined ? {} : { account_limit: limit }),
      accounts: Array.from({ length: count }, (_, index) => status.accounts[index] ?? { account_id: `extra${index}`, google_email: `extra${index}@example.com`, google_email_verified: false, status: "connected" as const, connected: true, access_level: "manage" as const, calendar_list_access: true }),
    });
    const view = render(page(withAccounts(1)));
    await screen.findByRole("heading", { name: "Oct 2026" });
    const openOnly = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Your calendar, default@example.com" }));
      return screen.findByRole("dialog", { name: "Your calendars" });
    };
    const closeOnly = async () => {
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Your calendars" }), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Your calendars" })).toBeNull());
    };
    // One account has nothing to choose between: no menu, straight to it.
    const mine = await openOnly();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(mine).getByRole("button", { name: "Add account" })).toBeInTheDocument();
    await closeOnly();
    view.rerender(page(withAccounts(2)));
    await openAccounts();
    expect(screen.getByRole("menuitemradio", { name: /default@example\.com/ })).toBeInTheDocument();
    // Order: the accounts, then Add account, then Manage calendars at the bottom.
    const order = screen.getAllByRole("menuitem").map(item => item.textContent ?? "");
    expect(order.at(-1)).toBe("Manage calendars");
    // The row also shows how many of the three accounts are connected, as a small count after its name.
    expect(order.at(-2)).toBe("Add account2/3");
    await close();
    for (const connected of [3, 4, 5]) {
      view.rerender(page(withAccounts(connected)));
      await openAccounts();
      expect(screen.queryByRole("menuitem", { name: "Add account" })).toBeNull();
      expect(screen.getAllByRole("menuitemradio").length).toBeGreaterThanOrEqual(connected);
      expect(screen.getByRole("menuitem", { name: "Manage calendars" })).toBeInTheDocument();
      await close();
    }
    view.rerender(page(withAccounts(1, 1)));
    expect(within(await openOnly()).queryByRole("button", { name: "Add account" })).toBeNull();
  });

  it("lists the accounts under \"Show schedule for\" and manages them in \"Your calendars\"", async () => {
    render(page());
    await screen.findByRole("heading", { name: "Oct 2026" });
    openMenu(/Show schedule for/);
    expect(await screen.findByText("Show schedule for", { selector: "[role=\"menu\"] *" })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /All calendars/ })).toHaveTextContent("3 accounts");
    expect(screen.getByRole("menuitemradio", { name: /second@example\.com/ })).toHaveTextContent("Example");
    fireEvent.click(screen.getByRole("menuitem", { name: "Manage calendars" }));
    const dialog = await screen.findByRole("dialog", { name: "Your calendars" });
    expect(within(dialog).getAllByRole("button", { name: /^Disconnect / })).toHaveLength(3);
    // The dialog lists accounts and disconnects; refreshing is automatic and has no button here.
    expect(within(dialog).queryByRole("button", { name: /Refresh calendars/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect second@example.com" }));
    expect(mocks.onDisconnect).toHaveBeenCalledWith("second");
  });

  it("lists every connected account in \"Your calendars\" with its label, and offers Add account until three are connected", async () => {
    const two = { ...status, accounts: status.accounts.slice(0, 2) };
    const view = render(page(two));
    await screen.findByRole("heading", { name: "Oct 2026" });
    openMenu(/Show schedule for/);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage calendars" }));
    let dialog = await screen.findByRole("dialog", { name: "Your calendars" });
    expect(within(dialog).getAllByRole("button", { name: /^Disconnect / })).toHaveLength(2);
    expect(within(dialog).getByText(/Primary/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add account" })).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Your calendars" })).toBeNull());
    view.rerender(page(status));
    openMenu(/Show schedule for/);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage calendars" }));
    dialog = await screen.findByRole("dialog", { name: "Your calendars" });
    expect(within(dialog).getAllByRole("button", { name: /^Disconnect / })).toHaveLength(3);
    expect(within(dialog).queryByRole("button", { name: "Add account" })).toBeNull();
    expect(within(dialog).getByText(/Calendar supports up to 3 accounts/)).toBeInTheDocument();
  });

  describe("a private agent with several Calendar accounts", () => {
    beforeEach(() => { mocks.privateOwner = true; });

    it("prefills the verified interval and checks edited times against the same day without writing", async () => {
      const proposal = { date: "2030-10-14", start: "22:45", end: "23:00", timeZone: "Asia/Kolkata" };
      const evidence = [{ sourceId: "msg", quote: "14 Oct 2030, 22:45–23:00 (Asia/Kolkata)", on: "2030-10-12" }];
      const card = { id: "thread", person: "Alex", action: { sourceId: "msg" }, evidence, obligations: [
        { id: "a", title: "Check the sync", status: "open", kind: "reply", requestType: "meeting_request", evidence,
          due: { date: "2030-10-13" }, meetingProposal: proposal },
      ] };
      const mailbox = { accountId: "mail-slot", email: "second@example.com", credentialId: "grant", status: "connected", capabilities: { read: true } };
      const lane = { mailbox, brief: { account: "mail-slot", attention: [card] } };
      mocks.mailSession.mockReturnValue({ owner: "owner", private: true, decisionsReady: true, accounts: [mailbox], readableLanes: [lane], mailItems: [] });
      mocks.boardDay.mockImplementation(async ({ date, timeZone }) => ({ ...board, date, time_zone: timeZone,
        complete: true, conflicts_complete: true, shared_free_windows: [{ start_at: "2030-10-14T17:00:00Z", end_at: "2030-10-14T17:30:00Z" }] }));
      render(page());
      fireEvent.click(await screen.findByText("Check the sync"));
      const sheet = within(await screen.findByRole("dialog", { name: "Check the sync" }));
      expect(sheet.getByLabelText("Date")).toHaveValue(proposal.date);
      expect(sheet.getByLabelText("Start")).toHaveValue(proposal.start);
      expect(sheet.getByLabelText("End")).toHaveValue(proposal.end);
      expect(await sheet.findByText("You’re free at that time.")).toBeVisible();
      const reads = mocks.boardDay.mock.calls.length;
      fireEvent.change(sheet.getByLabelText("Start"), { target: { value: "21:00" } });
      expect(sheet.queryByText("You’re free at that time.")).toBeNull();
      expect(mocks.boardDay.mock.calls).toHaveLength(reads);
      expect(mocks.reviewBoardBooking).not.toHaveBeenCalled();
    });

    it("reuses the active Mail read and isolates each ask by account and owner", async () => {
      const evidence = [{ sourceId: "msg", quote: "Can we meet?", on: "2030-10-14" }];
      const card = { id: "thread", person: "Alex", action: { sourceId: "msg" }, evidence, obligations: [
        { id: "a", title: "Discuss plans", summary: "Wednesday or Thursday", status: "open", kind: "reply", requestType: "meeting_request", evidence },
        { id: "b", title: "Bring documents", status: "open", kind: "reply", requestType: "document_or_information", evidence },
        { id: "c", title: "Settled", status: "resolved", kind: "reply", requestType: "meeting_request", evidence },
      ] };
      const lane = { mailbox: { accountId: "mail-slot", email: "SECOND@example.com", credentialId: "grant", status: "connected", capabilities: { read: true } },
        brief: { account: "mail-slot", attention: [card] } };
      const session = { owner: "owner", private: true, decisionsReady: true, readableLanes: [lane], mailItems: [] };
      mocks.mailSession.mockReturnValue(session);
      const view = render(page());
      fireEvent.click(await screen.findByText("Discuss plans"));
      const sheet = within(await screen.findByRole("dialog", { name: "Discuss plans" }));
      expect(sheet.getByText(/Wednesday or Thursday/)).toBeVisible();
      expect(mocks.reviewBoardBooking).not.toHaveBeenCalled();
      fireEvent.keyDown(sheet.getByText(/Wednesday or Thursday/), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discuss plans" })).toBeNull());
      fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
      fireEvent.click(await screen.findByText("My actions"));
      const actions = within(await screen.findByRole("dialog"));
      expect(actions.getByText("Bring documents")).toBeVisible();
      expect(actions.getByText("Discuss plans")).toBeVisible();
      expect(actions.queryByText("Settled")).toBeNull();
      fireEvent.click(actions.getAllByRole("button", { name: "View request" })[1]!);
      const review = within(await screen.findByRole("dialog", { name: "Bring documents" }));
      const search = review.getByRole("button", { name: "Search Drive with One" });
      expect(search).toBeDisabled();
      fireEvent.change(review.getByRole("searchbox"), { target: { value: "application" } });
      expect(search).toBeEnabled();
      mocks.mailSession.mockReturnValue({ ...session, owner: "another-owner" });
      view.rerender(page());
      expect(screen.queryByText("Bring documents")).toBeNull();
      expect(screen.queryByText("Discuss plans")).toBeNull();
    });

    it("reads the week only after the day on screen has answered, whether or not it could be read", async () => {
      for (const answer of ["read", "failed"] as const) {
        CacheService.getInstance().clear();
        mocks.readRange.mockClear();
        let settle!: () => void;
        mocks.boardDay.mockImplementationOnce(({ date, timeZone }: { date: string; timeZone: string }) => new Promise((resolve, reject) => {
          settle = () => answer === "read" ? resolve({ ...board, date, time_zone: timeZone }) : reject(new Error("Calendar could not be checked."));
        }));
        const view = render(page());
        await waitFor(() => expect(settle).toBeTypeOf("function"));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        expect(mocks.readRange).not.toHaveBeenCalled();
        await act(async () => { settle(); });
        await waitFor(() => expect(mocks.readRange).toHaveBeenCalledTimes(1));
        view.unmount();
      }
    });

    it("takes a Focus block from the week it is already reading instead of reading it twice", async () => {
      const focusBlock = { eventRef: "evt", account: "default", start: `${date}T14:00:00.000Z`, end: `${date}T14:30:00.000Z`, status: "confirmed", bookedAt: `${date}T07:00:00.000Z` };
      render(page(status, new Map(), { tasks: [{ id: "a", title: "Write the plan", dueDate: date, focusBlock } as never] }));
      await screen.findByRole("button", { name: /^Planning review/ });
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled());
      expect(mocks.readRange).toHaveBeenCalledTimes(1);
    });

    it("reads a Focus block itself when the week could not be read", async () => {
      const focusBlock = { eventRef: "evt", account: "default", start: `${date}T14:00:00.000Z`, end: `${date}T14:30:00.000Z`, status: "confirmed", bookedAt: `${date}T07:00:00.000Z` };
      mocks.readRange.mockRejectedValueOnce(new Error("Booked days could not be checked."));
      render(page(status, new Map(), { tasks: [{ id: "a", title: "Write the plan", dueDate: date, focusBlock } as never] }));
      await waitFor(() => expect(mocks.readRange).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled());
    });

    it("reads every account the agent names, not only the first", async () => {
      render(page());
      await waitFor(() => expect(mocks.readRange).toHaveBeenCalled());
      expect(mocks.readRange).toHaveBeenLastCalledWith(expect.objectContaining({ accounts: status.accounts }));
    });

    it("reads Insights for the selected private account", async () => {
      render(page());
      fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
      await screen.findByRole("heading", { name: "Past meetings" });
      openMenu(/Show schedule for All calendars/);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /second@example\.com/ }));
      await waitFor(() => expect(mocks.readActivity).toHaveBeenCalledWith(expect.objectContaining({ accountId: "second" })));
      expect(screen.getByRole("button", { name: "Show schedule for second@example.com" })).toBeVisible();
    });

    it("offers each destination account for a private booking", async () => {
      render(page());
      await screen.findByRole("button", { name: /^Planning review/ });
      await scheduleFirstSlot();
      const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
      fireEvent.click(within(dialog).getByRole("combobox", { name: "Calendar" }));
      expect((await screen.findAllByRole("option")).map(option => option.textContent)).toEqual(["default@example.com", "second@example.com", "third@example.com"]);
    });
  });

  it("swipes the Schedule body to Invitations but leaves the day strip in control", async () => {
    measureCalendarPager();
    const view = render(cloneElement(page(), { busy: true }));
    swipeCalendar(await screen.findByRole("heading", { name: "Oct 2026" }));
    expect(screen.getByRole("tab", { name: "Schedule" })).toHaveAttribute("aria-selected", "true");
    view.rerender(page());
    const strip = screen.getByRole("group", { name: "Choose a day" });
    expect(strip).toHaveAttribute("data-swipe-views-horizontal-scroll");
    swipeCalendar(within(strip).getAllByRole("button")[0]!);
    expect(screen.getByRole("tab", { name: "Schedule" })).toHaveAttribute("aria-selected", "true");
    swipeCalendar(screen.getByRole("heading", { name: "Oct 2026" }));
    expect(screen.getByRole("tab", { name: "Invitations" })).toHaveAttribute("aria-selected", "true");
    expect(strip.closest('[role="tabpanel"]')).toHaveAttribute("inert");
  });

  it("lets a follow-up row keep its item without paging back to Invitations", () => {
    measureCalendarPager();
    const change = vi.fn();
    const keep = vi.fn();
    render(
      <SwipeViews tabSetId="calendar" activeValue="insights" onSelectionChange={change}
        options={[{ value: "invitations", label: "Invitations" }, { value: "insights", label: "Insights" }]}>
        <div />
        <CalendarFollowupRow title="Brief" description="Tomorrow" busy={false}
          onKeep={keep} onRemove={vi.fn()} onReview={vi.fn()} />
      </SwipeViews>,
    );
    const row = screen.getByRole("button", { name: "Review Brief" });
    // jsdom lacks PointerEvent. Give the row pointer coordinates alongside the pager's touch stream.
    const pointer = (type: string, clientX: number) => fireEvent(row, new MouseEvent(type, { bubbles: true, clientX, clientY: 100 }));
    const title = within(row).getByText("Brief");
    // Cancelling a drag or losing capture on the row itself must never commit it.
    for (const stop of ["pointercancel", "lostpointercapture"]) {
      pointer("pointerdown", 60);
      pointer("pointermove", 200);
      pointer(stop, 200);
      pointer("pointerup", 200);
      expect(keep).not.toHaveBeenCalled();
    }
    // Touch implicitly captures the title. Transferring capture to the row
    // bubbles lostpointercapture from that title before the drag commits.
    fireEvent(title, new MouseEvent("pointerdown", { bubbles: true, clientX: 60, clientY: 100 }));
    pointer("pointermove", 79);
    fireEvent(title, new Event("lostpointercapture", { bubbles: true }));
    swipeCalendar(row, "right");
    pointer("pointermove", 330);
    pointer("pointerup", 330);
    expect(keep).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
    swipeCalendar(screen.getByRole("tabpanel"), "right");
    expect(change).toHaveBeenCalledWith("invitations");
  });

  it("keeps one account selection when moving across Calendar tabs", async () => {
    render(page());
    await screen.findByRole("heading", { name: "Oct 2026" });
    fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
    openMenu(/Show schedule for All calendars/);
    expect(screen.getByRole("menuitemradio", { name: /All calendars/ })).toBeVisible();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /second@example\.com/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Invitations" }));
    expect(screen.getByRole("button", { name: "Show schedule for second@example.com" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Schedule" }));
    expect(screen.getByRole("button", { name: "Show schedule for second@example.com" })).toBeVisible();
  });

  it("uses shared openings even when the Schedule is filtered to a single account", async () => {
    const at = (time: string) => bookingInstant(date, time, calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone));
    const shared = { start_at: at("16:00"), end_at: at("16:15") };
    mocks.boardDay.mockImplementation(async ({ timeZone }) => ({
      ...board, time_zone: timeZone, shared_free_windows: [shared],
      accounts: board.accounts.map(account => ({ ...account, free_windows: [{ start_at: at("15:00"), end_at: at("16:15") }] })),
    }));
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    openMenu(/Show schedule for All calendars/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /second@example/ }));
    const free = await showFreeTime();
    await chooseFreeTimeOption(free, "Duration", "15 min");
    expect(firstSlot(free)).toHaveAttribute("data-opening", String(Date.parse(shared.start_at)));
  });

  it("marks all-day events in the day strip with the meeting count and leaves unread dates uncounted", () => {
    render(<WeekStrip date={date} today={date} zone="UTC" onPick={vi.fn()} read={{ from: date, to: date }}
      events={[{ ...meetingA, start: { date }, end: { date: "2026-10-22" } }]} />);
    const allDay = screen.getByRole("button", { name: /21 October 2026, today, 0 meetings$/ });
    expect(allDay).toBeInTheDocument();
    expect(allDay.className).toContain("booked");
    expect(screen.getByRole("button", { name: /22 October 2026$/ })).toBeInTheDocument();
  });

  it("offers weekday hours first, and the rest of the day only when asked", async () => {
    const at = (time: string) => bookingInstant(date, time, calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone));
    mocks.boardDay.mockImplementation(async ({ timeZone }) => ({
      ...board, time_zone: timeZone, shared_free_windows: [{ start_at: at("16:29"), end_at: at("19:00") }],
    }));
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    fireEvent.click(screen.getByRole("button", { name: /Find free time/ }));
    const free = within(screen.getByRole("region", { name: "Free time" }));
    const offered = () => free.getAllByRole("button").filter(button => button.hasAttribute("data-opening")).map(button => Number(button.dataset.opening));
    const starts = (...times: string[]) => times.map(time => Date.parse(at(time)));
    const visits = (label: string) => {
      fireEvent.click(free.getByRole("button", { name: label }));
      return offered();
    };
    expect(free.getByRole("combobox", { name: "Availability" })).toHaveTextContent("Weekday hours");
    expect(visits("Afternoon")).toEqual(starts("16:30"));
    expect(visits("Evening")).toEqual(starts("17:00", "17:30"));
    await chooseFreeTimeOption(free, "Availability", "All hours");
    expect(visits("Evening")).toEqual(starts("17:00", "17:30", "18:00", "18:30"));
    await chooseFreeTimeOption(free, "Availability", "Weekday hours");
    expect(visits("Evening")).toEqual(starts("17:00", "17:30"));
    expect(visits("Afternoon")).toEqual(starts("16:30"));
  });

  it("keeps a chosen start while changing duration, restores focus and resets both filters when reopened", async () => {
    render(page());
    const free = await showFreeTime();
    const first = firstSlot(free);
    fireEvent.click(first);
    const schedule = () => free.getByRole("button", { name: "Schedule meeting" });
    await chooseFreeTimeOption(free, "Duration", "15 min");
    expect(schedule()).toHaveAttribute("data-book-start", first.dataset.opening);
    expect(firstSlot(free)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(free.getByRole("button", { name: "Back to schedule" }));
    const find = screen.getByRole("button", { name: "Find free time" });
    expect(find).toHaveFocus();
    fireEvent.click(find);
    const reopened = within(screen.getByRole("region", { name: "Free time" }));
    expect(reopened.getByRole("combobox", { name: "Duration" })).toHaveTextContent("30 min");
    expect(reopened.getByRole("combobox", { name: "Availability" })).toHaveTextContent("Weekday hours");
  });

  it("follows local midnight and collapses free time even after returning to a previous day", async () => {
    const zone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    vi.setSystemTime(new Date(bookingInstant(date, "23:59", zone)));
    const view = render(page());
    await showFreeTime();
    vi.setSystemTime(new Date(bookingInstant("2026-10-22", "00:01", zone)));
    view.rerender(page());
    await waitFor(() => expect(mocks.boardDay).toHaveBeenCalledWith(expect.objectContaining({ date: "2026-10-22" })));
    expect((await screen.findByRole("button", { name: "Find free time" }))).toHaveAttribute("aria-expanded", "false");
    expect((await showFreeTime()).queryByText("Choose today or a later date.")).toBeNull();
    await chooseDate(date);
    expect(await screen.findByRole("button", { name: "Find free time" })).toHaveAttribute("aria-expanded", "false");
    expect((await showFreeTime()).getByText("Choose today or a later date.")).toBeVisible();
  });

  it("shows all three accounts, shared free time, and resolves a cross-account overlap inline", async () => {
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    expect(screen.getByRole("button", { name: /^Client call/ })).toBeTruthy();
    // Every connected account is in scope, and free time is what every account shares.
    expect(screen.getByRole("button", { name: /Overlaps Client call/ })).toBeTruthy();
    const free = await showFreeTime();
    expect(firstSlot(free)).toBeTruthy();
    await openMeeting("Planning review");
    fireEvent.click(await screen.findByRole("button", { name: "Decline with a note" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep this instead" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Client call")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.change(within(dialog).getByPlaceholderText("Explain why you cannot attend"), { target: { value: "I need to join the client call." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review Calendar and Mail" }));
    await waitFor(() => expect(mocks.reviewWorkspaceConflict).toHaveBeenCalledOnce());
    expect(mocks.reviewWorkspaceConflict.mock.calls[0][0]).toEqual(expect.objectContaining({ firebaseIdToken: "firebase-token" }));
    expect(mocks.reviewWorkspaceConflict.mock.calls[0][0]).not.toHaveProperty("vaultOwnerToken");
    expect(mocks.reviewWorkspaceConflict.mock.calls[0][0].decline[0].message).toContain("I need to join the client call.");
    expect(mocks.reviewWorkspaceConflict.mock.calls[0][0].decline[0].message).toContain("Planning review");
    // The owner's own words travel separately so every copy of the meeting can explain the decline.
    expect(mocks.reviewWorkspaceConflict.mock.calls[0][0].decline[0].reason).toBe("I need to join the client call.");
    expect(mocks.confirmWorkspaceConflict).not.toHaveBeenCalled();
    expect(within(dialog).getByText("To: organizer-one@example.com")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm selected changes" }));
    await waitFor(() => expect(mocks.confirmWorkspaceConflict).toHaveBeenCalledOnce());
    expect(within(dialog).getByText("Calendar: declined · Mail: sent")).toBeTruthy();
    expect(mocks.onChat).not.toHaveBeenCalled();
  });

  it("dims a declined one-to-one meeting for both people and says who declined and why", async () => {
    const reason = "I have another important meeting";
    const view = { email: "second@example.com", display_name: "Sam", comment: reason };
    const guests = [{ email: "organizer-host@example.com", response_status: "accepted" }, { email: "second@example.com", response_status: "declined", display_name: "Sam", comment: reason }];
    const hostCopy = { ...event("default", "host", "Testing", "2026-10-21T13:00:00Z", "2026-10-21T13:30:00Z"), can_decline: false,
      organizer: { email: "organizer-host@example.com", self: true }, attendees: guests, decline_view: { kind: "only_guest" as const, ...view } };
    const guestCopy = { ...event("second", "guest", "Testing", "2026-10-21T13:00:00Z", "2026-10-21T13:30:00Z"),
      attendees: [{ ...guests[1], self: true }], decline_view: { kind: "self" as const, ...view } };
    const photo = "data:image/png;base64,aGVsbG8=";
    mocks.boardDay.mockResolvedValue({ ...board, conflicts: [],
      people: { "second@example.com": { userId: "sam", displayName: "Sam", photoUrl: photo } },
      accounts: [{ ...board.accounts[0], events: [hostCopy] }, { ...board.accounts[1], events: [guestCopy] }, board.accounts[2]],
    });
    render(page());
    // Both copies are dimmed for both people, and each says in plain words who declined.
    const [host, guest] = await screen.findAllByRole("button", { name: /^Testing/ });
    for (const copy of [host!, guest!]) expect(copy.closest("li")).toHaveAttribute("data-declined", "true");
    expect(within(host!.closest("li")!).getByText("Sam declined")).toBeTruthy();
    expect(within(guest!.closest("li")!).getByText("You declined this")).toBeTruthy();
    fireEvent.click(host!);
    const note = within(await screen.findByTestId("calendar-declined-note"));
    expect(note.getByText("Sam declined this meeting")).toBeTruthy();
    expect(note.getByText(reason)).toBeTruthy();
    expect(screen.getByTestId("calendar-declined-note").querySelector("[data-photo-source=hussh]")).toHaveAttribute("data-photo-url", photo);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close meeting details" }));
    fireEvent.click(guest!);
    expect(within(screen.getByRole("dialog")).getByText("You declined this meeting")).toBeInTheDocument();
    expect(screen.queryByLabelText("Invitation actions")).not.toBeInTheDocument();
  });

  it("keeps a group meeting normal for the organiser and lists who declined with their reasons", async () => {
    const organizer = { email: "organizer-host@example.com", self: true };
    const attendees = [
      { email: "organizer-host@example.com", response_status: "accepted" },
      { email: "ann@example.com", response_status: "declined", display_name: "Ann", comment: "On leave that week" },
      { email: "bob@example.com", response_status: "declined", comment: "  " },
      { email: "cy@example.com", response_status: "accepted" },
    ];
    const hostCopy = { ...event("default", "group", "Planning", "2026-10-21T13:00:00Z", "2026-10-21T13:30:00Z"), can_decline: false, organizer, attendees };
    mocks.boardDay.mockResolvedValue({ ...board, conflicts: [], accounts: [{ ...board.accounts[0], events: [hostCopy] }, board.accounts[1], board.accounts[2]] });
    render(page());
    const row = await screen.findByRole("button", { name: /^Planning/ });
    expect(row.closest("li")).not.toHaveAttribute("data-declined");
    expect(within(row.closest("li")!).getByText("2 guests declined")).toBeTruthy();
    fireEvent.click(row);
    const note = within(await screen.findByTestId("calendar-declined-note"));
    expect(note.getByText("Declined (2)")).toBeTruthy();
    expect(note.getByText("Ann")).toBeTruthy();
    expect(note.getByText("On leave that week")).toBeTruthy();
    expect(note.getByText("bob@example.com")).toBeTruthy();
    expect(note.getByText("No reason shared.")).toBeTruthy();
  });

  it("renders one curated Insights view while switching among three accounts", async () => {
    render(page());
    await screen.findByRole("heading", { name: "Oct 2026" });
    fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
    const insights = screen.getByRole("region", { name: "Calendar insights" });
    expect(within(insights).queryByRole("button", { name: /^Calendar account:/ })).toBeNull();
    // The hero banner names what is pending; the page's own sections follow it, each once.
    expect(within(insights).getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual([
      expect.stringMatching(/tasks? for you$/i), "Past meetings",
    ]);
    expect(within(insights).getByRole("combobox", { name: "Tasks period" })).toHaveTextContent("This week");
    for (const account of status.accounts) {
      openMenu(/Show schedule for/);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(account.google_email) }));
      expect(await screen.findByRole("button", { name: `Show schedule for ${account.google_email}` })).toBeVisible();
      expect(within(insights).getAllByRole("heading", { name: "Past meetings" })).toHaveLength(1);
      await waitFor(() => expect(screen.queryByRole("menuitemradio")).toBeNull());
    }
  });

  it("keeps a lapsed account selected and returns to All calendars after removal", async () => {
    mocks.nativeEnabled = true;
    const view = render(page());
    fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
    openMenu(/Show schedule for All calendars/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /third@example\.com/ }));
    view.rerender(page({ ...status, accounts: status.accounts.map(account =>
      account.account_id === "third" ? { ...account, connected: false } : account) }));
    expect(await screen.findByText(/third@example\.com needs you to sign in again/)).toBeVisible();
    expect(screen.getByTestId("calendar-account-chip")).toHaveTextContent("third@example.com");
    view.rerender(page({ ...status, accounts: status.accounts.filter(account => account.account_id !== "third") }));
    await screen.findByRole("button", { name: "Show schedule for All calendars" });
    expect(screen.getByRole("heading", { name: "Past meetings" })).toBeVisible();
  });

  it("uses each account's current Hussh profile across pickers and booking, including empty accounts", async () => {
    const ownerPhoto = "data:image/png;base64,b3duZXI=";
    const secondPhoto = "data:image/png;base64,c2Vjb25k";
    const thirdPhoto = "data:image/png;base64,dGhpcmQ=";
    const verifiedStatus = { ...status, accounts: status.accounts.map(account => ({ ...account, google_email_verified: true })) };
    mocks.boardDay.mockImplementation(async ({ date, timeZone }: { date: string; timeZone: string }) => ({ ...board, date, time_zone: timeZone, conflicts: [], people: {
      "second@example.com": { userId: "second-user", photoUrl: secondPhoto },
      "third@example.com": { userId: "third-user", photoUrl: thirdPhoto },
    }, accounts: board.accounts.map(account => ({ ...account, free_windows: board.shared_free_windows })) }));
    render(page(verifiedStatus, new Map([
      ["default@example.com", { userId: "owner", displayName: null, photoUrl: ownerPhoto }],
      ["second@example.com", { userId: "stale-connection", displayName: null, photoUrl: ownerPhoto }],
      ["guest@example.com", { userId: "guest", displayName: "Known Guest", photoUrl: null }],
    ])));
    await screen.findByRole("heading", { name: "Oct 2026" });
    fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
    openMenu(/Show schedule for All calendars/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /third@example.com/ }));
    expect(screen.getByTestId("calendar-account-chip")).toHaveTextContent("third@example.com");
    fireEvent.click(screen.getByRole("tab", { name: "Invitations" }));
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Schedule", "Invitations", "Insights"]);
    // The hero banner holds Booking (once) beside the illustration and names what needs a reply; links open in a dialog from that control.
    const hero = document.querySelector<HTMLElement>('[data-calendar-hero-banner="invitations"]')!;
    expect(hero.closest('[role="tabpanel"]')).toHaveAttribute("id", "top-shell-calendar-panel-invitations");
    expect(within(hero).getByRole("heading", { level: 2 })).toHaveTextContent(/invitations?$/i);
    expect(screen.getByRole("button", { name: "Booking links" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getAllByRole("button", { name: "Booking links" })).toHaveLength(1);
    expect(screen.queryByText(/Time requests/)).toBeNull();
    // Invitations has no picker of its own: the account chip beside the profile is the one selector.
    const invitations = screen.getAllByRole("region", { name: "Invitations" })[0]!;
    expect(within(invitations).queryByText("Calendar account")).toBeNull();
    expect(within(invitations).queryByRole("button", { name: /^Calendar account:/ })).toBeNull();
    openMenu(/Show schedule for third@example.com/);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /second@example.com/ }));
    expect(screen.getByRole("button", { name: "Show schedule for second@example.com" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("menuitemradio")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "Schedule" }));
    // An account with no events still books into itself, and shows its own profile.
    openMenu(/Show schedule for/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /third@example.com/ }));
    await scheduleFirstSlot();
    const booking = screen.getByRole("dialog", { name: "Schedule meeting" });
    expect(booking.querySelector("[data-photo-url]")).toHaveAttribute("data-photo-url", thirdPhoto);
    // People already known are offered as guests, by name.
    fireEvent.focus(within(booking).getByRole("combobox", { name: "Guests" }));
    expect(within(booking).getByRole("option", { name: /Known Guest/ })).toHaveTextContent("guest@example.com");
  });

  it("returns to the exact account's library once after OAuth without replaying its old day", () => {
    markCalendarMeetingOAuthReturn("owner", { accountId: "second", day: "2026-10-14", timeZone: "UTC", filter: "notes", query: "Growth" });
    render(page());
    const insights = screen.getByRole("region", { name: "Calendar insights" });
    expect(screen.getByTestId("calendar-account-chip")).toHaveTextContent("second@example.com");
    expect(within(insights).getByTestId("insights-restored-day")).toHaveTextContent("2026-10-14");
    fireEvent.click(screen.getByRole("tab", { name: "Schedule" }));
    fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
    // The one-time return is spent: Insights now shows its own page, not the library again.
    expect(screen.queryByTestId("insights-account")).toBeNull();
    expect(screen.getByRole("heading", { name: "Past meetings" })).toBeVisible();
  });

  it("books an account's free time into that account without asking for an account", async () => {
    mocks.boardDay.mockImplementation(async ({ date, timeZone }: { date: string; timeZone: string }) => ({ ...board, date, time_zone: timeZone, accounts: [{ ...board.accounts[0], free_windows: board.shared_free_windows }], conflicts: [] }));
    const husshPhoto = "data:image/png;base64,aGVsbG8=";
    render(page({ ...status, accounts: status.accounts.slice(0, 1) }, new Map([["default@example.com", { userId: "owner", displayName: null, photoUrl: husshPhoto }]])));
    await scheduleFirstSlot();
    const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
    expect(within(dialog).queryByRole("combobox", { name: "Calendar" })).toBeNull();
    expect(within(dialog).queryByRole("combobox", { name: "Time zone" })).toBeNull();
    // One account: its address sits in a fixed box, with no second row under it.
    const destination = within(dialog).getByLabelText("Calendar");
    expect(destination).toHaveValue("default@example.com");
    expect(destination).toHaveAttribute("readonly");
    expect(dialog.querySelector("[data-photo-source]")).toBeNull();
    expect(within(dialog).getByPlaceholderText("Project planning meeting")).toBeTruthy();
    const where = within(dialog).getByRole("combobox", { name: "Where" });
    fireEvent.click(where);
    expect(await screen.findByRole("option", { name: "Existing Meet, Zoom, or Teams link" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    fireEvent.change(where, { target: { value: "external_link" } });
    expect(within(dialog).getByPlaceholderText("https://zoom.us/j/123456789")).toBeTruthy();
    fireEvent.change(where, { target: { value: "google_meet" } });
    expect(within(dialog).queryByText("Your calendar updates after Google confirms the event.")).toBeNull();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "Bug Bash" } });
    expect(within(dialog).getByLabelText("End")).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("Primary calendar");
    expect(dialog).not.toHaveTextContent("No guests creates");
    fireEvent.click(within(dialog).getByRole("button", { name: "Schedule meeting" }));
    await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledOnce());
    expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default", checkedAccountIds: ["default"], title: "Bug Bash", startAt: "2026-10-21T12:00:00.000Z", endAt: "2026-10-21T12:30:00.000Z" }));
    await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default", proposalId: "gcal_reviewed_booking" })));
    expect(mocks.onChat).not.toHaveBeenCalled();
  });

  it("requires an explicit account for a shared opening and binds the chosen third account", async () => {
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    await scheduleFirstSlot();
    const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
    expect(within(dialog).getByRole("button", { name: "Schedule meeting" })).toBeDisabled();
    const destination = within(dialog).getByRole("combobox", { name: "Calendar" });
    fireEvent.click(destination);
    expect(await screen.findByRole("option", { name: "third@example.com" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(dialog).not.toHaveTextContent("Primary calendar");
    fireEvent.change(destination, { target: { value: "third" } });
    expect(within(dialog).getAllByText("third@example.com")).toHaveLength(1);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "Bug Bash" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Schedule meeting" }));
    await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({ accountId: "third", checkedAccountIds: ["default", "second", "third"] })));
    await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledWith(expect.objectContaining({ accountId: "third" })));
    expect(mocks.onChat).not.toHaveBeenCalled();
  });

  it.each(["success", "conflict", "vault changed", "unconfirmed"] as const)(
    "submits a guest once and handles a %s booking outcome",
    async outcome => {
      const review = mocks.reviewBoardBooking.getMockImplementation()!;
      let finishReview!: () => void;
      mocks.reviewBoardBooking.mockImplementationOnce(async input => {
        await new Promise<void>(resolve => { finishReview = resolve; });
        const result = await review(input);
        return outcome === "conflict" ? { ...result, plan: { ...result.plan, board_conflicts: [
          { account_id: "third", account_email: "third@example.com", start_at: input.startAt },
        ] } } : result;
      });
      if (outcome === "unconfirmed") mocks.executeProposal.mockRejectedValueOnce(new TypeError("network"));
      render(page());
      await scheduleFirstSlot();
      const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
      fireEvent.change(within(dialog).getByRole("combobox", { name: "Calendar" }), { target: { value: "second" } });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "Bug Bash" } });
      fireEvent.change(within(dialog).getByRole("combobox", { name: "Guests" }), { target: { value: "new@example.com" } });
      const submit = within(dialog).getByRole("button", { name: "Schedule meeting" });
      fireEvent.click(submit);
      fireEvent.click(submit);
      expect(within(dialog).getByRole("button", { name: "Scheduling" })).toBeDisabled();
      expect(within(dialog).getByText("Guests will receive an invitation.")).toBeInTheDocument();
      expect(mocks.reviewBoardBooking).toHaveBeenCalledOnce();
      expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({ accountId: "second", attendees: ["new@example.com"] }));
      expect(mocks.executeProposal).not.toHaveBeenCalled();

      if (outcome === "vault changed") advanceVaultSessionEpoch();
      await act(async () => finishReview());
      if (outcome === "success" || outcome === "unconfirmed") {
        expect(mocks.executeProposal).toHaveBeenCalledOnce();
      } else {
        expect(mocks.executeProposal).not.toHaveBeenCalled();
      }
      if (outcome === "success") expect(dialog).not.toBeInTheDocument();
      if (outcome === "conflict") expect(within(dialog).getByRole("alert")).toHaveTextContent("Choose another time");
      if (outcome === "unconfirmed") {
        expect(within(dialog).getByRole("alert")).toHaveTextContent("may have been created");
        expect(within(dialog).getByRole("button", { name: "Schedule meeting" })).toBeDisabled();
      }
    },
  );

  it("checks Add on all held accounts, exposes an alternative, and confirms only the reviewed time", async () => {
    const next = { start_at: "2026-10-21T13:00:00Z", end_at: "2026-10-21T13:45:00Z" };
    const review = mocks.reviewBoardBooking.getMockImplementation()!;
    mocks.reviewBoardBooking.mockImplementationOnce(async input => {
      const response = await review(input);
      return { ...response, alternatives: [next], plan: { ...response.plan, board_conflicts: [
        { account_id: "second", account_email: "second@example.com", title: "Client call", start_at: input.startAt },
      ] } };
    });
    render(page());
    fireEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "Review updates" } });
    const start = within(dialog).getByLabelText("Start") as HTMLInputElement;
    const end = within(dialog).getByLabelText("End") as HTMLInputElement;
    const plus45 = () => timeOfMinutes(minutesOf(start.value)! + 45);
    fireEvent.change(end, { target: { value: plus45() } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review", exact: true }));
    expect(await within(dialog).findByText(/Client call · second@example.com/)).toBeInTheDocument();
    expect(mocks.executeProposal).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: /^Use / }));
    expect(end).toHaveValue(plus45());
    fireEvent.click(within(dialog).getByRole("button", { name: "Review", exact: true }));
    const confirm = await within(dialog).findByRole("button", { name: "Confirm meeting" });
    expect(mocks.executeProposal).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledOnce());
    expect(mocks.reviewBoardBooking).toHaveBeenLastCalledWith(expect.objectContaining({
      accountId: "default", checkedAccountIds: ["default", "second", "third"], startAt: "2026-10-21T13:00:00.000Z",
    }));
  });

  it.each([
    ["the owner's own reason", "Project was postponed", "Project was postponed"],
    ["no reason", "", "No reason given"],
  ])("asks once for %s, then needs a second action before cancelling the bound meeting", async (_case, typed, sent) => {
    mocks.boardDay.mockImplementation(async ({ date, timeZone }) => ({ ...board, date, time_zone: timeZone, accounts: board.accounts.map(account =>
      account.account_id === "default" ? { ...account, events: [{ ...meetingA, can_manage: true }] } : account) }));
    mocks.executeProposal.mockResolvedValue({ action: "cancel", event: { id: meetingA.id } });
    render(page());
    // The meeting is picked first; Cancel offers one optional reason inline.
    fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Planning review" }));
    const form = screen.getByRole("form", { name: "Cancel meeting" });
    expect(form).toHaveTextContent("They won't see your reason.");
    fireEvent.change(within(form).getByLabelText("Reason (optional)"), { target: { value: typed } });
    expect(within(form).getByRole("button", { name: "Cancel meeting" })).toBeEnabled();
    fireEvent.click(within(form).getByRole("button", { name: "Cancel meeting" }));
    // The reviewed step opens already answered; nothing is written until the owner confirms it.
    const dialog = await screen.findByRole("dialog", { name: "Cancel meeting" });
    const confirm = await within(dialog).findByRole("button", { name: "Confirm cancellation" });
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(dialog).toHaveTextContent(`Reason: ${sent}`);
    expect(mocks.executeProposal).not.toHaveBeenCalled();
    expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({
      accountId: "default", cancelReason: sent, change: expect.objectContaining({ kind: "cancel", id: meetingA.id }),
    }));
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledOnce());
  });

  it("returns to the event's date after booking in the detected time zone", async () => {
    const boardZone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const startAt = bookingInstant(date, "23:30", boardZone);
    const boardDate = calendarDate(Date.parse(startAt), boardZone);
    render(page());
    await scheduleFirstSlot();
    const dialog = screen.getByRole("dialog", { name: "Schedule meeting" });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Calendar" }), { target: { value: "second" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "Midnight planning" } });
    expect(within(dialog).queryByRole("combobox", { name: "Time zone" })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText(/^Date/), { target: { value: date } });
    fireEvent.change(within(dialog).getByLabelText("Start"), { target: { value: "23:30" } });
    const callsBeforeConfirmation = mocks.boardDay.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Schedule meeting" }));
    await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({ startAt, selectedDate: date, timeZone: boardZone })));
    await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.boardDay.mock.calls.length).toBeGreaterThan(callsBeforeConfirmation));
    await waitFor(() => expect(mocks.boardDay.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ date: boardDate, timeZone: boardZone })));
  });

  it("retries only a definitely failed organizer email once without changing attendance", async () => {
    mocks.confirmWorkspaceConflict.mockResolvedValue({ complete: false, results: [
      { kind: "keep", ref: board.conflicts[0].right, calendar: "accepted", email: "not_sent" },
      { kind: "decline", ref: board.conflicts[0].left, calendar: "declined", email: "failed" },
    ] });
    render(page());
    await openMeeting("Planning review");
    fireEvent.click(screen.getByRole("button", { name: "Decline with a note" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep this instead" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.change(within(dialog).getByPlaceholderText("Explain why you cannot attend"), { target: { value: "I need to join the client call." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review Calendar and Mail" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Confirm selected changes" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: /Review email retry/ }));
    await waitFor(() => expect(mocks.reviewWorkspaceAttendance).toHaveBeenCalledWith(expect.objectContaining({ mailOnlyRetry: true, sendMessage: true, accountId: "default", expectedAccountEmail: "default@example.com" })));
    expect(mocks.reviewWorkspaceAttendance.mock.calls[0][0]).not.toHaveProperty("vaultOwnerToken");
    expect(mocks.reviewWorkspaceAttendance.mock.calls[0][0].message).toBe(mocks.reviewWorkspaceConflict.mock.calls[0][0].decline[0].message);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Send reviewed note" }));
    await waitFor(() => expect(mocks.confirmWorkspaceAttendance).toHaveBeenCalledOnce());
    expect(within(dialog).queryByRole("button", { name: /Review email retry/ })).toBeNull();
    expect(within(dialog).getByText(/Email retry: sent/)).toBeTruthy();
  });

  it("refuses to retry an old note if the invitation changed after the first review", async () => {
    mocks.confirmWorkspaceConflict.mockResolvedValue({ complete: false, results: [
      { kind: "keep", ref: board.conflicts[0].right, calendar: "accepted", email: "not_sent" },
      { kind: "decline", ref: board.conflicts[0].left, calendar: "declined", email: "failed" },
    ] });
    mocks.reviewWorkspaceAttendance.mockImplementationOnce(async ({ message }: { message: string }) => ({ review_id: "retry-review", review_token: "sealed-retry", expires_at: "2999-01-01T00:00:00Z", title: meetingA.title, start: { dateTime: "2026-10-21T12:00:00Z" }, end: meetingA.end, recipient: "organizer-one@example.com", sender_label: "Owner <mail@example.com>", subject: "Unable to attend", message }));
    render(page());
    await openMeeting("Planning review");
    fireEvent.click(screen.getByRole("button", { name: "Decline with a note" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep this instead" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.change(within(dialog).getByPlaceholderText("Explain why you cannot attend"), { target: { value: "I need to join the client call." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review Calendar and Mail" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Confirm selected changes" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: /Review email retry/ }));
    expect(await within(dialog).findByText(/This invitation changed since the earlier review/)).toBeInTheDocument();
    expect(mocks.confirmWorkspaceAttendance).not.toHaveBeenCalled();
  });

  it("keeps an uncertain email retry bound to its original review", async () => {
    mocks.confirmWorkspaceConflict.mockResolvedValue({ complete: false, results: [
      { kind: "keep", ref: board.conflicts[0].right, calendar: "accepted", email: "not_sent" },
      { kind: "decline", ref: board.conflicts[0].left, calendar: "declined", email: "failed" },
    ] });
    mocks.confirmWorkspaceAttendance.mockRejectedValueOnce(new Error("Network response was lost"));
    render(page());
    await openMeeting("Planning review");
    fireEvent.click(screen.getByRole("button", { name: "Decline with a note" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep this instead" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.change(within(dialog).getByPlaceholderText("Explain why you cannot attend"), { target: { value: "I need to join the client call." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review Calendar and Mail" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Confirm selected changes" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: /Review email retry/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Send reviewed note" }));
    expect(await within(dialog).findByText("Network response was lost")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /Review email retry for/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send reviewed note" }));
    await waitFor(() => expect(mocks.confirmWorkspaceAttendance).toHaveBeenCalledTimes(2));
    expect(mocks.reviewWorkspaceAttendance).toHaveBeenCalledOnce();
    expect(mocks.confirmWorkspaceAttendance.mock.calls[1][0].reviewId).toBe(mocks.confirmWorkspaceAttendance.mock.calls[0][0].reviewId);
  });

  it("keeps Yes final when an earlier provider refresh completes after the reply", async () => {
    const save = vi.spyOn(replies, "answerMeeting").mockResolvedValue(undefined);
    const note = vi.spyOn(replies, "noteState").mockResolvedValue(null);
    try {
      render(page());
      const trigger = await screen.findByRole("button", { name: /^Planning review/ });
      let finish!: (day: typeof board) => void;
      mocks.boardDay.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      act(() => notifyCalendarChanged("owner"));
      await waitFor(() => expect(finish).toBeDefined());
      fireEvent.click(trigger);
      const yes = await screen.findByRole("radio", { name: "Yes" });
      fireEvent.click(yes);
      expect(save).not.toHaveBeenCalled();
      const send = screen.getByRole("button", { name: "Send" });
      const noteField = screen.queryByLabelText("Note to the organiser");
      if (noteField) fireEvent.change(noteField, { target: { value: "" } });
      await act(async () => { fireEvent.click(send); });
      expect(save).toHaveBeenCalledOnce();
      await act(async () => { finish(board); });
      expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(screen.getByRole("radio", { name: "No" }));
      expect(save).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
      note.mockRestore();
    }
  });

  it("refreshes when a provider change arrives, keeping the chosen day and calendar", async () => {
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    await chooseDate("2026-10-22");
    await screen.findByRole("heading", { level: 2, name: /22 October/ });
    openMenu(/Show schedule for/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /second@example.com/ }));
    const calls = mocks.boardDay.mock.calls.length;
    // Google reports the organizer cancelled the meeting; the sync feed publishes one refresh.
    mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone,
      accounts: board.accounts.map(account => ({ ...account, events: account.events.map(item => ({ ...item, status: "cancelled" })) })) }));
    act(() => notifyCalendarChanged("owner"));
    await waitFor(() => expect(mocks.boardDay.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Client call/ })).toBeNull());
    expect(screen.getByRole("heading", { name: /22 October/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show schedule for second@example.com" })).toBeInTheDocument();
    expect(mocks.boardDay.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ date: "2026-10-22" }));
  });

  it("falls back to every calendar when the chosen account disconnects", async () => {
    const view = render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    openMenu(/Show schedule for/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /third@example.com/ }));
    expect(screen.getByRole("button", { name: "Show schedule for third@example.com" })).toBeInTheDocument();
    view.rerender(page({ ...status, accounts: status.accounts.filter(account => account.account_id !== "third") }));
    expect(await screen.findByRole("button", { name: "Show schedule for All calendars" })).toBeInTheDocument();
  });

  it("keeps the Schedule focused on meetings and collapsed Find free time", async () => {
    render(page());
    await screen.findByRole("button", { name: /^Planning review/ });
    // Find free time is collapsed by default (Screenshot 7) and expands cleanly on click.
    expect(screen.queryByRole("region", { name: "Free time" })).toBeNull();
    const toggle = screen.getByRole("button", { name: /Find free time/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Free time" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Calendar view" })).toBeNull();
    const picker = within(screen.getByRole("region", { name: "Free time" }));
    for (const name of ["Previous day", "Next day"]) expect(picker.getByRole("button", { name })).toBeVisible();
    for (const gone of ["Go to today", "Protect 2h focus"]) expect(screen.queryByRole("button", { name: gone })).toBeNull();
    expect(screen.queryByText(/GMT|UTC/)).toBeNull();
    expect(screen.queryByText("Calendars used for free time")).toBeNull();
    const duration = picker.getByRole("combobox", { name: "Duration" });
    fireEvent.click(duration);
    expect((await screen.findAllByRole("option")).map(option => option.textContent))
      .toEqual(["15 min", "30 min", "1 hr", "90 min", "2 hr", "3 hr"]);
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    expect(duration).toHaveAttribute("aria-expanded", "false");
    expect(duration).toHaveTextContent("30 min");
    expect(screen.queryByText(/Asia\/Calcutta/)).toBeNull();
    expect(screen.queryByRole("button", { name: /update permission/i })).toBeNull();
    expect(mocks.boardDay).toHaveBeenCalledWith(expect.objectContaining({ durationMinutes: 15 }));
  });

  // First frame vs settled frame: while the day loads, the placeholder is the
  // timeline card itself, and the Schedule hero banner shows the live meeting count + earliest time.
  it("loads the day inside the timeline card and shows summary in the Schedule hero banner", async () => {
    let finish: (value: CalendarBoardDay) => void = () => {};
    mocks.boardDay.mockImplementation(() => new Promise<CalendarBoardDay>(resolve => { finish = resolve; }));
    render(page());
    const loading = await screen.findByRole("status", { name: "Checking all connected calendars" });
    expect(loading.querySelector("[data-calendar-timeline-skeleton]")).not.toBeNull();
    expect(loading.querySelector("ul li")).toBeNull();
    // Plain subtitle under "Today's schedule" is removed; summary lives inside the hero banner.
    expect(document.querySelector("[data-calendar-agenda-summary]")).toBeNull();
    const banner = document.querySelector('[data-calendar-hero-banner="schedule"]');
    expect(banner?.querySelector("[data-calendar-summary]")).not.toBeNull();
    // The illustration is already painted before the pending read completes.
    const artwork = banner?.querySelector('[data-calendar-art="pencil-in"]');
    expect(artwork).toBeInTheDocument();
    expect(banner?.querySelector("img, image")).toBeNull();
    await act(async () => { finish({ ...board, time_zone: calendarTimeZone() }); });
    await screen.findByRole("button", { name: /^Planning review/ });
    expect(banner?.textContent).toMatch(/meeting/);
    expect(banner?.textContent).toMatch(/First at /);
    expect(document.querySelector('[data-calendar-hero-banner="schedule"] [data-calendar-art="pencil-in"]')).toBe(artwork);
    expect(document.querySelector("[data-event] > i")).toBeNull();
    fireEvent.click(within(banner as HTMLElement).getByRole("button", { name: /First at / }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Planning review");
    expect(document.querySelector("[data-calendar-timeline-skeleton]")).toBeNull();
    expect(document.querySelector("[data-calendar-timeline]")).not.toBeNull();
  });

  it("binds a standalone Meet Join link to the event's calendar account", async () => {
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], checked_at: board.checked_at, events: [{ ...meetingA, conference_url: "https://meet.google.com/abc-defg-hij" }] }] });
    render(page());
    await openMeeting("Planning review");
    const join = await screen.findByRole("link", { name: "Join with Google Meet" });
    expect(join).toHaveAttribute("href", "https://accounts.google.com/AccountChooser?Email=default%40example.com&continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij%3Fauthuser%3Ddefault%2540example.com");
    expect(join.closest("button")).toBeNull();
    expect(join).toHaveAccessibleName("Join with Google Meet");
    expect(within(join).getByText("Join")).toBeVisible();
    expect(screen.queryByText(/Awaiting your response/i)).toBeNull();
  });

  it("binds native Join to the selected event, preserves the Meet chooser and rejects a late ended event", async () => {
    mocks.nativeEnabled = true;
    const node = page();
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [{ ...meetingA, conference_url: "https://zoom.us/j/123" }] }] });
    const view = render(node);
    await screen.findByRole("button", { name: /^Planning review/ });
    const joinAction = () => {
      const projection = mocks.nativeProjection.mock.calls.at(-1)![0] as Parameters<typeof import("@/components/calendar/native-calendar-workspace").NativeCalendarLayer>[0];
      return projection.sections.flatMap(section => section.rows).find(row => row.label === "Planning review")!.inlineActions!.find(action => action.label === "Join")!;
    };
    const zoom = joinAction();
    expect(zoom.web).toBe(false);
    expect(mocks.openBrowser).not.toHaveBeenCalled();
    await act(async () => { await zoom.run!(); });
    expect(mocks.openBrowser).toHaveBeenCalledTimes(1);
    expect(mocks.openBrowser).toHaveBeenCalledWith({ url: "https://zoom.us/j/123" });
    vi.setSystemTime(new Date(`${date}T11:01:00Z`));
    await act(async () => { await zoom.run!(); });
    expect(mocks.openBrowser).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(`${date}T08:00:00Z`));
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [{ ...meetingA, conference_url: "https://meet.google.com/abc-defg-hij" }] }] });
    // The page forgets every copy with the connection it belonged to.
    act(() => forgetCalendarCopies("owner"));
    view.rerender(cloneElement(node, { connectionRevision: 1 }));
    await screen.findByRole("button", { name: /^Planning review/ });
    const meet = joinAction();
    expect(meet.web).toBe(false);
    await act(async () => { await meet.run!(); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.openBrowser).toHaveBeenCalledTimes(2);
    const meetUrl = new URL((mocks.openBrowser.mock.calls[1][0] as { url: string }).url);
    expect(meetUrl.origin + meetUrl.pathname).toBe("https://accounts.google.com/AccountChooser");
    expect(meetUrl.searchParams.get("Email")).toBe("default@example.com");
    expect(meetUrl.searchParams.get("continue")).toBe("https://meet.google.com/abc-defg-hij?authuser=default%40example.com");
  });

  it("lists occasions apart from meetings and opens their detail dialog", async () => {
    const birthday = { ...event("default", "birthday", "Birthday", "2026-10-21T00:00:00Z", "2026-10-22T00:00:00Z"), event_type: "birthday" };
    const holiday = { ...event("default", "holiday", "Festival", "2026-10-21T00:00:00Z", "2026-10-22T00:00:00Z"), source_calendar_id: "en.indian#holiday@group.v.calendar.google.com" };
    const extra = [2, 3, 4].map(number => event("default", `meeting-${number}`, `Meeting ${number}`, `2026-10-21T${number + 10}:00:00Z`, `2026-10-21T${number + 10}:30:00Z`));
    const populatedDay = { ...board, accounts: [{ ...board.accounts[0], events: [birthday, holiday, { ...meetingA, conference_url: "https://meet.google.com/abc-defg-hij" }, ...extra] }], conflicts: [] };
    mocks.boardDay.mockResolvedValue(populatedDay);
    const node = page({ ...status, accounts: status.accounts.slice(0, 1) });
    const view = render(node);

    // Occasions never count as meetings: four meetings. The holiday sits in the banner; a birthday is not listed on the day.
    await screen.findByRole("button", { name: /^Planning review/ });
    expect(screen.getByText(/^4 meetings/)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").filter(item => item.hasAttribute("data-event"))).toHaveLength(4);
    expect(screen.queryByRole("list", { name: "All-day meetings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Birthday" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Festival/ }));
    const occasions = screen.getByRole("dialog", { name: "Occasions" });
    expect(within(occasions).getByText("Birthday")).toBeInTheDocument();
    expect(within(occasions).getByText("Festival")).toBeInTheDocument();
    expect(occasions.querySelectorAll("[data-kind]")).toHaveLength(2);
    expect(within(occasions).queryByRole("link", { name: "Open in Google Calendar" })).toBeNull();
    expect(within(occasions).queryByText("More details")).toBeNull();
    mocks.boardDay.mockResolvedValue({ ...populatedDay, accounts: populatedDay.accounts.map(account => ({ ...account, events: account.events.filter(item => item.id !== "birthday" && item.id !== "holiday") })) });
    view.rerender(cloneElement(node, { connectionRevision: 1 }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Occasions" })).toBeNull());
    expect(screen.queryByRole("button", { name: /Festival/ })).toBeNull();
    mocks.boardDay.mockResolvedValue(populatedDay);
    view.rerender(cloneElement(node, { connectionRevision: 2 }));
    expect(await screen.findByRole("button", { name: /Festival/ })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Occasions" })).toBeNull();
  });

  it("shows occasions the way Google Calendar does: day, note and calendar, without observance text or a provider link", async () => {
    const holiday = { ...event("default", "diwali", "Diwali/Deepavali", "2026-11-08T00:00:00Z", "2026-11-09T00:00:00Z"), start: { date: "2026-11-08" }, end: { date: "2026-11-09" }, source_calendar_id: "en.indian#holiday@group.v.calendar.google.com", calendar_name: "Holidays in India", description: "Public holiday" };
    const observance = { ...event("default", "naraka", "Naraka Chaturdasi", "2026-11-08T00:00:00Z", "2026-11-09T00:00:00Z"), start: { date: "2026-11-08" }, end: { date: "2026-11-09" }, source_calendar_id: "en.indian#holiday@group.v.calendar.google.com", calendar_name: "Holidays in India", description: "Observance\nTo hide observances, go to Google Calendar Settings > Holidays in India" };
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [holiday, observance] }], conflicts: [] });
    render(page({ ...status, accounts: status.accounts.slice(0, 1) }));
    fireEvent.click(await screen.findByRole("button", { name: "Diwali/Deepavali" }));
    const dialog = screen.getByRole("dialog", { name: "Occasions" });
    expect(within(dialog).getAllByText("Sunday, November 8")).toHaveLength(2);
    expect(within(dialog).getByText("Public holiday")).toBeInTheDocument();
    expect(within(dialog).getAllByText("Holidays in India")).toHaveLength(2);
    expect(within(dialog).queryByText(/observance/i)).toBeNull();
    expect(within(dialog).queryByText("More details")).toBeNull();
    expect(within(dialog).queryByRole("link")).toBeNull();
  });

  it("marks an elapsed event as ended and removes Join from its card and details", async () => {
    vi.setSystemTime(new Date("2026-10-21T12:00:00Z"));
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [{ ...meetingA, conference_url: "https://meet.google.com/abc-defg-hij" }] }] });
    render(page({ ...status, accounts: status.accounts.slice(0, 1) }));
    const open = await screen.findByRole("button", { name: /^Planning review/ });
    const card = open.closest("li")!;
    expect(card).toHaveAttribute("data-ended", "true");
    expect(open).toHaveAccessibleName(/Ended/);
    expect(within(card).queryByRole("link", { name: /Join/ })).toBeNull();
    fireEvent.click(open);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Ended")).toBeInTheDocument();
    expect(within(dialog).queryByRole("link", { name: /Join/ })).toBeNull();
  });

  it("updates the open details when a meeting reaches its end without a board refresh", async () => {
    vi.setSystemTime(new Date("2026-10-21T10:59:00Z"));
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [{ ...meetingA, conference_url: "https://meet.google.com/abc-defg-hij" }] }] });
    const view = render(page({ ...status, accounts: status.accounts.slice(0, 1) }));
    fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
    expect(within(screen.getByRole("dialog")).getByRole("link", { name: "Join with Google Meet" })).toBeInTheDocument();
    vi.setSystemTime(new Date("2026-10-21T11:00:00Z"));
    view.rerender(page({ ...status, accounts: status.accounts.slice(0, 1) }));
    expect(within(screen.getByRole("dialog")).getByText("Ended")).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).queryByRole("link", { name: /Join/ })).toBeNull();
    expect(mocks.boardDay).toHaveBeenCalledOnce();
  });

  it("shows a concise event detail with one account address and the existing response actions", async () => {
    mocks.boardDay.mockResolvedValue({ ...board, accounts: [{ ...board.accounts[0], events: [{
      ...meetingA,
      calendar_name: "default@example.com",
      conference_url: "https://meet.google.com/abc-defg-hij",
      html_link: "https://calendar.google.com/calendar/event?eid=meeting-one",
    }] }], conflicts: [] });
    render(page({ ...status, accounts: status.accounts.slice(0, 1) }));
    fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Planning review" })).toBeInTheDocument();
    expect(within(dialog).getAllByText(/default@example\.com/).length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText(/guests?/)).toBeInTheDocument();
    expect(within(dialog).getByText("Reminder")).toBeInTheDocument();
    const join = within(dialog).getByRole("link", { name: "Join with Google Meet" });
    expect(join).toHaveAttribute("href", "https://accounts.google.com/AccountChooser?Email=default%40example.com&continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij%3Fauthuser%3Ddefault%2540example.com");
    expect(dialog.querySelector("[data-calendar-inspector]")).toContainElement(join);
    expect(within(within(dialog).getByRole("radiogroup", { name: "Going?" })).getAllByRole("radio").map(radio => radio.textContent))
      .toEqual(["Yes", "No", "Maybe"]);
  });

  describe("From One and the meeting workspace", () => {
    const patient = { timeout: 4000 };
    const shown = (name: RegExp | string) => screen.findByRole("heading", { name }, patient);

    it("shows what One chose only after checking it, and drops anything it was never asked about", async () => {
      mocks.readBrief.mockResolvedValue({ model_ran: true, items: [
        { kind: "overlap", headline: "Decide which meeting to keep", detail: "Both want you there.", meeting_refs: ["m1", "m2"] },
        { kind: "focus", headline: "Invented", detail: "", task_ref: "t9", slot: { start_at: "2026-10-21T12:00:00.000Z", end_at: "2026-10-21T12:30:00.000Z" } },
      ] });
      render(page());
      expect(await shown(/2 meetings overlap/)).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: "From One" })).toBeInTheDocument();
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled(), patient);
      // The clash has its own card, so One's finding about it is not said a second time.
      expect(screen.queryByRole("heading", { name: "Decide which meeting to keep" })).toBeNull();
      expect(screen.queryByText("Invented")).toBeNull();
      const request = mocks.readBrief.mock.calls[0]![0].facts;
      expect(request.overlaps).toEqual([["m1", "m2"]]);
      expect(JSON.stringify(request)).not.toContain("organizer-one");
    });

    it("asks One once for the same facts, however often the schedule refreshes", async () => {
      mocks.readBrief.mockResolvedValue({ model_ran: true, items: [{ kind: "overlap", headline: "Decide which meeting to keep", detail: "Both want you there.", meeting_refs: ["m1", "m2"] }] });
      render(page());
      expect(await shown(/2 meetings overlap/)).toBeInTheDocument();
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalledTimes(1), patient);
      const reads = mocks.boardDay.mock.calls.length;
      // The page re-reads the day every minute and after any change; that is not a new question for One.
      act(() => notifyCalendarChanged("owner"));
      await waitFor(() => expect(mocks.boardDay.mock.calls.length).toBeGreaterThan(reads), patient);
      await new Promise(resolve => setTimeout(resolve, 900));
      expect(mocks.readBrief).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("heading", { name: /2 meetings overlap/ })).toBeInTheDocument();
      expect(screen.queryByText("Reading your day…")).toBeNull();
    });

    it("does not ask One until the owner's tasks are known, then asks once with them", async () => {
      // The day already has an overlap, so there is something to ask about before the tasks arrive.
      mocks.readBrief.mockResolvedValue({ model_ran: true, items: [] });
      const view = render(page(status, new Map(), { tasks: [], settled: false }));
      await screen.findByRole("heading", { name: "Oct 2026" });
      await new Promise(resolve => setTimeout(resolve, 900));
      expect(mocks.readBrief).not.toHaveBeenCalled();
      view.rerender(page(status, new Map(), { tasks: [{ id: "task-1", title: "Invite customers", dueDate: date }], settled: true }));
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled(), patient);
      await new Promise(resolve => setTimeout(resolve, 900));
      expect(mocks.readBrief).toHaveBeenCalledTimes(1);
      expect(mocks.readBrief.mock.calls[0]![0].facts.tasks).toHaveLength(1);
    });

    /** What One, or the calendar itself, has to say. Mail requests share the panel, so its sign alone says nothing. */
    const brief = () => document.querySelector("#schedule-brief-message, [data-calendar-clash]");

    /** One account and one meeting: nothing overlaps. */
    const calmDay = () => mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone, accounts: [board.accounts[0]], conflicts: [] }));

    it("shows the schedule and its clash at once, without waiting for One", async () => {
      mocks.readBrief.mockReturnValue(new Promise(() => {}));
      render(page());
      expect(await screen.findByRole("button", { name: /^Planning review/ })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Keep only this: Planning review" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Keep only this: Client call" })).toBeEnabled();
      expect(screen.queryByText("Reading your day…")).toBeNull();
    });

    it("never offers to undo a decline by accepting an unanswered invitation", async () => {
      const remove = vi.spyOn(replies, "removeMeeting").mockResolvedValue("declined");
      try {
        render(page());
        fireEvent.click(await screen.findByRole("button", { name: "Keep only this: Planning review" }));
        fireEvent.click(await screen.findByRole("button", { name: "Keep only this" }));
        expect(await screen.findByText(/Kept Planning review; Client call declined/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      } finally {
        remove.mockRestore();
      }
    });

    it("declines a meeting on every calendar it is on, so its overlap does not come back", async () => {
      const both = { ...meetingB, ical_uid: "client-call" };
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone,
        accounts: board.accounts.map(account => account.account_id === "second" ? { ...account, events: [both] }
          : account.account_id === "third" ? { ...account, events: [{ ...both, id: "copy", account_id: "third", account_email: "third@example.com",
            attendees: [{ email: "third@example.com", self: true, response_status: "needsAction" }] }] } : account) }));
      const remove = vi.spyOn(replies, "removeMeeting").mockResolvedValue("declined");
      try {
        render(page());
        fireEvent.click(await screen.findByRole("button", { name: "Keep only this: Planning review" }));
        fireEvent.click(await screen.findByRole("button", { name: "Keep only this" }));
        await screen.findByText(/Kept Planning review; Client call declined/);
        expect(remove.mock.calls.map(([target]) => [target.accountId, target.event.id])).toEqual([["second", "two"], ["third", "copy"]]);
      } finally {
        remove.mockRestore();
      }
    });

    /** Client call sits on two accounts; `done` are the copies Google already shows as declined. */
    const twoCopies = (done: () => string[]) => mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => {
      const copy = (account: string, id: string) => ({ ...meetingB, id, ical_uid: "client-call", account_id: account, account_email: `${account}@example.com`,
        attendees: [{ email: `${account}@example.com`, self: true, response_status: done().includes(id) ? "declined" : "needsAction" }] });
      return { ...board, date: day, time_zone: timeZone, accounts: board.accounts.map(account => account.account_id === "second" ? { ...account, events: [copy("second", "two")] }
        : account.account_id === "third" ? { ...account, events: [copy("third", "copy")] } : account) };
    });

    // "slow": every read still shows both as waiting, so only what was confirmed here can stop a second decline.
    it.each([["Keep only this", "live"], ["swipe", "live"], ["Keep only this", "slow"], ["swipe", "slow"]])("records each account Google confirms and retries only the rest (%s, %s read)", async (way, read) => {
      const done: string[] = [];
      twoCopies(() => read === "live" ? done : []);
      const remove = vi.spyOn(replies, "removeMeeting").mockImplementation(async ({ event: meeting }) => {
        if (meeting.id === "copy" && remove.mock.calls.length < 3) throw new Error("Calendar refused that.");
        done.push(meeting.id!);
        return "declined";
      });
      const failed = vi.spyOn(morphyToast, "error");
      const ask = async () => {
        if (way === "swipe") {
          fireEvent.keyDown((await screen.findAllByRole("button", { name: /^Client call/ })).find(button => button.closest("[data-calendar-timeline]"))!, { key: "Delete" });
          fireEvent.click(await screen.findByRole("button", { name: "Decline" }));
        } else {
          fireEvent.click(await screen.findByRole("button", { name: "Keep only this: Planning review" }));
          fireEvent.click(await screen.findByRole("button", { name: "Keep only this" }));
        }
      };
      try {
        render(page());
        await ask();
        await waitFor(() => expect(failed).toHaveBeenCalledWith("Client call declined on second@example.com. Calendar refused that.", expect.anything()));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        await waitFor(() => expect(screen.getByRole("button", { name: "Keep only this: Planning review" })).toBeEnabled());
        const reads = mocks.boardDay.mock.calls.length;
        await act(async () => {});
        expect(reads).toBeGreaterThan(1);
        await ask();
        await waitFor(() => expect(remove).toHaveBeenCalledTimes(3));
        expect(remove.mock.calls.map(([target]) => target.event.id)).toEqual(["two", "copy", "copy"]);
        // Both are settled now, whatever the read says.
        await waitFor(() => expect(screen.queryByRole("button", { name: "Keep only this: Planning review" })).toBeNull());
      } finally {
        remove.mockRestore();
        failed.mockRestore();
      }
    });

    it("names the account and the first date when two dates of one series sit on the same time", async () => {
      const dated = (id: string, day: string) => ({ ...meetingB, id, title: "Weekly sync", recurring_event_id: "weekly", ical_uid: "weekly", start: { dateTime: "2026-10-21T10:30:00Z" }, end: { dateTime: "2026-10-21T11:30:00Z" },
        original_start_time: { dateTime: `2026-10-${day}T10:30:00Z` }, attendees: [{ email: "second@example.com", self: true, response_status: "needsAction" }] });
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone,
        accounts: board.accounts.map(account => account.account_id === "second" ? { ...account, events: [dated("moved", "14"), dated("own", "21")] } : { ...account, events: [] }) }));
      const planned = (day: string) => new RegExp(`first planned for Wed,? ${day} Oct, \\d`);
      render(page());
      const keep = await screen.findByRole("button", { name: /^Keep only this: Weekly sync \(first planned for Wed,? 21 Oct/ });
      expect(screen.getByRole("button", { name: /^Keep only this: Weekly sync \(first planned for Wed,? 14 Oct/ })).toBeInTheDocument();
      fireEvent.click(keep);
      const question = await screen.findByRole("alertdialog");
      expect(within(question).getByRole("heading")).toHaveTextContent(planned("21"));
      expect(within(question).getByText(/will be declined on/)).toHaveTextContent(planned("14"));
      expect(within(question).getByText(/will be declined on/)).toHaveTextContent("second@example.com");
      fireEvent.click(within(question).getByRole("button", { name: "Go back" }));
      const swiped = screen.getAllByRole("button", { name: /^Weekly sync/ }).find(button => button.closest("[data-calendar-timeline]"))!;
      fireEvent.keyDown(swiped, { key: "Delete" });
      expect((await screen.findByRole("button", { name: "Decline" })).closest('[role="alertdialog"], [role="dialog"], li')).toHaveTextContent(/first planned for .*, on second@example\.com/);
    });

    it("stops between accounts when someone else signs in, and tells them nothing", async () => {
      twoCopies(() => []);
      publishValidatedAuthSessionOwner("owner");
      const remove = vi.spyOn(replies, "removeMeeting").mockImplementation(async () => { publishValidatedAuthSessionOwner("someone-else"); return "declined"; });
      const failed = vi.spyOn(morphyToast, "error");
      try {
        render(page());
        fireEvent.click(await screen.findByRole("button", { name: "Keep only this: Planning review" }));
        await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Keep only this" })); });
        expect(remove).toHaveBeenCalledOnce();
        expect(failed).not.toHaveBeenCalled();
        expect(screen.queryByText(/Kept Planning review/)).toBeNull();
      } finally {
        publishValidatedAuthSessionOwner(null);
        remove.mockRestore();
        failed.mockRestore();
      }
    });

    it("draws nothing when One has nothing to suggest", async () => {
      calmDay();
      mocks.readBrief.mockResolvedValue({ model_ran: true, items: [] });
      render(page(status, new Map(), { tasks: [{ id: "task-1", title: "Invite customers", dueDate: date }] }));
      expect(await screen.findByRole("button", { name: /^Planning review/ })).toBeInTheDocument();
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled(), patient);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(brief()).toBeNull();
      expect(screen.queryByText("Reading your day…")).toBeNull();
    });

    it("draws nothing when One cannot answer and the calendar has no plain fact to show", async () => {
      // One meeting, nothing overlapping, and a task for One to read: it is asked, and it fails.
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone, accounts: [board.accounts[0]], conflicts: [] }));
      mocks.readBrief.mockRejectedValue(new Error("model unavailable"));
      render(page(status, new Map(), { tasks: [{ id: "task-1", title: "Invite customers", dueDate: date }] }));
      expect(await screen.findByRole("button", { name: /^Planning review/ })).toBeInTheDocument();
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled(), patient);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(brief()).toBeNull();
      expect(screen.queryByText(/aren’t available right now/)).toBeNull();
    });

    it("still offers the choice on a clash when One is unavailable, without repeating it", async () => {
      mocks.readBrief.mockRejectedValue(new Error("model unavailable"));
      render(page());
      expect(await shown(/2 meetings overlap/)).toBeInTheDocument();
      await waitFor(() => expect(mocks.readBrief).toHaveBeenCalled(), patient);
      expect(screen.queryByText("Two meetings overlap")).toBeNull();
    });

    it("remembers which task a Focus block is for only after Google confirms the booking", async () => {
      const task = { id: "task-1", title: "Invite customers", dueDate: date };
      mocks.readBrief.mockImplementation(async ({ facts }: { facts: { tasks: { slots: { start_at: string; end_at: string }[] }[] } }) => ({ model_ran: true, items: [
        { kind: "focus", headline: "Protect time for the invites", detail: "", task_ref: "t1", slot: facts.tasks[0]!.slots[0]! },
      ] }));
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone, accounts: [{ ...board.accounts[0], events: [], free_windows: board.shared_free_windows }], conflicts: [] }));
      mocks.executeProposal.mockResolvedValue({ action: "create", event: { id: "created-event", event_ref: "ref-1", title: "Invite customers", start: { dateTime: "2026-10-21T12:00:00Z" }, end: { dateTime: "2026-10-21T12:30:00Z" } } });
      render(page({ ...status, accounts: status.accounts.slice(0, 1) }, new Map(), { tasks: [task] }));
      await shown("Protect time for the invites");
      fireEvent.click(screen.getByRole("button", { name: "Review time" }));
      const dialog = await screen.findByRole("dialog", { name: "Schedule meeting" }, patient);
      expect(mocks.taskActions.recordFocusBlock).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Schedule meeting" }));
      await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledOnce(), patient);
      await waitFor(() => expect(mocks.taskActions.recordFocusBlock, within(dialog).queryByRole("alert")?.textContent).toHaveBeenCalledOnce(), patient);
      expect(mocks.taskActions.recordFocusBlock).toHaveBeenCalledWith("task-1", expect.objectContaining({ eventRef: "ref-1", start: "2026-10-21T12:00:00Z", end: "2026-10-21T12:30:00Z", status: "confirmed" }));
    });

    it("remembers nothing when the booking was not confirmed", async () => {
      mocks.readBrief.mockImplementation(async ({ facts }: { facts: { tasks: { slots: { start_at: string; end_at: string }[] }[] } }) => ({ model_ran: true, items: [
        { kind: "focus", headline: "Protect time for the invites", detail: "", task_ref: "t1", slot: facts.tasks[0]!.slots[0]! },
      ] }));
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone, accounts: [{ ...board.accounts[0], events: [], free_windows: board.shared_free_windows }], conflicts: [] }));
      mocks.executeProposal.mockRejectedValue(new Error("Google refused"));
      render(page({ ...status, accounts: status.accounts.slice(0, 1) }, new Map(), { tasks: [{ id: "task-1", title: "Invite customers", dueDate: date }] }));
      await shown("Protect time for the invites");
      fireEvent.click(screen.getByRole("button", { name: "Review time" }));
      const dialog = await screen.findByRole("dialog", { name: "Schedule meeting" }, patient);
      fireEvent.click(within(dialog).getByRole("button", { name: "Schedule meeting" }));
      await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalled(), patient);
      expect(mocks.taskActions.recordFocusBlock).not.toHaveBeenCalled();
    });

    it("marks only the selected account's matching series follow-up done", async () => {
      const recurring = { ...meetingA, recurring_event_id: "growth-sync" };
      mocks.boardDay.mockImplementation(async ({ timeZone }) => ({
        ...board, time_zone: timeZone, conflicts: [], accounts: [{ ...board.accounts[0], events: [recurring] }],
      }));
      const task = (id: string, title: string): FollowupTask => {
        const series = [id, "primary", "growth-sync"].join("\u001f");
        return { id, title, series, done: false, item: {
          id, title, type: "automatic", status: "pending", sourceAgent: "calendar", sourceId: null,
          date, time: null, notes: null, link: null, createdAt: board.checked_at, updatedAt: board.checked_at,
          completedAt: null, deletedAt: null,
          meetingFollowup: { series, date, occurrenceRef: id, quote: title, ownerQuote: "You", dueWording: null,
            artifactRef: "notes", revision: null, passageId: "passage", start: 0, end: title.length },
        } };
      };
      const mine = task("default", "Share next steps");
      render(page({ ...status, accounts: status.accounts.slice(0, 1) }, new Map(), {
        followups: [mine, task("second", "Other account task")],
      }));
      fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
      const section = within(await screen.findByLabelText("Still open follow-ups"));
      expect(section.queryByText("Other account task")).toBeNull();
      fireEvent.click(section.getByRole("button", { name: "Mark done" }));
      expect(mocks.taskActions.completeFollowup).toHaveBeenCalledExactlyOnceWith({
        id: mine.id, title: mine.title, followup: mine.item.meetingFollowup,
      });
    });

    it("never reads Mail or meeting notes from the meeting window", async () => {
      const recurring = { ...meetingA, recurring_event_id: "growth-sync", can_manage: true,
        description: 'Review<br><br><a href="https://example.com">costs &amp; dates</a>' };
      mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone, conflicts: [], accounts: [{ ...board.accounts[0], events: [recurring] }] }));
      mocks.fileStates.notes = "available";
      const row = { calendar_id: "primary", id: "one", sources: [], occurrence_id: "o".repeat(64), grant_id: "g".repeat(64), artifact_kinds: ["notes"], availability: { notes: "available" }, file_state: "available" };
      mocks.readLibrary.mockResolvedValue({ meetings: [row], complete: true, calendar_complete: true, next_cursor: null, limitations: [], date, time_zone: "UTC", account_id: "default", checked_events: 1, meeting_file_access: "ready" });
      const view = render(page({ ...status, accounts: status.accounts.slice(0, 1) }));
      fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
      const inspector = await screen.findByRole("region", { name: "Meeting inspector" }).catch(() => screen.findByRole("dialog"));
      for (const finished of [false, true]) {
        if (finished) { vi.setSystemTime(new Date("2026-10-21T11:30:00Z")); view.rerender(page({ ...status, accounts: status.accounts.slice(0, 1) })); }
        expect(screen.queryByText("Meeting workspace")).toBeNull();
        expect(screen.queryByRole("button", { name: /Open notes for|Play recording for/ })).toBeNull();
        expect(screen.queryByTestId("meeting-files")).toBeNull();
        expect(screen.queryByText("Calendar could not complete this request.")).toBeNull();
        expect(mocks.readWorkspace).not.toHaveBeenCalled();
      }
      expect(within(inspector).queryByRole("button", { name: "Prep brief" })).toBeNull();
      expect(within(inspector).getByRole("heading", { name: "Planning review" })).toBeInTheDocument();
    });
  });
  describe("Schedule timeline, inspector and free time", () => {
    /** A tablet or laptop: the timeline and the inspector share the 880px shell. */
    const wide = () => {
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: query === "(min-width: 768px)", media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
        addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;
      return () => { window.matchMedia = original; };
    };
    /** The wall-clock time an instant has in the zone the page runs in, so these tests hold in any machine time zone. */
    const local = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
    const manageable = () => mocks.boardDay.mockImplementation(async ({ date: day, timeZone }: { date: string; timeZone: string }) => ({ ...board, date: day, time_zone: timeZone,
      accounts: board.accounts.map(account => account.account_id === "default" ? { ...account, events: [{ ...meetingA, can_manage: true }] } : account) }));

    it("never carries an open meeting from Schedule onto Invitations or Insights", async () => {
      const restore = wide();
      try {
        manageable();
        render(page());
        fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
        await screen.findByRole("dialog");
        fireEvent.click(screen.getByRole("button", { name: "Close meeting details" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        fireEvent.click(screen.getByRole("tab", { name: "Invitations" }));
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("tab", { name: "Schedule" }));
        await screen.findByRole("button", { name: /^Planning review/ });
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("tab", { name: "Insights" }));
        expect(screen.queryByRole("dialog")).toBeNull();
      } finally { restore(); }
    });

    it("opens a centered Meeting Detail Dialog (Screenshots 4 & 5) without right-side split view", async () => {
      const restore = wide();
      try {
        manageable();
        const view = render(page());
        const block = await screen.findByRole("button", { name: /^Planning review/ });
        // Timeline stays full width (zero split view) and Find free time is collapsed by default.
        expect(view.container.querySelector('[data-split="true"]')).toBeNull();
        expect(screen.queryByRole("region", { name: "Free time" })).toBeNull();
        fireEvent.click(block);
        const dialog = await screen.findByRole("dialog");
        expect(view.container.querySelector('[data-split="true"]')).toBeNull();
        expect(within(dialog).getByRole("heading", { name: "Planning review" })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Edit Planning review" })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Cancel Planning review" })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Move Planning review" })).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole("button", { name: "Close meeting details" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      } finally { restore(); }
    });

    it("expands Find free time cleanly on click with All calendars checked and Book buttons", async () => {
      const restore = wide();
      try {
        manageable();
        render(page());
        await screen.findByRole("button", { name: /^Planning review/ });
        expect(screen.queryByRole("region", { name: "Free time" })).toBeNull();
        const card = await showFreeTime();
        expect(card.getByRole("combobox", { name: "Duration" })).toBeEnabled();
        expect(firstSlot(card)).toBeEnabled();
        expect(card.queryByRole("button", { name: /Protect/ })).toBeNull();
      } finally { restore(); }
    });

    it("opens the month as a centred Choose date dialog: Cancel keeps the day, a day or Today chooses it", async () => {
      render(page());
      await screen.findByRole("button", { name: /^Planning review/ });
      const month = () => within(screen.getByRole("heading", { level: 2, name: "Oct 2026" })).getByRole("button");
      // The month stays in the banner, even away from today.
      expect(month()).toHaveAttribute("aria-haspopup", "dialog");
      fireEvent.click(month());
      const dialog = await screen.findByRole("dialog", { name: "Choose date" });
      expect(dialog).toHaveAttribute("data-calendar-date-dialog");
      expect(dialog).toHaveAttribute("data-slot", "dialog-content");
      expect(dialog.querySelector('[data-date="2026-10-21"]')).toHaveAttribute("aria-pressed", "true");
      expect(dialog.querySelector('[data-date="2026-10-21"]')).toHaveAttribute("aria-current", "date");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose date" })).toBeNull());
      expect(screen.getByRole("heading", { level: 2, name: "Today's schedule" })).toBeInTheDocument();

      await chooseDate("2026-10-22");
      expect(await screen.findByRole("heading", { level: 2, name: /22 October/ })).toBeInTheDocument();
      expect(month()).toHaveAttribute("aria-haspopup", "dialog");
      const home = screen.getByRole("button", { name: "Today" });
      expect(home).toHaveAttribute("data-calendar-today", "2026-10-21");
      expect(home).toHaveTextContent("21");
      expect(home.parentElement).toContainElement(screen.getByRole("heading", { name: /22 October/ }));
      fireEvent.click(home);
      expect(await screen.findByRole("heading", { level: 2, name: "Today's schedule" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Today" })).toBeNull();
      expect(month()).toHaveAttribute("aria-haspopup", "dialog");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose date" })).toBeNull());
    });

    it("scrolls the days sideways over several weeks and the timeline inside its own fixed frame", async () => {
      const view = render(page());
      await screen.findByRole("button", { name: /^Planning review/ });
      const strip = view.container.querySelector("[data-calendar-day-strip]")!;
      // Weeks either side of today, not a fixed seven; it opts out of the page's own sideways swipe so the strip can glide.
      expect(strip.querySelectorAll("button[data-date]").length).toBeGreaterThan(49);
      expect(strip).toHaveAttribute("data-no-route-swipe");
      expect(strip.querySelector('[data-date="2026-10-21"]')).toHaveAttribute("aria-pressed", "true");
      const scroller = view.container.querySelector("[data-calendar-timeline] [data-calendar-timeline-scroll]")!;
      expect(scroller).toHaveAttribute("aria-label", "Day timeline");
      expect(scroller).toHaveAttribute("tabindex", "0");
      // Initial positioning is immediate. The owner's scroll position survives a re-render.
      expect(scroller.scrollTop).toBeGreaterThan(0);
      scroller.scrollTop = 73;
      view.rerender(page());
      expect(scroller.scrollTop).toBe(73);
    });

    it("lays every account row on one left axis: an icon, the text, then the tick or count", async () => {
      // Two of three accounts, so Add account is offered with its 2/3 count.
      render(page({ ...status, accounts: status.accounts.slice(0, 2) }));
      await screen.findByRole("button", { name: /^Planning review/ });
      openMenu(/Show schedule for All calendars/);
      const menu = await screen.findByRole("menu");
      const rows = Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
      expect(rows.map(row => row.textContent)).toEqual([
        expect.stringContaining("All calendars"), expect.stringContaining("default@example.com"), expect.stringContaining("second@example.com"),
        expect.stringContaining("Add account"), "Manage calendars",
      ]);
      for (const row of rows) {
        // Every row, Manage calendars included, starts with the same icon slot, then a text column that may shrink.
        // The ripple host is an absolute overlay Morphy adds to every pressable row; it takes no part in the row's layout.
        const parts = Array.from(row.children).filter(child => !/morphy-ripple-host/.test(child.className));
        const classes = parts.map(child => child.className);
        expect(classes.some(name => /slot/.test(name))).toBe(true);
        expect(classes.some(name => /stack/.test(name))).toBe(true);
        // A row with no tick or count ends with its text, so nothing can float the text to the middle.
        expect(parts.at(-1)!.className).toMatch(/accessory|count|stack/);
      }
      const lastOf = (row: HTMLElement) => Array.from(row.children).filter(child => !/morphy-ripple-host/.test(child.className)).at(-1)!.className;
      expect(lastOf(rows[0]!)).toMatch(/accessory/);
      expect(lastOf(rows[1]!)).toMatch(/stack/);
      expect(lastOf(rows[3]!)).toMatch(/count/);
    });

    it("moves the meeting through the centered dialog by reviewing it first, on the meeting's own account, and writes nothing until confirmed", async () => {
      const restore = wide();
      try {
        manageable();
        render(page());
        fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
        const detail = await screen.findByRole("dialog");
        fireEvent.click(within(detail).getByRole("button", { name: "Move Planning review" }));
        const form = within(detail).getByRole("form", { name: "Move meeting" });
        const start = within(form).getByLabelText(/^Start/) as HTMLInputElement;
        fireEvent.change(start, { target: { value: local("2026-10-21T12:00:00.000Z") } });
        await waitFor(() => expect(within(form).getByRole("button", { name: "Move meeting" })).toBeEnabled());
        fireEvent.click(within(form).getByRole("button", { name: "Move meeting" }));
        const dialog = await screen.findByRole("dialog", { name: "Move meeting" });
        await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({
          accountId: "default", startAt: "2026-10-21T12:00:00.000Z", endAt: "2026-10-21T13:00:00.000Z",
          change: expect.objectContaining({ kind: "reschedule", id: "one" }),
        })));
        expect(mocks.executeProposal).not.toHaveBeenCalled();
        fireEvent.click(await within(dialog).findByRole("button", { name: "Confirm move" }));
        await waitFor(() => expect(mocks.executeProposal).toHaveBeenCalledOnce());
      } finally { restore(); }
    });

    it("warns that a new time overlaps a meeting on another connected calendar and blocks the move until it is clear", async () => {
      manageable();
      render(page());
      fireEvent.click(await screen.findByRole("button", { name: /^Planning review/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Move Planning review" }));
      const form = screen.getByRole("form", { name: "Move meeting" });
      const start = within(form).getByLabelText(/^Start/) as HTMLInputElement;
      // 10:30 to 11:30 UTC is exactly Client call, which is on the second account.
      fireEvent.change(start, { target: { value: local("2026-10-21T10:30:00Z") } });
      expect(within(form).getByText(/Overlaps Client call · second@example\.com/)).toBeInTheDocument();
      expect(within(form).getByRole("button", { name: "Move meeting" })).toBeDisabled();
      fireEvent.change(start, { target: { value: local("2026-10-21T14:00:00Z") } });
      expect(within(form).getByText("Free on every connected calendar")).toBeInTheDocument();
      expect(within(form).getByRole("button", { name: "Move meeting" })).toBeEnabled();
      fireEvent.click(within(form).getByRole("button", { name: "Move meeting" }));
      await waitFor(() => expect(mocks.reviewBoardBooking).toHaveBeenCalledWith(expect.objectContaining({
        accountId: "default", startAt: "2026-10-21T14:00:00.000Z", change: expect.objectContaining({ kind: "reschedule", id: "one" }),
      })));
      expect(mocks.executeProposal).not.toHaveBeenCalled();
    });

    it("warns live in the Add dialog when the typed time overlaps another account's meeting", async () => {
      render(page());
      await screen.findByRole("button", { name: /^Planning review/ });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      const dialog = await screen.findByRole("dialog", { name: "Schedule meeting" });
      const type = (value: string) => {
        const start = within(dialog).getByLabelText("Start");
        fireEvent.change(start, { target: { value } });
        fireEvent.keyDown(start, { key: "Enter" });
      };
      type(local("2026-10-21T10:45:00Z"));
      expect(within(dialog).getByRole("status")).toHaveTextContent(/Overlaps (Planning review|Client call)/);
      type(local("2026-10-21T15:00:00Z"));
      expect(dialog.querySelector("[data-calendar-live-clash]")).toBeNull();
    });
  });
});
