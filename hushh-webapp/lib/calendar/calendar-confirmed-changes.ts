import type { CalendarBoardDay, CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { applyConfirmedChange, applyReply } from "./calendar-board-optimistic";
import { calendarResponse } from "./calendar-event-status";
import { eventInterval, occurrenceKey } from "./calendar-schedule-model";

/**
 * What Google confirmed in this session. A day read right after a change can still come back without it.
 * Until a read shows the change, or five minutes pass, the confirmed answer wins, so the same decline or
 * cancellation is never offered or sent twice. Memory only, and gone with the signed-in session.
 */
const HOLD_MS = 5 * 60_000;
const LIMIT = 200;

type Action = "cancel" | "decline";

let session = "";
const held = new Map<string, { action: Action; until: number }>();

/** Another session drops everything, and what has run out is not kept either. */
function within(current: string, now = Date.now()): void {
  if (session !== current) held.clear();
  session = current;
  for (const [mark, change] of held) if (change.until <= now) held.delete(mark);
}

/** One copy at one time. A meeting that moved asks again, so its old answer no longer counts. */
function markOf(event: CalendarEventSummary, accountId = event.account_id): string {
  const time = eventInterval(event);
  return [occurrenceKey({ ...event, account_id: accountId }), time?.start, time?.end].join("\u001f");
}

export function recordConfirmedChange(current: string, event: CalendarEventSummary, action: Action, now = Date.now()): void {
  within(current, now);
  const mark = markOf(event);
  held.delete(mark);
  held.set(mark, { action, until: now + HOLD_MS });
  if (held.size > LIMIT) held.delete(held.keys().next().value!);
}

export function forgetConfirmedChange(current: string, event: CalendarEventSummary): void {
  within(current);
  held.delete(markOf(event));
}

export function isChangeConfirmed(current: string, event: CalendarEventSummary, now = Date.now()): boolean {
  within(current, now);
  return held.has(markOf(event));
}

/** A read that already shows the decline settles it, so a later change made in Google is believed. */
export function settleConfirmedChanges(current: string, day: CalendarBoardDay): void {
  within(current);
  if (!held.size) return;
  for (const account of day.accounts) for (const event of account.events) {
    const mark = markOf(event, account.account_id);
    if (held.get(mark)?.action === "decline" && calendarResponse(event, account.google_email) === "declined") held.delete(mark);
  }
}

/** The day with every confirmed change on it. The same object when there is nothing to add. */
export function withConfirmedChanges(current: string, day: CalendarBoardDay, now = Date.now()): CalendarBoardDay {
  within(current, now);
  if (!held.size) return day;
  let shown = day;
  for (const account of day.accounts) for (const event of account.events) {
    const change = held.get(markOf(event, account.account_id));
    if (!change) continue;
    if (change.action === "cancel") shown = applyConfirmedChange(shown, { action: "cancel", accountId: account.account_id, event });
    else if (calendarResponse(event, account.google_email) !== "declined")
      shown = applyReply(shown, { accountId: account.account_id, calendarId: event.calendar_id || "primary", eventId: event.id || "", email: account.google_email || event.account_email || "", answer: "declined" });
  }
  return shown;
}

/** Locking the vault or signing out leaves nothing behind (CalendarReminderHost). */
export function clearConfirmedChanges(): void {
  session = "";
  held.clear();
}
