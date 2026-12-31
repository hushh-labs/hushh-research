import { getLocalItem, removeLocalItem, setLocalItem } from "@/lib/utils/session-storage";

/**
 * Meeting reminders that pop up while One is open. The meetings are held in memory only, for one signed-in
 * owner: a meeting's name is never written to storage, and another account never sees it. The time the
 * owner picked is kept on this device, so a refresh or a locked vault does not put it back to the default.
 * What is kept is a scrambled mark for the meeting, the choice and when it starts: no name, guest or address.
 */
export type ReminderMeeting = {
  key: string;
  title: string;
  startAt: number;
  joinUrl: string | null;
  accountEmail: string;
  endAt?: number;
  guestNames?: string[];
  guestCount?: number;
  canManage?: boolean;
  eventId?: string;
  date?: string;
};

export const REMINDER_CHOICES = [
  { value: "default-10", label: "Default · 10 min before", minutes: 10 },
  { value: "5", label: "5 min before", minutes: 5 },
  { value: "15", label: "15 min before", minutes: 15 },
  { value: "30", label: "30 min before", minutes: 30 },
  { value: "none", label: "No reminder", minutes: null },
] as const;

let owner = "";
const meetings = new Map<string, ReminderMeeting>();
const choices = new Map<string, string>();
const shown = new Set<string>();
const snoozedUntil = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(listener => listener());

type Kept = Record<string, { choice: string; startAt: number }>;
const KEPT_PREFIX = "one:calendar-reminders:";
const KEPT_LIMIT = 200, KEPT_AFTER_MS = 24 * 60 * 60_000;
let kept: Kept = {};

/** A short one-way mark for a meeting key, which can hold a calendar's address. */
export function mark(key: string): string {
  let high = 0xdeadbeef, low = 0x41c6ce57;
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (low >>> 0).toString(36) + (high >>> 0).toString(36);
}

function readKept(userId: string): Kept {
  if (!userId) return {};
  try {
    const value: unknown = JSON.parse(getLocalItem(KEPT_PREFIX + userId) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value as Kept).filter(([, item]) =>
      REMINDER_CHOICES.some(option => option.value === item?.choice) && Number.isFinite(item.startAt)));
  } catch { return {}; }
}

/** Meetings long over are dropped here, so the store never grows past what is still ahead. */
function writeKept(userId: string, now = Date.now()): void {
  const live = Object.entries(kept).filter(([, item]) => item.startAt > now - KEPT_AFTER_MS)
    .sort(([, a], [, b]) => a.startAt - b.startAt).slice(0, KEPT_LIMIT);
  kept = Object.fromEntries(live);
  if (live.length) setLocalItem(KEPT_PREFIX + userId, JSON.stringify(kept));
  else removeLocalItem(KEPT_PREFIX + userId);
}

const stamp = (meeting: ReminderMeeting) => `${meeting.key}:${meeting.startAt}`;

function own(userId: string): void {
  if (owner === userId) return;
  owner = userId;
  kept = readKept(userId);
  meetings.clear();
  choices.clear();
  shown.clear();
  snoozedUntil.clear();
}

export function forgetReminders(): void {
  own("");
  emit();
}

/** A deleted or reset account leaves none of its choices on this device. */
export function forgetKeptReminderChoices(userId: string): void {
  if (owner === userId) { kept = {}; choices.clear(); }
  removeLocalItem(KEPT_PREFIX + userId);
}

export function subscribeReminders(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A day read in full: a held meeting that starts inside it and is no longer listed has left the day. */
export type WholeDay = { start: number; end: number; listed: ReadonlySet<string> };

/** The meetings Calendar currently lists for a day. A later read of the same meeting replaces what was held. */
export function rememberMeetings(userId: string, list: readonly ReminderMeeting[], gone: readonly string[] = [], whole?: WholeDay): void {
  own(userId);
  if (whole) {
    for (const [key, held] of meetings) {
      if (held.startAt >= whole.start && held.startAt < whole.end && !whole.listed.has(key)) meetings.delete(key);
    }
  }
  gone.forEach(key => meetings.delete(key));
  let moved = false;
  for (const meeting of list) {
    meetings.set(meeting.key, meeting);
    // A moved meeting keeps its choice for as long as its new time is ahead.
    const held = kept[mark(meeting.key)];
    if (held && held.startAt !== meeting.startAt) { held.startAt = meeting.startAt; moved = true; }
  }
  if (moved) writeKept(userId);
  emit();
}

/** A confirmed move or cancellation: the old time must not ring. The next read lists the new one. */
export function forgetMeeting(userId: string, accountId: string, eventId: string): void {
  own(userId);
  for (const key of meetings.keys()) {
    const [account, , id] = key.split("\u001f");
    if (account === accountId && id === eventId) meetings.delete(key);
  }
  emit();
}

export function reminderChoice(key: string, userId = owner): string {
  own(userId);
  return choices.get(key) ?? kept[mark(key)]?.choice ?? "default-10";
}

export function setReminderChoice(userId: string, meeting: ReminderMeeting, value: string): void {
  own(userId);
  meetings.set(meeting.key, meeting);
  choices.set(meeting.key, value);
  if (value === "default-10") delete kept[mark(meeting.key)];
  else kept[mark(meeting.key)] = { choice: value, startAt: meeting.startAt };
  writeKept(userId);
  // Choosing again arms it again.
  shown.delete(stamp(meeting));
  snoozedUntil.delete(stamp(meeting));
  emit();
}

export const hasReminders = (): boolean => meetings.size > 0;

/** The next reminder whose time has come and that has not been dismissed, for this owner only. */
export function dueReminder(userId: string, now: number): ReminderMeeting | null {
  if (!userId || userId !== owner) return null;
  for (const meeting of [...meetings.values()].sort((left, right) => left.startAt - right.startAt)) {
    const minutes = REMINDER_CHOICES.find(choice => choice.value === reminderChoice(meeting.key))?.minutes;
    const key = stamp(meeting);
    if (minutes === null || minutes === undefined || shown.has(key)) continue;
    const until = snoozedUntil.get(key);
    if (until !== undefined && now < until) continue;
    // Still worth saying until a minute after it begins (or after a snooze wakes).
    if (now >= meeting.startAt - minutes * 60_000 && now < Math.max(meeting.startAt + 60_000, until ?? 0)) return meeting;
  }
  return null;
}

export function snoozeReminder(meeting: ReminderMeeting, snoozeMs = 5 * 60_000): void {
  snoozedUntil.set(stamp(meeting), Date.now() + snoozeMs);
  emit();
}

export function dismissReminder(meeting: ReminderMeeting): void {
  snoozedUntil.delete(stamp(meeting));
  shown.add(stamp(meeting));
  emit();
}
