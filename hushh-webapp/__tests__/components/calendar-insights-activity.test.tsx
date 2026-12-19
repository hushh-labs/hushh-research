import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarInsightsActivity } from "@/components/calendar/calendar-insights-activity";
import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import type { FollowupTask } from "@/lib/calendar/use-schedule-tasks";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), change: vi.fn(), save: vi.fn(), library: vi.fn(), mail: vi.fn(), open: vi.fn(), wide: false,
}));
vi.mock("@/lib/calendar/use-calendar-split", () => ({ useCalendarSplit: () => mocks.wide, CALENDAR_SPLIT_MIN_WIDTH: 768 }));
vi.mock("@/lib/services/calendar-insights-activity-service", () => ({
  readCalendarActivity: mocks.read, changeCalendarActivity: mocks.change, saveCalendarOutcome: mocks.save,
}));
vi.mock("@/lib/services/calendar-followups-service", () => ({ CalendarFollowupsService: { status: mocks.mail } }));
vi.mock("@/components/calendar/calendar-meeting-files", async importOriginal => ({
  ...await importOriginal<typeof import("@/components/calendar/calendar-meeting-files")>(),
  readLibrary: mocks.library,
  CalendarMeetingFiles: ({ kind }: { kind: string }) => <div data-testid={`meeting-files-${kind}`} />,
}));
vi.mock("@/components/calendar/use-meeting-notes", () => ({ useMeetingNotes: () => ({ status: "idle", workspace: null }) }));

const today = "2026-10-14";
const now = Date.parse("2026-10-14T09:00:00Z");
const zone = "UTC";
const accounts = [
  { account_id: "default", google_email: "primary@example.com", connected: true, status: "connected", access_level: "manage" },
  { account_id: "second", google_email: "second@example.com", connected: true, status: "connected", access_level: "manage" },
] as const;

function meeting(id: string, title: string, accountId: string, start: string, end: string, extra: Partial<InsightEvent> = {}): InsightEvent {
  return {
    id, title, account_id: accountId, calendar_id: "primary",
    account_email: accounts.find(account => account.account_id === accountId)?.google_email,
    start: { dateTime: start }, end: { dateTime: end }, status: "confirmed",
    can_edit: true, revision: "b".repeat(64), ...extra,
  };
}

const design = meeting("design", "Design review", "second", "2026-10-14T10:00:00Z", "2026-10-14T10:30:00Z");
const product = meeting("product", "Product sync", "default", "2026-10-14T10:30:00Z", "2026-10-14T11:00:00Z");
const review = meeting("review", "Weekly review", "default", "2026-10-13T14:00:00Z", "2026-10-13T14:30:00Z", {
  recurring_event_id: "weekly", attendees: [{ email: "manish@hushh.ai", display_name: "Manish" }, { email: "chris@acme.com", display_name: "Chris" }],
});
const release = meeting("release", "Release review", "second", "2026-10-02T10:00:00Z", "2026-10-02T10:30:00Z", {
  status: "cancelled", cancel_reason: "Moved to async", attendees: [{ email: "maya@example.com", display_name: "Maya" }],
});
const planning = meeting("plan", "Planning", "default", "2026-10-02T12:00:00Z", "2026-10-02T12:30:00Z", {
  outcome: "Approve the workspace", attendees: [{ email: "lin@example.com", display_name: "Lin" }],
});

const followup = (done = false): FollowupTask => ({
  id: "task-1", title: "Send Manish the final test results", done, series: "default\u001fprimary\u001fweekly",
  item: {
    date: today, completedAt: null,
    meetingFollowup: { series: "default\u001fprimary\u001fweekly", occurrenceRef: "", date: "2026-10-13" },
  },
} as unknown as FollowupTask);

function workspace(props: Partial<React.ComponentProps<typeof CalendarInsightsActivity>> = {}) {
  return render(<CalendarInsightsActivity userId="owner" accounts={[...accounts]} scope="all" today={today} zone={zone} now={now}
    getIdToken={async () => "firebase-token"} getVaultOwnerToken={() => "owner-token"} {...props} />);
}

describe("Calendar Insights page", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.wide = false;
    vi.stubGlobal("open", mocks.open);
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, memory_complete: true,
      events: mode === "activity" ? accountId === "second" ? [design] : [product, review] : accountId === "second" ? [release] : [planning, review],
    }));
    mocks.library.mockResolvedValue({ meeting_file_access: "missing", meetings: [] });
    mocks.mail.mockResolvedValue({ mail_connected: false, monitoring_enabled: false, scan_state: "off" });
    mocks.save.mockResolvedValue("Decision recorded");
  });

  it("shows the new page and none of the old Insights", async () => {
    workspace();
    expect(await screen.findByText("Weekly review")).toBeVisible();
    // The banner headline comes first; the page's own sections follow unchanged.
    expect(screen.getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual([expect.stringMatching(/pending actions?$|all caught up$/), "After meetings", "Follow-ups", "Past meetings"]);
    expect(screen.getByRole("button", { name: "This week" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByRole("button", { name: /^Notes,/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Recordings,/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^This week, 0 missed/ })).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "Search meetings" })).toBeVisible();
    for (const gone of [/This week at a glance/, /Schedule health/, /Protect 2h focus/, /Deep focus/, /Past & cancelled/]) {
      expect(screen.queryByText(gone)).toBeNull();
    }
  });

  it("keeps the page calm with Calendar alone: no error cards, no sign-in, no new access", async () => {
    const onReconnect = vi.fn();
    workspace({ onReconnect });
    expect(await screen.findByText("Weekly review")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Notes, 1 meeting" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Recordings, No meetings yet" })).toBeVisible();
    expect(onReconnect).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("names a failed calendar while keeping the meetings the healthy one returned", async () => {
    mocks.read.mockImplementation(async ({ accountId }) => {
      if (accountId === "second") throw new Error("expired");
      return { complete: true, next_offset: null, events: [planning] };
    });
    workspace();
    expect(await screen.findByText("Planning")).toBeVisible();
    expect(await screen.findByText(/second@example.com could only be checked in part/)).toBeVisible();
    expect(screen.queryByText("Release review")).toBeNull();
  });

  it("groups past meetings by day, shows what each holds, and searches them", async () => {
    workspace();
    expect(await screen.findByText("Weekly review")).toBeVisible();
    expect(screen.getByRole("heading", { level: 3, name: "Yesterday" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Weekly review, 2:00.*with Manish, Chris/ })).toBeVisible();
    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "Maya" } });
    expect(screen.getByText("Release review")).toBeVisible();
    expect(screen.queryByText("Planning")).toBeNull();
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(screen.getByText("No meetings match that search.")).toBeVisible();
  });

  it("shows eight past meetings first and the rest under See all", async () => {
    const many = Array.from({ length: 11 }, (_, index) => meeting(`m${index}`, `Sync ${index}`, "default",
      `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:00:00Z`, `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:30:00Z`));
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, memory_complete: true, events: accountId === "default" && mode === "history" ? many : [],
    }));
    workspace();
    await screen.findByText("Sync 0");
    expect(screen.getAllByRole("button", { name: /^Sync \d+, / })).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: "See all" }));
    expect(screen.getAllByRole("button", { name: /^Sync \d+, / })).toHaveLength(11);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getAllByRole("button", { name: /^Sync \d+, / })).toHaveLength(8);
  });

  it("puts the next follow-up in From One and closes it from the page", async () => {
    const completeFollowup = vi.fn().mockResolvedValue(undefined);
    workspace({ followups: [followup()], taskActions: { completeFollowup, trackFollowup: vi.fn(), recordFocusBlock: vi.fn() } });
    expect(await screen.findByText("Send Manish the final test results")).toBeVisible();
    expect(screen.getByText(/Weekly review · Due today/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Follow-ups, 1 open" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(completeFollowup).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1", title: "Send Manish the final test results" })));
  });

  it("says so, and does not fail, when the vault is locked and a follow-up is closed", async () => {
    workspace({ followups: [followup()], taskActions: null });
    fireEvent.click(await screen.findByRole("button", { name: "Mark done" }));
    expect(await screen.findByText("Unlock your vault to save this.")).toBeVisible();
  });

  it("opens the meeting a request came from", async () => {
    workspace({ followups: [followup()] });
    fireEvent.click(await screen.findByRole("button", { name: "View request" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Weekly review" })).toBeVisible();
    expect(within(dialog).getByText("Next step")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Draft mail" })).toBeVisible();
  });

  it("opens Notes with the owner's saved outcomes and saves a new one to the selected account", async () => {
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Notes, 1 meeting" }));
    const notes = await screen.findByRole("dialog", { name: "Notes" });
    expect(within(notes).getByRole("searchbox", { name: "Search notes" })).toBeVisible();
    expect(within(notes).getByRole("button", { name: /Choose date/ })).toBeVisible();
    fireEvent.click(within(notes).getByText("Planning"));
    const detail = await screen.findByRole("dialog", { name: "Planning" });
    expect(within(detail).getByText("Approve the workspace")).toBeVisible();
    fireEvent.click(within(detail).getByRole("button", { name: "Edit outcome" }));
    fireEvent.change(within(detail).getByRole("textbox", { name: "Meeting outcome" }), { target: { value: "Decision recorded" } });
    fireEvent.click(within(detail).getByRole("button", { name: "Save outcome" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default" }), planning, "2026-10-02", "Decision recorded"));
    expect(await screen.findByText("Outcome saved.")).toBeVisible();
  });

  it("opens This week with what Calendar can confirm and what was closed", async () => {
    workspace({ followups: [{ ...followup(true), item: { date: today, completedAt: "2026-10-14T07:00:00Z", meetingFollowup: { series: "s", occurrenceRef: "", date: "2026-10-13" } } } as unknown as FollowupTask] });
    fireEvent.click(await screen.findByRole("button", { name: /^This week, / }));
    const dialog = await screen.findByRole("dialog", { name: "This week" });
    expect(within(dialog).getByText(/Recovery never removes a miss\./)).toBeVisible();
    expect(within(dialog).getByRole("heading", { name: "Scheduling time" })).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Daily sync" }));
    expect(within(dialog).getByRole("heading", { name: "Daily sync" })).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Attendance" }));
    expect(within(dialog).getByRole("heading", { name: "Attendance" })).toBeVisible();
  });

  it("counts recordings and notes only from accounts that already allowed them", async () => {
    mocks.library.mockImplementation(async (_user: string, accountId: string, day: string) => accountId === "default" && day === "2026-10-13"
      ? { meeting_file_access: "ready", meetings: [{ ...review, id: "review", calendar_id: "primary", sources: [], artifact_kinds: ["recording", "notes"] }] }
      : { meeting_file_access: accountId === "default" ? "ready" : "missing", meetings: [] });
    workspace();
    expect(await screen.findByRole("button", { name: "Recordings, 1 meeting" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Weekly review.*/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Recordings, 1 meeting" }));
    const dialog = await screen.findByRole("dialog", { name: "Recordings" });
    expect(within(dialog).getByRole("heading", { name: "Pinned series" })).toBeVisible();
  });

  it("drafts mail in One when Mail is already connected, and in the owner's own mail app otherwise", async () => {
    const onChat = vi.fn();
    mocks.mail.mockResolvedValue({ mail_connected: true, monitoring_enabled: true, scan_state: "complete" });
    const view = workspace({ followups: [followup()], followupsAvailable: true, onChat });
    fireEvent.click(await screen.findByRole("button", { name: "View request" }));
    await waitFor(() => expect(mocks.mail).toHaveBeenCalled());
    fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: "Draft mail" }));
    await waitFor(() => expect(onChat).toHaveBeenCalledWith(expect.stringContaining("Send Manish the final test results")));
    view.unmount();

    mocks.mail.mockResolvedValue({ mail_connected: false, monitoring_enabled: false, scan_state: "off" });
    workspace({ followups: [followup()], followupsAvailable: true, onChat });
    fireEvent.click(await screen.findByRole("button", { name: "View request" }));
    fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: "Draft mail" }));
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith(expect.stringMatching(/^mailto:/), "_self"));
  });
});
