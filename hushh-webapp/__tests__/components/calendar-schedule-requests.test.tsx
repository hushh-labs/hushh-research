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
