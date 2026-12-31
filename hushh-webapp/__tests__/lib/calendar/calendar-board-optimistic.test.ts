import { describe, expect, it } from "vitest";
import { applyConfirmedChange, applyReply } from "@/lib/calendar/calendar-board-optimistic";
import type { CalendarBoardDay } from "@/lib/services/google-calendar-service";

const event = (account: string, id: string, start: string, end: string) =>
  ({ account_id: account, id, calendar_id: "primary", title: id, start: { dateTime: start }, end: { dateTime: end }, etag: "old" });
const board = {
  date: "2026-12-18", time_zone: "Asia/Kolkata", duration_minutes: 30, complete: true, conflicts_complete: true, conflicts: [], shared_free_windows: [], checked_at: "",
  accounts: [
    { account_id: "default", events: [event("default", "sync", "2026-12-18T04:30:00Z", "2026-12-18T05:00:00Z")] },
    { account_id: "second", events: [event("second", "sync", "2026-12-18T04:30:00Z", "2026-12-18T05:00:00Z")] },
  ],
} as unknown as CalendarBoardDay;

describe("a confirmed move or cancel on the Schedule", () => {
  it("shows the new time at once on the account that moved, and leaves every other account alone", () => {
    const next = applyConfirmedChange(board, { action: "reschedule", accountId: "default", event: { id: "sync", start: { dateTime: "2026-12-18T08:00:00Z" }, end: { dateTime: "2026-12-18T08:30:00Z" }, etag: "new" } });
    expect(next.accounts[0]!.events[0]).toMatchObject({ id: "sync", start: { dateTime: "2026-12-18T08:00:00Z" }, end: { dateTime: "2026-12-18T08:30:00Z" }, etag: "new" });
    expect(next.accounts[1]).toBe(board.accounts[1]);
    expect(board.accounts[0]!.events[0]!.start!.dateTime).toBe("2026-12-18T04:30:00Z");
  });

  it("drops an event that left this day: moved to another date, or cancelled", () => {
    const moved = applyConfirmedChange(board, { action: "reschedule", accountId: "default", event: { id: "sync", start: { dateTime: "2026-12-19T08:00:00Z" }, end: { dateTime: "2026-12-19T08:30:00Z" } } });
    expect(moved.accounts[0]!.events).toEqual([]);
    const cancelled = applyConfirmedChange(board, { action: "cancel", accountId: "second", event: { id: "sync" } });
    expect(cancelled.accounts[1]!.events).toEqual([]);
    expect(cancelled.accounts[0]!.events).toHaveLength(1);
  });

  it("changes nothing for an event this day does not hold", () => {
    expect(applyConfirmedChange(board, { action: "cancel", accountId: "default", event: { id: "other" } })).toBe(board);
    expect(applyConfirmedChange(board, { action: "reschedule", accountId: "default", event: {} })).toBe(board);
  });
});

it("applies Yes to just the invited copy without changing meeting status", () => {
  const account = board.accounts[0]!;
  const original = { ...account.events[0]!, status: "confirmed", self_response: "tentative" };
  const sibling = { ...original, calendar_id: "shared" };
  const updated = applyReply({ ...board, accounts: [{ ...account, events: [original, sibling] }, board.accounts[1]!] },
    { accountId: "default", calendarId: "primary", eventId: "sync", email: "me@example.com", answer: "accepted" });
  expect(updated.accounts[0]!.events[0]).toMatchObject({ status: "confirmed", self_response: "accepted" });
  expect(updated.accounts[0]!.events[1]).toBe(sibling);
  expect(updated.accounts[1]).toBe(board.accounts[1]);
});
