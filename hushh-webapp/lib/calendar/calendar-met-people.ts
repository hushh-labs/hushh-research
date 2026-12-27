import { SCHEDULE_MAX_STALE_MS } from "@/lib/calendar/calendar-schedule-resource";
import type { CalendarEventSummary } from "@/lib/calendar/calendar-event-types";
import type { CalendarHusshPeople, CalendarHusshPerson } from "@/lib/calendar/calendar-hussh-people";
import type { MailLane } from "@/lib/mail/private-mail-session";
import { exactEmail } from "@/lib/profile/verified-address-people";
import { CacheService } from "@/lib/services/cache-service";

type Remembered = { events?: CalendarEventSummary[]; accounts?: { events?: CalendarEventSummary[] }[] } | CalendarEventSummary[];

/** The meetings this tab already holds for one owner: Schedule days and ranges, invitations and repeats. */
function rememberedMeetings(ownerId: string): CalendarEventSummary[] {
  const cache = CacheService.getInstance();
  const prefixes = [`calendar_schedule_day_${ownerId}:`, `calendar_schedule_range_${ownerId}:`, `calendar_invitations_${ownerId}_`, `calendar_inspector_series:${ownerId}:`];
  return cache.getStats().keys.filter(key => prefixes.some(prefix => key.startsWith(prefix))).flatMap(key => {
    const held = cache.peek<Remembered>(key);
    if (!held?.data || held.ageMs > SCHEDULE_MAX_STALE_MS) return [];
    if (Array.isArray(held.data)) return held.data;
    return held.data.events ?? held.data.accounts?.flatMap(account => account.events ?? []) ?? [];
  });
}

/**
 * People the owner has met or has mail waiting with, after the ones already known. Everything here is
 * already in this tab's memory: nothing is asked of Google, the hub or the owner's agent, and nothing
 * is sent until the owner picks someone. They are names and addresses only, never a Hussh profile.
 */
export function withMetPeople(known: CalendarHusshPeople, { ownerId, own, lanes }: {
  ownerId: string;
  /** The owner's own addresses, which are never guests. */
  own: readonly (string | null | undefined)[];
  lanes: readonly Pick<MailLane, "brief">[];
}): CalendarHusshPeople {
  if (!ownerId) return known;
  const mine = new Set(own.map(exactEmail));
  const met = new Map<string, CalendarHusshPerson>();
  const add = (address: string | null | undefined, name: string | null | undefined) => {
    const email = exactEmail(address);
    // Google gives rooms and shared calendars addresses of their own; nobody reads mail there.
    if (!email || known.has(email) || mine.has(email) || email.endsWith("calendar.google.com")) return;
    const displayName = name?.trim() && !exactEmail(name) ? name.trim() : null;
    const prior = met.get(email);
    if (!prior || (!prior.displayName && displayName)) met.set(email, { userId: "", displayName, photoUrl: null });
  };
  for (const event of rememberedMeetings(ownerId)) {
    mine.add(exactEmail(event.account_email));
    for (const guest of event.attendees ?? []) {
      if (guest.self) mine.add(exactEmail(guest.email));
      else add(guest.email, guest.display_name);
    }
    if (!event.organizer?.self) add(event.organizer?.email, event.organizer?.displayName);
  }
  // Only conversations that wait on someone: a shop's or carrier's notices are not people to invite.
  for (const { brief } of lanes) for (const item of brief?.attention ?? []) for (const mail of item.evidence) {
    add(mail.senderAddress, mail.from);
  }
  for (const email of mine) if (email) met.delete(email);
  return met.size ? new Map([...known, ...met]) : known;
}
