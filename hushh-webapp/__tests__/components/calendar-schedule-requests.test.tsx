import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CalendarScheduleRequests } from "@/components/calendar/calendar-schedule-requests";

const mail = vi.hoisted(() => ({ status: vi.fn(), list: vi.fn(), detail: vi.fn() }));
vi.mock("@/lib/services/calendar-followups-service", () => ({ CalendarFollowupsService: mail }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: async () => false }));

it("shows two pending Mail meetings and opens review with the source account and exact request", async () => {
  const now = Date.parse("2030-10-14T08:00:00Z");
  const requests = [9, 10, 11, 12].map(hour => ({
    id: String(hour), title: "Review " + hour, proposed_at: new Date(now + (hour - 8) * 3_600_000).toISOString(),
    state: "pending", meeting_state: "proposed", booking_state: hour === 9 ? "booked" : "none",
    source_internal_date_ms: now - 7200000, ambiguities: [], revision: "revision",
  }));
  mail.status.mockImplementation(async (_owner, account) => ({ mail_connected: account === "second", monitoring_enabled: true }));
  mail.list.mockResolvedValue({ conversations: [{ id: "thread", preview_requests: requests }] });
  mail.detail.mockResolvedValue({ subject: "Design", sender: "Alex", requests });
  const primary = vi.fn(), second = vi.fn();
  render(<CalendarScheduleRequests userId="owner" now={now} today="2030-10-14" zone="UTC"
    getIdToken={async () => "fixture"} accountIds={["default", "second"]} busy={false}
    reviews={new Map([["default", primary], ["second", second]])} />);
  expect(await screen.findByText("2 of 3")).toBeVisible();
  expect(mail.list.mock.calls.map(call => call[1])).toEqual(["second"]);
  expect(screen.queryByText("Review 9")).toBeNull();
  expect(screen.queryByText("Review 12")).toBeNull();
  fireEvent.click(screen.getByText("See all"));
  expect(screen.getByText("Review 12")).toBeVisible();
  fireEvent.click(screen.getByText("Review 10"));
  const dialog = await screen.findByRole("dialog", { name: "Meeting from email" });
  expect(second).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Add to Schedule" }));
  expect(second).toHaveBeenCalledWith(requests[1], "2030-10-14T10:00:00.000Z", "2030-10-14T10:30:00.000Z", "UTC");
  expect(primary).not.toHaveBeenCalled();
});

it("keeps a flexible meeting separate from the document ask until a time is reviewed", async () => {
  const request = {
    id: "flexible", title: "Project discussion", proposed_at: null,
    state: "needs_review", meeting_state: "proposed", booking_state: "none",
    source_excerpt: "Could we meet Wednesday or Thursday?", bucket: "upcoming",
    source_internal_date_ms: 1, ambiguities: ["date", "time"], revision: "rev",
  };
  const requests = [request, { ...request, id: "doc", meeting_state: "none", title: "Provide files" },
    { ...request, id: "snoozed", bucket: "snoozed", title: "Later" },
    { ...request, id: "linked", linked_event: ["existing"], title: "Already scheduled" }];
  mail.status.mockResolvedValue({ mail_connected: true, monitoring_enabled: true });
  mail.list.mockResolvedValue({ conversations: [{ id: "thread", preview_requests: requests }] });
  mail.detail.mockResolvedValue({ subject: "Project", sender: "Alex", requests });
  const review = vi.fn();
  render(<CalendarScheduleRequests userId="owner" now={Date.now()} today="2030-10-14" zone="UTC"
    getIdToken={async () => "fixture"} accountIds={["second"]} busy={false}
    reviews={new Map([["second", review]])} />);
  expect(await screen.findByText("1 of 1")).toBeVisible();
  fireEvent.click(screen.getByText("Project discussion"));
  const dialog = within(await screen.findByRole("dialog", { name: "Meeting from email" }));
  expect(dialog.getByText(request.source_excerpt)).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "Schedule" }));
  expect(review).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByLabelText("Date"), { target: { value: "2099-10-14" } });
  fireEvent.change(dialog.getByLabelText("Start"), { target: { value: "15:30" } });
  expect(dialog.getByLabelText("End")).toHaveValue("16:00");
  fireEvent.click(dialog.getByRole("button", { name: "Schedule" }));
  expect(review).toHaveBeenCalledWith(request, "2099-10-14T15:30:00.000Z", "2099-10-14T16:00:00.000Z", "UTC");
});
