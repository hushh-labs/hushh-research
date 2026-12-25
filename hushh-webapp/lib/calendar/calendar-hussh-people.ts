import type { CalendarInvitationsResponse } from "@/lib/services/google-calendar-service";
import {
  admittedPhoto,
  exactEmail,
  verifiedAddressPerson,
  type VerifiedAddressPeople as CalendarHusshPeople,
} from "@/lib/profile/verified-address-people";

export {
  verifiedAddressPerson as calendarHusshPerson,
  verifiedAddressPeople as calendarHusshPeople,
  type VerifiedAddressPeople as CalendarHusshPeople,
  type VerifiedAddressPerson as CalendarHusshPerson,
} from "@/lib/profile/verified-address-people";

/** A guest as Calendar names them: an organizer from Google says `displayName`, every other guest `display_name`. */
type Guest = { email?: string | null; displayName?: string | null; display_name?: string | null } | null | undefined;

/**
 * Keep owner-proven addresses and use fresh server matches for invitation peers.
 * A match carries the name and photo Connect shows; either may be missing.
 * A private agent's reads carry no matches at all, so there the owner's verified
 * Connections stand in, as they already do in the guest list.
 */
export function calendarEventPeople(
  known: CalendarHusshPeople,
  visible: CalendarInvitationsResponse["people"],
  ownerId: string,
  { privateAgent = false }: { privateAgent?: boolean } = {},
): CalendarHusshPeople {
  if (privateAgent && !visible) return known;
  // Connections may retain an old email after its Firebase identity changes.
  // Invitation peers must therefore come only from the current verified lookup.
  const people = new Map([...known].filter(([, person]) => person.userId === ownerId));
  if (!visible) return people;
  for (const [address, person] of Object.entries(visible)) {
    const email = exactEmail(address);
    const photoUrl = admittedPhoto(person?.photoUrl);
    const displayName = person?.displayName?.trim() || null;
    if (!email || !person?.userId || (!photoUrl && !displayName)) continue;
    const prior = people.get(email);
    if (prior && prior.userId !== person.userId) {
      people.delete(email);
      continue;
    }
    people.set(email, {
      userId: person.userId,
      displayName: displayName ?? prior?.displayName ?? null,
      photoUrl: photoUrl ?? prior?.photoUrl ?? null,
    });
  }
  return people;
}

/**
 * The address behind a name the day view shows. Only the invitation's own guest list is
 * trusted: a name two guests share, or one it does not carry, matches nobody.
 */
export function invitationGuestAddress(event: object, label: string): string | null {
  if (label.includes("@")) return exactEmail(label);
  const { organizer, attendees } = event as { organizer?: Guest; attendees?: Guest[] };
  const matches = new Set([organizer, ...(attendees ?? [])].flatMap(guest => {
    const address = exactEmail(guest?.email);
    return address && (guest?.displayName ?? guest?.display_name)?.trim() === label.trim() ? [address] : [];
  }));
  return matches.size === 1 ? [...matches][0]! : null;
}

export function verifiedCalendarAccountPhoto(
  account: { google_email?: string | null; google_email_verified?: boolean } | undefined,
  displayedEmail: string,
  people: CalendarHusshPeople,
): string | null {
  return account?.google_email_verified === true && account.google_email?.trim().toLowerCase() === displayedEmail.trim().toLowerCase()
    ? verifiedAddressPerson(people, displayedEmail)?.photoUrl ?? null
    : null;
}
