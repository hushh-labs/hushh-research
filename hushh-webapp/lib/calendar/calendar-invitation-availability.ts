import type { InvitationDayView } from "./calendar-invitation-day";

export type AvailabilityState = "free" | "busy" | "unknown";
export type AvailabilityRow = { key: string; label: string; state: AvailabilityState };
export type Availability = { rows: AvailabilityRow[]; free: number; total: number };

const overlaps = (span: { start: number; end: number }, busy: { start: number; end: number }) => busy.start < span.end && busy.end > span.start;

/**
 * Who is free for one proposed time, read from the day the server already returned. The owner is read
 * from their own connected calendars; every other person is free/busy only. Someone who could not be
 * read is Unknown, never Free, and a day that was not fully read never counts the owner as free.
 */
export function availabilityFor(view: InvitationDayView, span: { start: number; end: number }): Availability {
  const rows: AvailabilityRow[] = [{
    key: "you", label: "You",
    state: view.you.busy.some(busy => overlaps(span, busy)) ? "busy" : view.you.complete ? "free" : "unknown",
  }];
  for (const person of view.people) {
    rows.push({
      key: person.key, label: person.label,
      state: person.state !== "known" ? "unknown" : person.busy.some(busy => overlaps(span, busy)) ? "busy" : "free",
    });
  }
  return { rows, free: rows.filter(row => row.state === "free").length, total: rows.length };
}
