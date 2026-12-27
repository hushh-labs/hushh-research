/**
 * Editing a meeting's words must leave its time alone, whatever the meeting's length, and a shared
 * review of such an edit carries no conflict list.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";

const state = vi.hoisted(() => ({ review: vi.fn(), execute: vi.fn(), confirmed: vi.fn() }));
vi.mock("@/lib/services/google-calendar-service", () => ({ GoogleCalendarService: { reviewBoardBooking: state.review, executeProposal: state.execute } }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => null }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: vi.fn() }));
vi.mock("@/components/calendar/calendar-person-avatar", () => ({ CalendarPersonAvatar: () => null }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => 1, isVaultSessionEpochCurrent: () => true }));

import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CalendarBookingDialog, type BookingOpening } from "@/components/calendar/calendar-booking-dialog";

const account = { account_id: "account-1", google_email: "owner@example.test", connected: true, status: "connected", access_level: "manage", calendar_list_access: true } satisfies GoogleCalendarAccount;

function edit(start_at: string, end_at: string): BookingOpening {
  return {
    start_at, end_at, accountId: account.account_id, scope: "account",
    change: { kind: "reschedule", id: "event-1", calendarId: "primary", date: start_at.slice(0, 10) },
    original: { title: "Offsite", description: "", location: "", attendees: [] },
  };
}

function mount(opening: BookingOpening) {
  return render(<CalendarBookingDialog opening={opening} accounts={[account]} people={new Map()} accountPeople={new Map()} userId="owner-a" token="synthetic-token" timeZone="UTC" alternatives={[]} onClose={vi.fn()} onConfirmed={state.confirmed} onConflict={vi.fn()} onRequireWrite={vi.fn()} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-27T12:00:00Z"));
  publishValidatedAuthSessionOwner("owner-a");
  // The shared review of a words-only change: no time is claimed, so there is no conflict list.
  state.review.mockImplementation(async (input: { startAt: string; endAt: string }) => ({
    proposal_id: "proposal-1", expires_at: "2026-11-27T12:10:00Z", confirmation_required: true,
    plan: { account_id: account.account_id, title: "New title", start_at: input.startAt, end_at: input.endAt },
  }));
  state.execute.mockResolvedValue({ action: "reschedule", event: { id: "event-1" } });
});
afterEach(() => { publishValidatedAuthSessionOwner(null); vi.useRealTimers(); });

it.each([
  ["half an hour", "2026-11-28T12:00:00.000Z", "2026-11-28T12:30:00.000Z"],
  ["past midnight", "2026-11-28T23:30:00.000Z", "2026-11-29T00:30:00.000Z"],
  ["two days", "2026-11-28T09:00:00.000Z", "2026-11-30T15:00:00.000Z"],
])("saves a new title for a meeting of %s without moving it", async (_name, start, end) => {
  mount(edit(start, end));
  fireEvent.change(screen.getByDisplayValue("Offsite"), { target: { value: "New title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(state.confirmed).toHaveBeenCalledOnce());
  expect(state.review.mock.calls[0]![0]).toMatchObject({ keepTime: true, edits: { title: "New title" } });
});

it("sends only the guest an edit adds, never a replacement list", async () => {
  const opening = edit("2026-11-28T12:00:00.000Z", "2026-11-28T12:30:00.000Z");
  opening.original!.attendees = ["already@example.test"];
  mount(opening);
  const field = screen.getByRole("combobox", { name: /guest/i });
  fireEvent.change(field, { target: { value: "new@example.test" } });
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(state.review).toHaveBeenCalledOnce());
  expect(state.review.mock.calls[0]![0].edits).toEqual({ add_attendees: ["new@example.test"] });
});
