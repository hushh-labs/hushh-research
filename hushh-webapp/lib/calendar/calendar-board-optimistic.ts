import type { CalendarBoardDay, CalendarEventSummary } from "@/lib/services/google-calendar-service";

type ConfirmedTime = { dateTime?: string; date?: string } | null;
type ConfirmedEvent = { id?: string | null; start?: ConfirmedTime; end?: ConfirmedTime; etag?: string | null };
import { bookingLocalFields } from "./calendar-booking-time";

/**
 * What the Schedule shows the instant Google confirms a move or a cancellation, before the day is read again.
 * The confirmed event replaces its old self on the same account; an event that left the day (cancelled, or moved
 * to another date) is dropped. Nothing is invented: the times come from Google's own answer, and the board's
 * ordinary re-read still runs right after and replaces this snapshot with the checked one.
 */
export function applyConfirmedChange(
  board: CalendarBoardDay,
  change: { action: "reschedule" | "cancel"; accountId: string; event: ConfirmedEvent },
): CalendarBoardDay {
  const { event: confirmed, accountId, action } = change;
  if (!confirmed.id) return board;
  const startsOn = action === "reschedule" && confirmed.start?.dateTime ? bookingLocalFields(confirmed.start.dateTime, board.time_zone).date : null;
  const stays = action === "reschedule" && startsOn === board.date && Boolean(confirmed.end?.dateTime);
  let touched = false;
  const accounts = board.accounts.map(account => {
    if (account.account_id !== accountId) return account;
    const events = account.events.flatMap(event => {
      if (event.id !== confirmed.id) return [event];
      touched = true;
      return stays ? [{ ...event, start: confirmed.start ?? event.start, end: confirmed.end ?? event.end, ...(confirmed.etag ? { etag: confirmed.etag } : {}) } as CalendarEventSummary] : [];
    });
    return { ...account, events };
  });
  return touched ? { ...board, accounts } : board;
}

/** The owner's Yes, No or Maybe, shown on the day at once. The re-read that follows replaces it. */
export function applyReply(
  board: CalendarBoardDay,
  reply: { accountId: string; calendarId: string; eventId: string; email: string; answer: "accepted" | "declined" | "tentative" },
): CalendarBoardDay {
  const email = reply.email.toLowerCase();
  const accounts = board.accounts.map(account => account.account_id !== reply.accountId ? account : {
    ...account,
    events: account.events.map(event => event.id !== reply.eventId || (event.calendar_id || "primary") !== reply.calendarId ? event : {
      ...event,
      self_response: reply.answer,
      // A stale decline marker cannot override a confirmed reply.
      decline_view: reply.answer !== "declined" && event.decline_view?.kind === "self" ? null : event.decline_view,
      attendees: event.attendees?.map(guest => guest.email?.toLowerCase() === email ? { ...guest, response_status: reply.answer } : guest),
    } as CalendarEventSummary),
  });
  return { ...board, accounts };
}
