import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarInsightsActivity } from "@/components/calendar/calendar-insights-activity";
import { HUSHH_MARK_PATH } from "@/lib/brand/hushh-mark";
import { CacheService } from "@/lib/services/cache-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import type { FollowupTask } from "@/lib/calendar/use-schedule-tasks";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), read: vi.fn(), change: vi.fn(), save: vi.fn(), library: vi.fn(), mail: vi.fn(), open: vi.fn(),
  session: vi.fn(), people: vi.fn(), info: vi.fn(), dismiss: vi.fn(),
}));
vi.mock("@hushh/morphy/ui/morphy", async importOriginal => {
  const actual = await importOriginal<typeof import("@hushh/morphy/ui/morphy")>();
  return { ...actual, morphyToast: { ...actual.morphyToast, info: mocks.info } };
});
vi.mock("sonner", async importOriginal => {
  const actual = await importOriginal<typeof import("sonner")>();
  return { ...actual, toast: Object.assign((...args: Parameters<typeof actual.toast>) => actual.toast(...args), actual.toast, { dismiss: mocks.dismiss }) };
});
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => mocks.session() ?? null }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(),
  scheduleRead: mocks.people,
}));
vi.mock("@/components/gmail/mail-composer", () => ({
  MailComposer: ({ request }: { request: { box: { address: string }; prefill?: { to: string; body: string } } | null }) =>
    request ? <div role="dialog" aria-label="Mail window">
      <span>From {request.box.address}</span><span>To {request.prefill?.to || "nobody yet"}</span><span>{request.prefill?.body}</span>
    </div> : null,
}));
vi.mock("@/lib/services/calendar-insights-activity-service", () => ({
  readCalendarActivity: mocks.read, changeCalendarActivity: mocks.change, saveCalendarOutcome: mocks.save,
}));
vi.mock("@/lib/services/calendar-followups-service", () => ({ CalendarFollowupsService: { status: mocks.mail, list: mocks.list } }));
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
  recurring_event_id: "weekly", organizer: { email: "dana@example.com", displayName: "Dana" }, attendees: [{ email: "manish@hushh.ai", display_name: "Manish" }, { email: "chris@acme.com", display_name: "Chris" }],
});
const release = meeting("release", "Release review", "second", "2026-10-02T10:00:00Z", "2026-10-02T10:30:00Z", {
  status: "cancelled", cancel_reason: "Moved to async", attendees: [{ email: "maya@example.com", display_name: "Maya" }],
});
const planning = meeting("plan", "Planning", "default", "2026-10-02T12:00:00Z", "2026-10-02T12:30:00Z", {
  outcome: "Approve the workspace", attendees: [{ email: "lin@example.com", display_name: "Lin" }],
  attachments: [{ kind: "notes", title: "Planning notes", file_url: "https://docs.google.com/document/d/plan1/edit" }],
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
    mocks.info.mockReturnValue("notice-1");
    CacheService.getInstance().clear();
    vi.stubGlobal("open", mocks.open);
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, memory_complete: true,
      events: mode === "activity" ? accountId === "second" ? [design] : [product, review] : accountId === "second" ? [release] : [planning, review],
    }));
    mocks.library.mockResolvedValue({ meeting_file_access: "missing", meetings: [] });
    mocks.mail.mockResolvedValue({ mail_connected: false, monitoring_enabled: false, scan_state: "off" });
    mocks.save.mockResolvedValue("Decision recorded");
    mocks.people.mockResolvedValue({ people: {} });
  });

  const lane = (address: string) => ({ mailbox: { accountId: address, credentialId: `login-${address}`, email: address } });
  const openReview = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^Weekly review, / }));
    return screen.findByRole("dialog", { name: "Weekly review" });
  };

  it("shows the new page and none of the old Insights", async () => {
    workspace();
    expect(await screen.findByText("Weekly review")).toBeVisible();
    // The banner headline comes first; the page's own sections follow unchanged.
    expect(screen.getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual(["No open tasks", "Past meetings"]);
    expect(screen.getByText("Nothing due today")).toBeVisible();
    expect(screen.getByRole("button", { name: "No open tasks" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByRole("combobox", { name: "Tasks period" })).toHaveTextContent("This week");
    expect(screen.getByRole("button", { name: /^Notes,/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Recordings,/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /^This week ?\d/ })).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search meetings" })).toBeVisible();
    const fromOne = screen.getByRole("region", { name: "From One" });
    const brandMark = fromOne.querySelector("[data-hushh-mark] img");
    expect(brandMark).not.toBeNull();
    expect(brandMark?.getAttribute("src")).toContain(encodeURIComponent(HUSHH_MARK_PATH));
    expect(fromOne.querySelector("#one-shush-face")).toBeNull();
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
    expect(await screen.findByText(/Some meetings may be missing/, {}, { timeout: 3000 })).toBeVisible();
    expect(screen.queryByText("Release review")).toBeNull();
  });

  it("groups past meetings by day, shows what each holds, and searches them", async () => {
    workspace();
    expect(await screen.findByText("Weekly review")).toBeVisible();
    expect(screen.getByRole("heading", { level: 3, name: "Yesterday" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Weekly review, .*2:00.*with Manish, Chris/ })).toBeVisible();
    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "Maya" } });
    expect(screen.getByText("Release review")).toBeVisible();
    expect(screen.queryByText("Planning")).toBeNull();
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(screen.getByText("No meetings match that search.")).toBeVisible();
  });

  it("shows eight past meetings first, then loads more cumulatively preserving search", async () => {
    const many = Array.from({ length: 23 }, (_, index) => meeting(`m${index}`, `Sync ${index}`, "default",
      `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:00:00Z`, `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:30:00Z`,
      { attendees: [{ email: "lin@example.com", display_name: "Lin" }] }));
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, memory_complete: true, events: accountId === "default" && mode === "history" ? many : [],
    }));
    workspace();
    await screen.findByText("Sync 0");
    const cards = () => screen.getAllByRole("button", { name: /^Sync \d+, / });
    expect(cards()).toHaveLength(8);
    expect(screen.queryByRole("navigation", { name: "Past meetings pages" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more (15 remaining)" }));
    expect(cards()).toHaveLength(18);
    fireEvent.click(screen.getByRole("button", { name: "Load more (5 remaining)" }));
    expect(cards()).toHaveLength(23);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search meetings" }), { target: { value: "Sync 1" } });
    expect(screen.getAllByRole("button", { name: /^Sync 1/ }).length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search meetings" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(cards()).toHaveLength(8);
  });

  it("does not retry healthy Calendar pages or warn when only optional receipts failed", async () => {
    mocks.read.mockResolvedValue({ complete: true, memory_complete: false, next_offset: null, events: [] });
    workspace();
    expect(await screen.findByText("No past meetings in this window.")).toBeVisible();
    expect(screen.queryByText(/could only be checked in part/)).toBeNull();
    const pages = mocks.read.mock.calls.map(([input]) => [input.accountId, input.mode].join(":"));
    expect(pages.length).toBe(new Set(pages).size);
  });

  it("reads again once, quietly, when a first read comes back partial, and only warns if it stays partial", async () => {
    const calls: Record<string, number> = {};
    mocks.read.mockImplementation(async ({ accountId, mode }) => {
      const key = `${accountId}:${mode}`;
      calls[key] = (calls[key] ?? 0) + 1;
      return { complete: mode !== "history" || accountId !== "default" || calls[key] > 1, next_offset: null, memory_complete: true, events: [] };
    });
    workspace();
    expect(await screen.findByText("No past meetings in this window.", {}, { timeout: 3000 })).toBeVisible();
    expect(calls["default:history"]).toBe(2);
    expect(screen.queryByText(/could only be checked in part/)).toBeNull();
    expect(screen.queryByText("Some meeting history could not be checked.")).toBeNull();
  });

  it.each([
    [429, "calendar_rate_limited", false],
    [503, "calendar_unavailable", true],
  ])("retries a %s answer on its own only when waiting can help (%s)", async (status, reason, retried) => {
    mocks.read.mockRejectedValue(new GoogleCalendarError("Calendar is busy.", reason, status));
    workspace();
    await new Promise(resolve => setTimeout(resolve, 1_600));
    // Two calendars, each read once for activity and once for history. "Slow down" is left for Retry.
    const first = 4;
    if (retried) await waitFor(() => expect(mocks.read.mock.calls.length).toBeGreaterThan(first));
    else expect(mocks.read).toHaveBeenCalledTimes(first);
  });

  it("puts the next follow-up in From One and closes it from the page", async () => {
    const completeFollowup = vi.fn().mockResolvedValue(undefined);
    workspace({ followups: [followup()], taskActions: { completeFollowup, trackFollowup: vi.fn(), recordFocusBlock: vi.fn() } });
    expect(await screen.findByText("Send Manish the final test results")).toBeVisible();
    expect(screen.getByText(/Weekly review · Due today/)).toBeVisible();
    expect(screen.getByRole("button", { name: "My actions, 1 open" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(completeFollowup).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1", title: "Send Manish the final test results" })));
  });

  it("says so, and does not fail, when the vault is locked and a follow-up is closed", async () => {
    workspace({ followups: [followup()], taskActions: null });
    fireEvent.click(await screen.findByRole("button", { name: "Mark done" }));
    expect(await screen.findByText("Unlock your vault to save this.")).toBeVisible();
  });

  it("opens a request with its meeting, and the meeting with only guests when it has no files", async () => {
    mocks.library.mockResolvedValue({ meeting_file_access: "ready", meetings: [] });
    workspace({ followups: [followup()] });
    fireEvent.click(await screen.findByRole("button", { name: "View request" }));
    const request = await screen.findByRole("dialog", { name: "Send Manish the final test results" });
    expect(within(request).getByText("From Weekly review · 13 Oct")).toBeVisible();
    expect(within(request).getByRole("button", { name: "Draft mail" })).toBeVisible();
    fireEvent.click(within(request).getByRole("button", { name: "View meeting" }));
    const detail = await screen.findByRole("dialog", { name: "Weekly review" });
    expect(within(detail).getByRole("heading", { name: "2 guests" })).toBeVisible();
    expect(within(detail).getByText("manish@hushh.ai")).toBeVisible();
  });

  it("opens notes in a new tab with a download, and keeps the meeting view to guests and files", async () => {
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Notes, 1 meeting" }));
    const notes = await screen.findByRole("dialog", { name: "Notes" });
    expect(within(notes).getByRole("searchbox", { name: "Search notes" })).toBeVisible();
    const open = within(notes).getByRole("link", { name: /^Planning/ });
    expect(open).toHaveAttribute("target", "_blank");
    expect(open.getAttribute("href")).toContain("https://docs.google.com/document/d/plan1/edit");
    expect(within(notes).getByRole("link", { name: "Download Planning notes from Planning" }).getAttribute("href")).toContain("export?format=pdf");
    fireEvent.click(within(notes).getByRole("button", { name: "Close" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Planning, / }));
    const detail = await screen.findByRole("dialog", { name: "Planning" });
    expect(within(detail).getByRole("link", { name: "Open Planning notes" })).toBeVisible();
    expect(within(detail).getByRole("link", { name: "Download Planning notes" })).toBeVisible();
    for (const gone of [/Approve the workspace/, /outcome/i, /Transcript/, /Shared files/, /^Pin$/, /Gmail/]) expect(within(detail).queryByText(gone)).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("filters past meetings without exposing attendee names as filters", async () => {
    workspace();
    await screen.findByText("Weekly review");
    const filters = within(screen.getByRole("group", { name: "Past meeting filters" }));
    expect(filters.getAllByRole("button").map(b => b.textContent)).toEqual(["All", "Notes", "Recordings", "Cancelled"]);
    fireEvent.click(filters.getByText("Cancelled"));
    expect(screen.queryByText("Weekly review")).toBeNull();
    fireEvent.click(filters.getByText("All"));
    expect(screen.getByText("Weekly review")).toBeVisible();
  });

  it("keeps a capped archive out of the retry path and shows the latest 30 per library", async () => {
    const events = Array.from({ length: 35 }, (_, i) => {
      const start = now - (i + 1) * 86400000;
      return meeting(String(i), "Session " + i, "default", new Date(start).toISOString(), new Date(start + 1800000).toISOString(),
        { attachments: [{ kind: "notes", file_url: "https://docs.google.com/document/d/n" + i + "/edit" },
          { kind: "recording", file_url: "https://drive.google.com/file/d/r" + i + "/view" }] });
    });
    mocks.read.mockImplementation(async ({ mode }) => ({ complete: mode === "activity", page_limited: mode === "history",
      events: mode === "history" ? events : [], next_offset: 1, memory_complete: true }));
    workspace({ scope: "default", accounts: [accounts[0]] });
    fireEvent.click(await screen.findByRole("button", { name: "Notes, 30 meetings" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Notes" }));
    expect(dialog.getAllByRole("listitem")).toHaveLength(30);
    expect(dialog.getByText("Session 0")).toBeVisible();
    expect(dialog.queryByText("Session 30")).toBeNull();
    expect(screen.queryByText(/Some meetings may be missing/)).toBeNull();
    expect(mocks.read).toHaveBeenCalledTimes(2);
    fireEvent.click(dialog.getByRole("button", { name: "Choose date" }));
    fireEvent.click(await screen.findByRole("button", { name: /Previous month, September/ }));
    fireEvent.click(screen.getByRole("button", { name: /Tuesday, 1 September 2026/ }));
    await waitFor(() => expect(mocks.read).toHaveBeenLastCalledWith(expect.objectContaining({
      today: "2026-09-01", accountId: "default", mode: "activity",
    })));
    expect(dialog.queryByText("Session 0")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Latest 30" }));
    expect(dialog.getAllByRole("listitem")).toHaveLength(30);
  });

  it("offers a single connector link when Mail is disconnected", async () => {
    workspace({ scope: "default", followupsAvailable: true });
    fireEvent.click(await screen.findByRole("button", { name: "Mail follow-ups" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Follow-ups" }));
    expect(dialog.getByText("Connect Mail to see your follow-ups.")).toBeVisible();
    expect(dialog.getByRole("link", { name: "Connect Mail" })).toHaveAttribute("href", expect.stringContaining("gmail"));
    expect(dialog.queryByText(/Nothing open/)).toBeNull();
  });

  it("counts recordings and notes only from accounts that already allowed them", async () => {
    mocks.library.mockImplementation(async (_user: string, accountId: string, day: string, _zone: string, _token: unknown, _signal: unknown, days = 1) =>
      accountId === "default" && (day === "2026-10-13" || (day === "2026-10-14" && days >= 2))
        ? { meeting_file_access: "ready", meetings: [{ ...review, id: "review", calendar_id: "primary", sources: [], artifact_kinds: ["recording", "notes"] }] }
        : { meeting_file_access: accountId === "default" ? "ready" : "missing", meetings: [] });
    workspace();
    expect(await screen.findByRole("button", { name: "Recordings, 1 meeting" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Weekly review.*/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Recordings, 1 meeting" }));
    const dialog = await screen.findByRole("dialog", { name: "Recordings" });
    expect(within(dialog).getByRole("searchbox", { name: "Search recordings" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Connect Google Drive for second@example.com" })).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: /^Weekly review/ }));
    expect(await screen.findByTestId("meeting-files-recording")).toBeVisible();
    expect(screen.queryByLabelText("Recording playback")).toBeNull();
  });

  it("names the page while its count is on the way, with no placeholder where the number will be", async () => {
    mocks.mail.mockReturnValue(new Promise(() => undefined));
    workspace({ followupsAvailable: true });
    const heading = screen.getByRole("button", { name: "Tasks for you" });
    expect(heading.closest("[data-calendar-summary]")).toHaveTextContent("Tasks for you" + "Checking");
    expect(heading.closest("[data-calendar-summary]")!.querySelector('[role="status"]')).toHaveTextContent(/^Checking$/);
  });

  it("does not claim there is nothing to do while Mail is still catching up", async () => {
    mocks.mail.mockResolvedValue({ mail_connected: true, monitoring_enabled: true, scan_state: "pending" });
    mocks.list.mockResolvedValue({ conversations: [] });
    workspace({ scope: "second", followupsAvailable: true });
    await waitFor(() => expect(mocks.list).toHaveBeenCalledOnce());
    expect(screen.getByText("Checking your follow-ups")).toBeVisible();
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
  });

  it("uses the selected Mail account for the request and honors the existing responsibility field", async () => {
    const onOpenMailRequest = vi.fn();
    mocks.mail.mockResolvedValue({ mail_connected: true, monitoring_enabled: true });
    mocks.list.mockResolvedValue({ conversations: [{ id: "thread", subject: "Partner review", preview_requests: [
      { id: "one", state: "needs_review", title: "Send the draft", category: "document_or_information", responsibility: "owner" },
      { id: "two", state: "pending", title: "Read the draft", responsibility: "other" },
    ] }] });
    workspace({ scope: "second", followupsAvailable: true, onOpenMailRequest, followups: [followup()] });
    expect(await screen.findByText("Send the draft")).toBeVisible();
    expect(mocks.mail.mock.calls.map(call => call[1])).toEqual(["second"]);
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Waiting on others (1)" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "View request" }));
    expect(onOpenMailRequest).toHaveBeenCalledWith("second", "two");
  });

  it("says to connect Drive in one notice, only when a Drive item is opened, and never counts unverified attachment labels", async () => {
    mocks.read.mockResolvedValue({ complete: true, next_offset: null, events: [
      { ...review, attachments: [{ kind: "recording" }, { kind: "notes" }] },
    ] });
    workspace({ scope: "default" });
    await screen.findByText("Weekly review");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Notes, No meetings yet" })).toBeVisible();
    // Opening Insights says nothing on its own.
    expect(mocks.info).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Recordings, No meetings yet" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Recordings" }));
    expect(dialog.getByRole("button", { name: "Connect Google Drive" })).toBeVisible();
    expect(dialog.getByRole("button", { name: "Choose date" })).toBeVisible();
    expect(mocks.info).not.toHaveBeenCalled();
    expect(mocks.library.mock.calls.map(call => call[1])).toEqual(["default"]);
  });

  it("gives an empty Recordings window one next step: update the agent, try again, or schedule a meeting", async () => {
    const onSchedule = vi.fn();
    mocks.library.mockResolvedValue({ meeting_file_access: "ready", meetings: [] });
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /^Recordings, / }));
      return within(await screen.findByRole("dialog", { name: "Recordings" }));
    };
    mocks.read.mockRejectedValue(new GoogleCalendarError("Old agent", "calendar_insights_update_required", 404));
    const outdated = workspace({ scope: "default", onSchedule });
    expect(await screen.findByText("Your private agent needs an update to show past meetings.")).toBeVisible();
    let dialog = await open();
    expect(dialog.getByText("Your private agent needs an update to show your recordings.")).toBeVisible();
    expect(dialog.getByRole("button", { name: "Update agent" })).toBeVisible();
    // Nothing to search yet, so the one button is the only thing to do.
    expect(dialog.queryByRole("searchbox")).toBeNull();
    outdated.unmount();

    mocks.read.mockResolvedValue({ complete: true, next_offset: null, events: [] });
    workspace({ scope: "default", onSchedule });
    dialog = await open();
    expect(await dialog.findByText("No recordings yet. Record your next Google Meet and it will show here.")).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "Schedule a meeting" }));
    expect(onSchedule).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("indexes a duplicate's own calendar and event pair", async () => {
    mocks.library.mockResolvedValue({ meeting_file_access: "ready", meetings: [{
      id: "duplicate", calendar_id: "other", sources: [{ calendar_id: "primary", event_id: "review" }],
      artifact_kinds: ["recording"],
    }] });
    workspace({ scope: "default" });
    expect(await screen.findByRole("button", { name: "Recordings, 1 meeting" })).toBeVisible();
  });

  it("drafts a laid out mail when Mail is connected, and offers to connect Gmail otherwise", async () => {
    const onChat = vi.fn();
    mocks.mail.mockResolvedValue({ mail_connected: true, monitoring_enabled: true, scan_state: "complete" });
    mocks.list.mockResolvedValue({ conversations: [] });
    const view = workspace({ followups: [followup()], followupsAvailable: true, onChat });
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: "View request" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Draft mail" }));
    await waitFor(() => expect(onChat).toHaveBeenCalledWith(expect.stringContaining("Hi Manish and Chris,")));
    expect(onChat).toHaveBeenCalledWith(expect.stringContaining("Best regards,"));
    view.unmount();

    mocks.mail.mockResolvedValue({ mail_connected: false, monitoring_enabled: false, scan_state: "off" });
    workspace({ followups: [followup()], followupsAvailable: true, onChat });
    // Without Drive the meeting still offers a way to ask the organiser, which needs Gmail.
    fireEvent.click(await screen.findByRole("button", { name: /^Weekly review, / }));
    const detail = await screen.findByRole("dialog", { name: "Weekly review" });
    fireEvent.click(await within(detail).findByRole("button", { name: "Ask organiser" }));
    const mailPopup = await screen.findByRole("dialog", { name: "Connect Gmail" });
    expect(within(mailPopup).getByRole("link", { name: "Connect Gmail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
  });

  it("shows each guest's Hussh name and photo, asking about only this meeting's guests", async () => {
    const photoUrl = "https://lh3.googleusercontent.com/a/manish";
    mocks.people.mockResolvedValue({ people: { "manish@hushh.ai": { userId: "manish", displayName: "Manish Rao", photoUrl } } });
    workspace();
    const detail = await openReview();
    expect(await within(detail).findByText("Manish Rao")).toBeVisible();
    expect(detail.querySelector(`[data-photo-url="${photoUrl}"]`)).not.toBeNull();
    // Someone Hussh does not know keeps the calendar's name and an initial, never a drawn face.
    expect(within(detail).getByText("Chris")).toBeVisible();
    expect(detail.querySelector("[data-person-avatar]")).toBeNull();
    // The meeting is named, never the addresses: the server reads its guests itself.
    expect(mocks.people).toHaveBeenCalledWith("people/lookup", { account_id: "default", calendar_id: "primary", event_id: "review" }, expect.anything());
  });

  it("sends no calendar address to the server for a private agent's guest photos", async () => {
    workspace({ privateOwner: true });
    await openReview();
    await waitFor(() => expect(mocks.people).toHaveBeenCalledWith("people/connections", {}, expect.anything()));
    expect(mocks.people).not.toHaveBeenCalledWith("people/lookup", expect.anything(), expect.anything());
  });

  it("asks which address to send from when the meeting's account has no Mail", async () => {
    mocks.session.mockReturnValue({ readableLanes: [lane("personal@example.org")] });
    workspace({ privateOwner: true });
    fireEvent.click(within(await openReview()).getByRole("button", { name: "Ask organiser" }));
    const choice = await screen.findByRole("dialog", { name: "Send from" });
    expect(screen.queryByRole("dialog", { name: "Mail window" })).toBeNull();
    fireEvent.click(within(choice).getByRole("button", { name: "personal@example.org" }));
    const mailWindow = await screen.findByRole("dialog", { name: "Mail window" });
    expect(within(mailWindow).getByText("From personal@example.org")).toBeVisible();
    expect(within(mailWindow).getByText("To dana@example.com")).toBeVisible();
  });

  it("addresses nobody when Calendar names no organiser", async () => {
    mocks.session.mockReturnValue({ readableLanes: [lane("primary@example.com"), lane("personal@example.org")] });
    mocks.read.mockImplementation(async ({ mode }) => ({
      complete: true, next_offset: null, memory_complete: true,
      events: mode === "activity" ? [] : [{ ...review, organizer: undefined }],
    }));
    workspace({ privateOwner: true, scope: "default" });
    fireEvent.click(within(await openReview()).getByRole("button", { name: "Ask by email" }));
    const mailWindow = await screen.findByRole("dialog", { name: "Mail window" });
    expect(within(mailWindow).getByText("From primary@example.com")).toBeVisible();
    expect(within(mailWindow).getByText("To nobody yet")).toBeVisible();
    expect(within(mailWindow).getByText(/^Hi,/)).toBeVisible();
  });
});
