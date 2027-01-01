import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { ownsMeeting } from "./calendar-meeting-reply";
import { clockLabel, eventInterval, isBusyMeeting, occurrenceKey, rangeLabel, sharedOccurrenceKey } from "./calendar-schedule-model";

/** One change in Google: this copy of a meeting, on this account. The confirmation lists these and nothing else runs. */
export type Removal = { event: CalendarEventSummary; accountEmail: string; action: "cancel" | "decline" };

/** Every copy of each meeting in view, read once, so a card with many meetings never scans the day again for each. */
export type MeetingCopies = ReadonlyMap<string, readonly CalendarEventSummary[]>;

export function meetingCopies(events: readonly CalendarEventSummary[]): MeetingCopies {
  const copies = new Map<string, CalendarEventSummary[]>();
  for (const event of events) {
    if (!isBusyMeeting(event, event.account_email)) continue;
    const key = sharedOccurrenceKey(event), held = copies.get(key);
    if (held) held.push(event); else copies.set(key, [event]);
  }
  return copies;
}

/** This meeting and its copies on the owner's other accounts. Answering one alone would leave the overlap behind. */
export function copiesOf(event: CalendarEventSummary, copies: MeetingCopies): CalendarEventSummary[] {
  const own = occurrenceKey(event);
  return [event, ...(copies.get(sharedOccurrenceKey(event)) ?? []).filter(copy => occurrenceKey(copy) !== own)];
}

/** The owner's own meeting is cancelled once, for everyone. Anyone else's is declined on each account it is on. */
export function removalsFor(event: CalendarEventSummary, copies: MeetingCopies): Removal[] {
  const removal = (copy: CalendarEventSummary, action: Removal["action"]): Removal => ({ event: copy, accountEmail: copy.account_email ?? "", action });
  const all = copiesOf(event, copies);
  const hosted = all.find(copy => ownsMeeting(copy, copy.account_email ?? ""));
  return hosted ? [removal(hosted, "cancel")] : all.map(copy => removal(copy, "decline"));
}

/** Changes when an account, a meeting, its time or what would happen to it changes, so an old yes never covers a new list. */
export function removalMark(removals: readonly Removal[]): string {
  return JSON.stringify(removals.map(({ event, accountEmail, action }) => {
    const time = eventInterval(event);
    return [occurrenceKey(event), sharedOccurrenceKey(event), accountEmail.toLowerCase(), action, time?.start, time?.end];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

export const nameOf = (event: CalendarEventSummary) => event.title?.trim() || "Untitled meeting";

/** "first planned for Thu 31 Dec, 10:00 am": the one thing that differs when two dates of a series sit on one slot. */
function firstPlanned(event: CalendarEventSummary, zone: string): string {
  const { dateTime, date } = event.original_start_time ?? {};
  const instant = Date.parse(dateTime ?? (date ? `${date}T12:00:00Z` : ""));
  if (!Number.isFinite(instant)) return "";
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: dateTime ? zone : "UTC", weekday: "short", day: "numeric", month: "short" }).format(instant);
  return `first planned for ${day}${dateTime ? `, ${clockLabel(instant, zone)}` : ""}`;
}

/**
 * What tells this meeting from the others here with the same name: its time, the date it was first planned for,
 * then its host. Only what is needed is said, and nothing at all when the name is enough.
 */
export function tellApart(event: CalendarEventSummary, others: readonly CalendarEventSummary[], zone: string): string[] {
  const own = sharedOccurrenceKey(event), name = nameOf(event).toLowerCase();
  let same = others.filter(other => nameOf(other).toLowerCase() === name && sharedOccurrenceKey(other) !== own);
  const host = (item: CalendarEventSummary) => item.organizer?.displayName?.trim() || item.organizer?.email || "";
  const facts = [
    (item: CalendarEventSummary) => { const time = eventInterval(item); return time ? rangeLabel(time.start, time.end, zone) : ""; },
    (item: CalendarEventSummary) => firstPlanned(item, zone),
    (item: CalendarEventSummary) => host(item) && `hosted by ${host(item)}`,
  ];
  return facts.flatMap(fact => {
    const mine = fact(event), left = same.filter(other => fact(other) === mine);
    const said = mine && left.length < same.length ? [mine] : [];
    same = left;
    return said;
  });
}

/** The name, with what tells it from another of the same name here: "Weekly sync (first planned for Wed 7 Oct, 4:00 pm)". */
export function fullNameOf(event: CalendarEventSummary, others: readonly CalendarEventSummary[], zone: string): string {
  const apart = tellApart(event, others, zone);
  return `${nameOf(event)}${apart.length ? ` (${apart.join(", ")})` : ""}`;
}

/** The same meeting's changes together, in the order they were asked. */
export function byMeeting(removals: readonly Removal[]): Removal[][] {
  const groups = new Map<string, Removal[]>();
  for (const removal of removals) {
    const key = sharedOccurrenceKey(removal.event), held = groups.get(key);
    if (held) held.push(removal); else groups.set(key, [removal]);
  }
  return [...groups.values()];
}

/** "Client call declined", with its accounts once only some of them have been answered. */
export function removedLines(done: readonly Removal[], asked: readonly Removal[], name: (event: CalendarEventSummary) => string = nameOf): string[] {
  return byMeeting(asked).flatMap(group => {
    const mine = group.filter(removal => done.includes(removal));
    if (!mine.length) return [];
    const { event, action } = mine[0]!;
    const accounts = mine.length < group.length ? ` on ${mine.map(removal => removal.accountEmail).join(" and ")}` : "";
    return [`${name(event)} ${action === "cancel" ? "cancelled" : "declined"}${accounts}${event.recurring_event_id ? " for this date only" : ""}`];
  });
}
