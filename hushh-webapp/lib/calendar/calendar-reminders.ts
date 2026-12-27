/**
 * Meeting reminders that pop up while One is open. Held in memory only, for one signed-in owner: a meeting's
 * name is never written to storage, and another account never sees it.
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
const stamp = (meeting: ReminderMeeting) => `${meeting.key}:${meeting.startAt}`;

function own(userId: string): void {
  if (owner === userId) return;
  owner = userId;
  meetings.clear();
  choices.clear();
  shown.clear();
  snoozedUntil.clear();
}

export function forgetReminders(): void {
  own("");
  emit();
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
  list.forEach(meeting => meetings.set(meeting.key, meeting));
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

export function reminderChoice(key: string): string {
  return choices.get(key) ?? "default-10";
}

export function setReminderChoice(userId: string, meeting: ReminderMeeting, value: string): void {
  own(userId);
  meetings.set(meeting.key, meeting);
  choices.set(meeting.key, value);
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
