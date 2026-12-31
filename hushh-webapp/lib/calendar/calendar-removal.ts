import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { ownsMeeting } from "./calendar-meeting-reply";
import { eventInterval, isBusyMeeting, occurrenceKey, sharedOccurrenceKey } from "./calendar-schedule-model";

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
export function removedLines(done: readonly Removal[], asked: readonly Removal[]): string[] {
  return byMeeting(asked).flatMap(group => {
    const mine = group.filter(removal => done.includes(removal));
    if (!mine.length) return [];
    const { event, action } = mine[0]!;
    const accounts = mine.length < group.length ? ` on ${mine.map(removal => removal.accountEmail).join(" and ")}` : "";
    return [`${nameOf(event)} ${action === "cancel" ? "cancelled" : "declined"}${accounts}${event.recurring_event_id ? " for this date only" : ""}`];
  });
}
