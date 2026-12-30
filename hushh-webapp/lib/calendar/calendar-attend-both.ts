import { getLocalItem, removeLocalItem, setLocalItem } from "@/lib/utils/session-storage";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { mark } from "./calendar-reminders";
import { clockLabel, eventInterval, overlaps, sharedOccurrenceKey } from "./calendar-schedule-model";

/**
 * The owner's choice to go to meetings that overlap. It changes nothing in Google. It is kept on this
 * device for the signed-in owner, so a refresh does not ask again, as scrambled marks with an end time:
 * no name, guest or address. A mark names both meetings and their times, so a moved meeting asks again.
 */
const PREFIX = "one:calendar-attend-both:";
const LIMIT = 200;

let owner = "";
let kept: Record<string, number> = {};
let version = 0;
const listeners = new Set<() => void>();

function own(userId: string): void {
  if (owner === userId) return;
  owner = userId;
  kept = {};
  if (!userId) return;
  try {
    const value: unknown = JSON.parse(getLocalItem(PREFIX + userId) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) {
      kept = Object.fromEntries(Object.entries(value as Record<string, number>).filter(([, until]) => Number.isFinite(until)));
    }
  } catch { /* A broken store only means the card asks again. */ }
}

/** One mark for each two meetings that really overlap, so one that ends or leaves does not reopen the rest. */
function pairs(events: readonly CalendarEventSummary[]): { id: string; until: number }[] {
  const name = (event: CalendarEventSummary) => {
    const time = eventInterval(event)!;
    return [sharedOccurrenceKey(event), time.start, time.end].join("\u001f");
  };
  return events.flatMap((event, index) => events.slice(index + 1).flatMap(other => {
    const a = eventInterval(event)!, b = eventInterval(other)!;
    return overlaps(a, b) ? [{ id: mark([name(event), name(other)].sort().join("\u001e")), until: Math.max(a.end, b.end) }] : [];
  }));
}

export function isAttendingAll(userId: string, events: readonly CalendarEventSummary[]): boolean {
  own(userId);
  const wanted = pairs(events);
  return wanted.length > 0 && wanted.every(pair => kept[pair.id] !== undefined);
}

export function setAttendingAll(userId: string, events: readonly CalendarEventSummary[], attending: boolean, now: number): void {
  own(userId);
  const next = new Map(Object.entries(kept));
  for (const pair of pairs(events)) {
    if (attending) next.set(pair.id, pair.until);
    else next.delete(pair.id);
  }
  // What is over is dropped here, so the store never grows past what is still ahead.
  const live = [...next].filter(([, until]) => until > now).sort(([, a], [, b]) => a - b).slice(0, LIMIT);
  kept = Object.fromEntries(live);
  if (userId) {
    if (live.length) setLocalItem(PREFIX + userId, JSON.stringify(kept));
    else removeLocalItem(PREFIX + userId);
  }
  version += 1;
  listeners.forEach(listener => listener());
}

/** A deleted or reset account leaves none of its choices on this device. */
export function forgetAttendingAll(userId: string): void {
  if (owner === userId) { kept = {}; version += 1; }
  removeLocalItem(PREFIX + userId);
}

export const attendingVersion = (): number => version;
export function subscribeAttending(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const lengthLabel = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [hours ? `${hours} hr` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ");
};
const nameOf = (event: CalendarEventSummary) => event.title?.trim() || "Untitled meeting";

/**
 * How to go to both of two overlapping meetings, in one line. Null when there is no honest plan to give:
 * the same times, more than two meetings, or a moment to leave that has already passed.
 */
export function attendPlan(events: readonly CalendarEventSummary[], zone: string, now: number): string | null {
  if (events.length !== 2) return null;
  const [first, second] = [...events].sort((a, b) => {
    const left = eventInterval(a)!, right = eventInterval(b)!;
    return left.start - right.start || left.end - right.end;
  }) as [CalendarEventSummary, CalendarEventSummary];
  const a = eventInterval(first)!, b = eventInterval(second)!;
  if (!overlaps(a, b) || (a.start === b.start && a.end === b.end)) return null;
  const at = (instant: number) => clockLabel(instant, zone);
  if (a.start === b.start) {
    return a.end <= now ? null : `Go to ${nameOf(first)} first, then join ${nameOf(second)} at ${at(a.end)}, ${lengthLabel(a.end - b.start)} late.`;
  }
  if (b.start <= now) return null;
  return b.end < a.end
    ? `Step out of ${nameOf(first)} at ${at(b.start)} for ${nameOf(second)}, then go back at ${at(b.end)}.`
    : `Leave ${nameOf(first)} at ${at(b.start)}, ${lengthLabel(a.end - b.start)} early, then join ${nameOf(second)}.`;
}
