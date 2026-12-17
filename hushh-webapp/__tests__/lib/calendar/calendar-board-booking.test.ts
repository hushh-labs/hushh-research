import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ pod: vi.fn(), custody: vi.fn(), request: vi.fn() }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.pod } }));
vi.mock("@/lib/services/google-calendar-transport", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/google-calendar-transport")>(), scheduleRequest: mocks.request }));

import { reviewBoardBooking } from "@/lib/calendar/calendar-board-booking";

const input = { vaultOwnerToken: "token", userId: "owner", accountId: "default", checkedAccountIds: ["default"], selectedDate: "2026-11-25", title: "Invite customers",
  startAt: "2026-11-25T06:15:00.000Z", endAt: "2026-11-25T06:45:00.000Z", timeZone: "Asia/Kolkata", attendees: [], description: "", meetingType: "google_meet" as const, meetingLink: "", location: "" };
const answer = (overlaps: { start_at: string }[]) => ({ ok: true, json: async () => ({
  proposal_id: "gcal_" + "a".repeat(20), expires_at: "2999-01-01T00:00:00Z", confirmation_required: true, overlaps,
  plan: { account_id: "default", title: "Invite customers", start_at: input.startAt, end_at: input.endAt, time_zone: "Asia/Kolkata", attendees: [], description: "", location: "" },
}) });

describe("Booking from Schedule for a private owner", () => {
  beforeEach(() => vi.clearAllMocks());

  it("binds a private move to its account and the digest of the exact occurrence", async () => {
    const account = "ab".repeat(16);
    const digest = "d".repeat(64);
    mocks.custody.mockResolvedValue(true);
    const expected = await answer([]).json();
    mocks.pod.mockResolvedValue({ ok: true, json: async () => ({ ...expected, plan: { ...expected.plan, account_id: account } }) });
    const result = await reviewBoardBooking({
      ...input, accountId: account, checkedAccountIds: ["default", account],
      change: { kind: "reschedule", id: digest, date: "2026-11-21", calendarId: "ignored-by-pod" },
    });
    expect(result.plan.account_id).toBe(account);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toEqual({
      action: "reschedule", account_id: account, event_ref: digest, event_date: "2026-11-21",
      start_at: input.startAt, end_at: input.endAt, time_zone: input.timeZone,
    });
  });

  it("prepares the review on the owner's own agent, never the shared hub, and shows a live clash as a conflict", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.pod.mockResolvedValue(answer([{ start_at: "2026-11-25T06:30:00Z" }]));
    const review = await reviewBoardBooking(input);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.pod.mock.calls[0]![0]).toBe("actions/calendar/proposals");
    // The agent is told the exact reviewed terms and nothing about which account or calendar to use.
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toEqual({ title: "Invite customers", start_at: input.startAt, end_at: input.endAt, time_zone: "Asia/Kolkata",
      attendees: [], description: "", meeting_type: "google_meet", meeting_link: "", location: "" });
    expect(review.plan.board_conflicts).toHaveLength(1);
    expect(review.proposal_id).toMatch(/^gcal_/);
  });

  it("refuses an incomplete review instead of letting it be confirmed", async () => {
    mocks.custody.mockResolvedValue(true);
    mocks.pod.mockResolvedValue({ ok: true, json: async () => ({ proposal_id: "not-a-calendar-proposal", expires_at: "x", plan: {}, overlaps: [] }) });
    await expect(reviewBoardBooking(input)).rejects.toThrow("incomplete booking review");
  });
});
