import { getLocalItem, removeLocalItem, setLocalItem } from "@/lib/utils/session-storage";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { mark } from "./calendar-reminders";
import { clockLabel, eventInterval, overlaps, sharedOccurrenceKey } from "./calendar-schedule-model";

/**
 * The owner's choice to go to meetings that overlap. It changes nothing in Google. It is kept on this
 * device for the signed-in owner, so a refresh does not ask again, as scrambled marks with an end time:
 * no name, guest or address. A mark names a meeting and its time, so a moved meeting asks again.
 */
const PREFIX = "one:calendar-attend-both:";
/** Meetings held at most. A choice is kept or dropped whole, and the one just made is always kept. */
const LIMIT = 2_000;

/** One tap: every meeting it covered, held together, so a big clash is never remembered in part. */
type Choice = { until: number; members: string[] };

let owner = "";
let kept: Choice[] = [];
let version = 0;
const listeners = new Set<() => void>();

const isChoice = (value: unknown): value is Choice => {
  const choice = value as Choice | null;
  return Boolean(choice) && Number.isFinite(choice!.until) && Array.isArray(choice!.members) && choice!.members.every(member => typeof member === "string");
};

function own(userId: string): void {
  if (owner === userId) return;
  owner = userId;
  kept = [];
  if (!userId) return;
  try {
    const value: unknown = JSON.parse(getLocalItem(PREFIX + userId) ?? "[]");
    if (Array.isArray(value)) kept = value.filter(isChoice);
  } catch { /* A broken store only means the card asks again. */ }
}

const markOf = (event: CalendarEventSummary): string => {
  const time = eventInterval(event)!;
  return mark([sharedOccurrenceKey(event), time.start, time.end].join("\u001f"));
};

/** Whether each two of these that really overlap were chosen together, so one that ends or leaves does not reopen the rest. */
export function isAttendingAll(userId: string, events: readonly CalendarEventSummary[]): boolean {
  own(userId);
  if (events.length < 2 || !kept.length) return false;
  const members = events.map(markOf);
  const choices = kept.map(choice => new Set(choice.members));
  if (choices.some(choice => members.every(member => choice.has(member)))) return true;
  // Chosen in more than one tap: each overlapping two must share one of them.
  const spans = events.map(event => eventInterval(event)!);
  let met = false;
  for (let left = 0; left < members.length; left += 1) {
    for (let right = left + 1; right < members.length; right += 1) {
      if (!overlaps(spans[left]!, spans[right]!)) continue;
      if (!choices.some(choice => choice.has(members[left]!) && choice.has(members[right]!))) return false;
      met = true;
    }
  }
  return met;
}

export function setAttendingAll(userId: string, events: readonly CalendarEventSummary[], attending: boolean, now: number): void {
  own(userId);
  const members = [...new Set(events.map(markOf))];
  const chosen = new Set(members);
  // What is over is dropped here. A new choice replaces the ones it contains. Undo takes these meetings out of
  // every choice that joined two of them, and leaves the rest of that choice, which was about other meetings.
  const left = (choice: Choice): Choice[] => {
    const rest = choice.members.filter(member => !chosen.has(member));
    if (attending) return rest.length ? [choice] : [];
    if (choice.members.length - rest.length < 2) return [choice];
    return rest.length > 1 ? [{ ...choice, members: rest }] : [];
  };
  const others = kept.filter(choice => choice.until > now).flatMap(left).sort((a, b) => a.until - b.until);
  const next = attending ? [{ until: Math.max(...events.map(event => eventInterval(event)!.end)), members }] : [];
  let held = attending ? members.length : 0;
  for (const choice of others) {
    held += choice.members.length;
    if (held > LIMIT) break;
    next.push(choice);
  }
  kept = next;
  if (userId) {
    if (kept.length) setLocalItem(PREFIX + userId, JSON.stringify(kept));
    else removeLocalItem(PREFIX + userId);
  }
  version += 1;
  listeners.forEach(listener => listener());
}

/** A deleted or reset account leaves none of its choices on this device. */
export function forgetAttendingAll(userId: string): void {
  if (owner === userId) { kept = []; version += 1; }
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
