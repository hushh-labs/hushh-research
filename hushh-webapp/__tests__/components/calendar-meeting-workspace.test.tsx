import { render, screen, within, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";

const mocks = vi.hoisted(() => ({ notes: { status: "idle", workspace: null } as { status: string; workspace: unknown } }));
vi.mock("@/components/calendar/use-meeting-notes", () => ({ useMeetingNotes: () => mocks.notes }));
vi.mock("@/components/calendar/calendar-meeting-files", () => ({
  CalendarMeetingFiles: ({ kind, event, date, onFiles }: { kind: string; event: { id: string }; date: string; onFiles?: (files: { notes: string; recording: string; done: boolean }) => void }) => {
    onFiles?.({ notes: "available", recording: "available", done: true });
    return <div data-testid="files" data-kind={kind} data-event={event.id} data-date={date} />;
  },
}));

import { CalendarMeetingWorkspace, historyOccurrences } from "@/components/calendar/calendar-meeting-workspace";
import { monthBefore } from "@/components/calendar/calendar-meeting-detail";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const account = { account_id: "default", google_email: "owner@example.com", connected: true } as unknown as GoogleCalendarAccount;
const at = (day: string, time = "04:00") => `${day}T${time}:00Z`;
const meeting = (id: string, day: string, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary => ({
  account_id: "default", calendar_id: "primary", id, title: "Team stand-up", recurring_event_id: "series-1",
  start: { dateTime: at(day) }, end: { dateTime: at(day, "04:30") }, ...extra,
} as CalendarEventSummary);
const tasks = { followups: [] };
const render1 = (event: CalendarEventSummary, occurrences: CalendarEventSummary[], over: Record<string, unknown> = {}) => render(
  <CalendarMeetingWorkspace userId="owner" account={account} event={event} occurrences={occurrences} zone="UTC" now={NOW} initialKind={null}
    scheduleTasks={tasks} taskActions={null} getIdToken={async () => "token"} {...over} />);

describe("the meeting workspace dates", () => {
  beforeEach(() => { mocks.notes = { status: "idle", workspace: null }; });

  it("reads one calendar month back from today, holding the day to the month's length", () => {
    expect(monthBefore("2026-11-26")).toBe("2026-10-26");
    expect(monthBefore("2026-03-31")).toBe("2026-02-28");
    expect(monthBefore("2026-01-15")).toBe("2025-12-15");
  });

  it("offers real completed occurrences of the last month, ending yesterday, never today or later", () => {
    const series = [
      meeting("old", "2026-10-20"),               // before the month: not offered
      meeting("a", "2026-10-26"), meeting("b", "2026-11-10"), meeting("y", "2026-11-25"),
      meeting("today", "2026-11-26"),             // completed today: not a historical date
      meeting("next", "2026-11-27"),
      meeting("declined", "2026-11-12", { attendees: [{ email: "owner@example.com", self: true, response_status: "declined" }] } as Partial<CalendarEventSummary>),
    ];
    const ids = historyOccurrences(series, series[3]!, NOW, "UTC", "owner@example.com").map(item => item.id);
    expect(ids).toEqual(["a", "b", "y"]);
  });

  it("keeps the exact meeting the person opened, even when it is older than a month", () => {
    const opened = meeting("old", "2026-10-02");
    const ids = historyOccurrences([opened, meeting("y", "2026-11-25")], opened, NOW, "UTC", "owner@example.com").map(item => item.id);
    expect(ids).toEqual(["old", "y"]);
  });

  it("opens an upcoming recurring meeting on its latest completed date, with Notes and Recording for that exact occurrence", () => {
    const upcoming = meeting("next", "2026-11-27");
    render1(upcoming, [meeting("a", "2026-11-23"), meeting("b", "2026-11-25"), upcoming]);
    expect(screen.getByRole("heading", { name: "Meeting workspace" })).toBeInTheDocument();
    const strip = screen.getByRole("group", { name: "Meeting dates" });
    expect(within(strip).getAllByRole("button").map(button => button.textContent)).toEqual(["Mon 23 Nov", "Wed 25 Nov"]);
    expect(within(strip).getByRole("button", { name: "Wed 25 Nov" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("files")).toHaveAttribute("data-event", "b");
    // Switching tabs keeps the occurrence; choosing a date loads that occurrence.
    fireEvent.click(screen.getByRole("button", { name: "Recording" }));
    expect(screen.getByTestId("files")).toHaveAttribute("data-kind", "recording");
    expect(screen.getByTestId("files")).toHaveAttribute("data-event", "b");
    fireEvent.click(within(strip).getByRole("button", { name: "Mon 23 Nov" }));
    expect(screen.getByTestId("files")).toHaveAttribute("data-event", "a");
    expect(screen.getByTestId("files")).toHaveAttribute("data-kind", "recording");
  });

  it("has no Earlier dates and shows today's own completed meeting without adding today to the strip", () => {
    const today = meeting("today", "2026-11-26", { start: { dateTime: at("2026-11-26", "08:00") }, end: { dateTime: at("2026-11-26", "08:30") } });
    render1(today, [meeting("y", "2026-11-25"), today]);
    expect(screen.queryByText("Earlier dates")).toBeNull();
    const strip = screen.getByRole("group", { name: "Meeting dates" });
    expect(within(strip).getAllByRole("button").map(button => button.textContent)).toEqual(["Wed 25 Nov"]);
    expect(within(strip).getByRole("button", { name: "Wed 25 Nov" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("files")).toHaveAttribute("data-event", "today");
  });

  it("tells two occurrences on one date apart by their times", () => {
    const morning = meeting("m", "2026-11-25", { start: { dateTime: at("2026-11-25", "03:30") }, end: { dateTime: at("2026-11-25", "04:00") } });
    const afternoon = meeting("p", "2026-11-25", { start: { dateTime: at("2026-11-25", "09:00") }, end: { dateTime: at("2026-11-25", "09:30") } });
    render1(afternoon, [morning, afternoon]);
    const labels = within(screen.getByRole("group", { name: "Meeting dates" })).getAllByRole("button").map(button => button.textContent);
    expect(labels).toEqual(["Wed 25 Nov · 3:30 am", "Wed 25 Nov · 9:00 am"]);
  });

  it("shows the next scheduled occurrence only when one exists, and opens that exact occurrence", () => {
    const opened = meeting("b", "2026-11-25");
    const view = render1(opened, [opened]);
    expect(screen.queryByRole("button", { name: /Next meeting/ })).toBeNull();
    view.unmount();
    render1(opened, [opened, meeting("next", "2026-11-27")]);
    fireEvent.click(screen.getByRole("button", { name: /Next meeting/ }));
    // An upcoming occurrence offers no Notes, Recording or file actions.
    expect(screen.queryByRole("button", { name: "Recording" })).toBeNull();
    expect(screen.queryByTestId("files")).toBeNull();
    expect(screen.getByText(/hasn’t happened yet/)).toBeInTheDocument();
  });

  it("is only a files view, with no dates or next meeting, for a meeting that does not repeat", () => {
    const once = meeting("once", "2026-11-25", { recurring_event_id: undefined });
    render1(once, [meeting("other", "2026-11-24"), meeting("next", "2026-11-27")]);
    expect(screen.queryByRole("heading", { name: "Meeting workspace" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Meeting dates" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Next meeting/ })).toBeNull();
    expect(screen.getByTestId("files")).toHaveAttribute("data-event", "once");
  });
});

describe("what the notes show", () => {
  const source = { occurrence_ref: "occ", artifact_ref: "art", revision: "3", passage_id: "art.1", start: 0, end: 10, date: "2026-11-23" };
  it("shows one short line, labelled by the real earlier date, and only a follow-up that is the owner's", () => {
    mocks.notes = { status: "ready", workspace: { has_notes: true, original: null, developments: {
      lead: { text: "The pilot can start.", quote: "x", source },
      changes: [{ text: "The sign-in test passed.", quote: "x", source: { ...source, date: "2026-11-25" }, earlier: { quote: "y", source } }],
      followups: [{ ref: "r1", known: false, text: "Send customer invites by Friday", quote: "q", due_wording: "by Friday", owner_quote: "Owner", source }],
    } } };
    const opened = meeting("b", "2026-11-25");
    render1(opened, [opened], { taskActions: { trackFollowup: vi.fn(), completeFollowup: vi.fn(), recordFocusBlock: vi.fn() } });
    expect(screen.getByText("Since Monday")).toBeInTheDocument();
    expect(screen.getByText("The sign-in test passed.")).toBeInTheDocument();
    expect(screen.queryByText("How this changed")).toBeNull();
    expect(screen.getByText("Your follow-up")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark done" })).toBeInTheDocument();
  });

  it("shows no follow-up section when none is the owner's, and no invented summary when nothing is clear", () => {
    mocks.notes = { status: "ready", workspace: { has_notes: true, original: null, developments: { lead: null, changes: [], followups: [] } } };
    const opened = meeting("b", "2026-11-25");
    render1(opened, [opened]);
    expect(screen.queryByText("Your follow-up")).toBeNull();
    expect(screen.queryByText("Meeting notes")).toBeNull();
  });
});
