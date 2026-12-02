import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

type Person = { email?: string | null; display_name?: string | null };
export type DeclinedGuest = { email: string; name: string; comment: string | null };

export function personName(person: Person): string {
  return person.display_name?.trim() || person.email?.trim() || "Someone";
}

/** Guests who said no, other than the organizer and the person looking at this calendar. */
export function declinedGuests(event: CalendarEventSummary, viewingEmail: string): DeclinedGuest[] {
  const organizer = event.organizer?.email?.toLowerCase();
  const viewer = viewingEmail.toLowerCase();
  return (event.attendees || [])
    .filter(guest => guest.response_status === "declined" && !guest.self && guest.email
      && guest.email.toLowerCase() !== organizer && guest.email.toLowerCase() !== viewer)
    .map(guest => ({ email: guest.email!, name: personName(guest), comment: guest.comment?.trim() || null }));
}

/** Plain-language state for a meeting: says who declined, never a system label. */
export function declineLabel(event: CalendarEventSummary, viewingEmail: string, response: string | null | undefined): string | null {
  const view = event.decline_view;
  if (view?.kind === "only_guest") return `${personName(view)} declined`;
  if (view || response === "declined") return "You declined this";
  const count = declinedGuests(event, viewingEmail).length;
  return count ? `${count} ${count === 1 ? "guest" : "guests"} declined` : null;
}
