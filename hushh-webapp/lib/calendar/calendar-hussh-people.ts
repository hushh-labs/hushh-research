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
 * Insights reaches past the day on screen. An address that day's read looked up keeps its answer,
 * "nobody" included; only one it never looked up falls back to the owner's Connections.
 */
export function calendarActivityPeople(
  known: CalendarHusshPeople,
  matched: CalendarHusshPeople,
  visible: CalendarInvitationsResponse["people"],
  onScreen: Iterable<string | null | undefined>,
): CalendarHusshPeople {
  const lookedUp = new Set(visible ? [...Object.keys(visible), ...onScreen].map(exactEmail) : []);
  return new Map([...[...known].filter(([email]) => !lookedUp.has(email)), ...matched]);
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
