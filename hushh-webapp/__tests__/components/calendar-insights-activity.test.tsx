import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarInsightsActivity } from "@/components/calendar/calendar-insights-activity";
import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";

const mocks = vi.hoisted(() => ({ read: vi.fn(), change: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/services/calendar-insights-activity-service", () => ({
  readCalendarActivity: mocks.read, changeCalendarActivity: mocks.change, saveCalendarOutcome: mocks.save,
}));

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

const design = meeting("design", "Design review", "second", "2026-10-14T10:00:00Z", "2026-10-14T10:30:00Z", {
  attendees: [{ email: "maya@example.com", display_name: "Maya" }, { email: "lin@example.com", display_name: "Lin" }],
});
const product = meeting("product", "Product sync", "default", "2026-10-14T10:30:00Z", "2026-10-14T11:00:00Z");
const release = meeting("release", "Release review", "second", "2026-10-02T10:00:00Z", "2026-10-02T10:30:00Z", {
  status: "cancelled", cancel_reason: "Moved to async", attendees: [{ email: "maya@example.com", display_name: "Maya" }],
});
const planning = meeting("plan", "Planning", "default", "2026-10-02T12:00:00Z", "2026-10-02T12:30:00Z", {
  outcome: "Approve the workspace", attendees: [{ email: "lin@example.com", display_name: "Lin" }],
});

function workspace(coverageLimited = false) {
  return render(<CalendarInsightsActivity userId="owner" accounts={[...accounts]} scope="all" today={today} zone={zone} now={now} coverageLimited={coverageLimited}
    getIdToken={async () => "firebase-token"} getVaultOwnerToken={() => "owner-token"} />);
}

describe("Calendar Insights Calendar-only workspace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, memory_complete: true,
      events: mode === "activity" ? accountId === "second" ? [design] : [product] : accountId === "second" ? [release] : [planning],
    }));
    mocks.change.mockResolvedValue({ action: "reschedule" });
    mocks.save.mockResolvedValue("Decision recorded");
  });

  it("names a failed calendar while retaining healthy history and disabling unsafe focus booking", async () => {
    mocks.read.mockImplementation(async ({ accountId }) => {
      if (accountId === "second") throw new Error("expired");
      return { complete: true, next_offset: null, events: [planning] };
    });
    workspace();
    expect(await screen.findByText("Planning")).toBeVisible();
    expect(await screen.findByText(/second@example.com could only be checked in part/)).toBeVisible();
    expect(screen.getByRole("button", { name: /Protect 2h focus/ })).toBeDisabled();
    expect(screen.queryByText("Release review")).toBeNull();
  });

  it("shows weekly and history results while other slices are still pending", async () => {
    let finishActivity!: (value: unknown) => void;
    let finishHistory!: (value: unknown) => void;
    const activity = new Promise(resolve => { finishActivity = resolve; });
    const history = new Promise(resolve => { finishHistory = resolve; });
    mocks.read.mockImplementation(({ accountId, mode }) => {
      if (accountId === "default") {
        return mode === "activity"
          ? Promise.resolve({ complete: true, next_offset: null, events: [product] })
          : history;
      }
      return mode === "activity" ? activity : Promise.resolve({ complete: true, next_offset: null, events: [release] });
    });
    workspace();
    expect(await screen.findByText("0.5 hrs")).toBeVisible();
    expect(await screen.findByText("Estimate from available calendars")).toBeVisible();
    expect(await screen.findByRole("button", { name: /Wednesday, October 14.*30m meetings/ })).toBeVisible();
    expect(await screen.findByText("Release review")).toBeVisible();
    expect(screen.getByRole("button", { name: /Protect 2h focus/ })).toBeDisabled();
    finishActivity({ complete: true, next_offset: null, events: [design] });
    finishHistory({ complete: false, next_offset: null, events: [planning] });
    expect(await screen.findByText("Planning")).toBeVisible();
    expect(await screen.findByText(/Limited coverage for meeting history/)).toBeVisible();
    expect(screen.getByRole("button", { name: /Protect 2h focus/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Shorten to 25m" })).toBeVisible();
  });

  it("shows checked calendars without allowing a focus write when account inventory is incomplete", async () => {
    workspace(true);
    expect(await screen.findByText("1 hrs")).toBeVisible();
    expect(await screen.findByText("Estimate from available calendars")).toBeVisible();
    expect(screen.getByRole("button", { name: /Protect 2h focus/ })).toBeDisabled();
  });

  it("checks all calendars, names the writable destination, and waits for explicit confirmation", async () => {
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: /Wednesday, October 14.*1h meetings/ }));
    const protect = screen.getByRole("button", { name: /Protect 2h focus/ });
    await waitFor(() => expect(protect).toBeEnabled());
    fireEvent.click(protect);
    const confirmation = screen.getByRole("group", { name: "Confirm focus time" });
    expect(confirmation).toHaveTextContent("primary@example.com");
    expect(mocks.change).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Confirm focus time" }));
    await waitFor(() => expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default" }), {
      kind: "focus", start: Date.parse("2026-10-14T11:00:00Z"), end: Date.parse("2026-10-14T13:00:00Z"),
      day: today, accountIds: ["default", "second"],
    }));
  });

  it("routes shorten, agenda and persisted Undo to the exact account", async () => {
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Shorten to 25m" }));
    expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining({ accountId: "second" }),
      expect.objectContaining({ kind: "shorten", event: design, minutes: 25 }));
    const add = await screen.findByRole("button", { name: "Add agenda" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    fireEvent.change(screen.getByRole("textbox", { name: "Meeting agenda" }), { target: { value: "Review the proposal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save to invite" }));
    expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining({ accountId: "second" }),
      expect.objectContaining({ kind: "agenda", event: design, text: "Review the proposal" }));
  });

  it("restores an account-bound Calendar change from a durable read", async () => {
    const move = { ...design, change: { start_at: "2026-10-14T11:00:00Z",
      end_at: "2026-10-14T11:30:00Z", agent: true, changed_at: "2026-10-13T09:00:00Z" } };
    mocks.read.mockImplementation(async ({ accountId, mode }) => ({
      complete: true, next_offset: null, events: accountId === "second" && mode === "activity" ? [move] : [],
    }));
    workspace();
    expect(await screen.findByText("One changed this")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining({ accountId: "second" }),
      expect.objectContaining({ kind: "undo", event: move, startAt: move.change.start_at, endAt: move.change.end_at }));
  });

  it("searches saved reasons, outcomes, people and civil dates and saves to the selected account", async () => {
    workspace();
    expect(await screen.findByText("Release review")).toBeVisible();
    const search = screen.getByRole("searchbox", { name: "Search past meetings" });
    for (const match of ["async", "Maya"]) {
      fireEvent.change(search, { target: { value: match } });
      expect(screen.getByText("Release review")).toBeVisible();
      expect(screen.queryByText("Planning")).toBeNull();
    }
    fireEvent.change(search, { target: { value: "2 Oct" } });
    expect(screen.getByText("Planning")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Completed" }));
    expect(screen.queryByText("Release review")).toBeNull();
    fireEvent.change(search, { target: { value: "workspace" } });
    // A saved outcome ends in an underlined Edit, inline with its text.
    expect(screen.getByText(/^Outcome: /)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Edit outcome for / }));
    fireEvent.change(screen.getByRole("textbox", { name: "Meeting outcome" }), { target: { value: "Decision recorded" } });
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: "default" }), planning, "2026-10-02", "Decision recorded");
    expect(await screen.findByText("Outcome saved.")).toBeVisible();
  });
});
