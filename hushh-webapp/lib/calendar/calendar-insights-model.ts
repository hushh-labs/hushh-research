import { bookingInstant } from "./calendar-booking-time";
import { isCountedBoardEvent } from "./calendar-board-event";
import {
  dayBounds, eventInterval, isBusyMeeting, isCivilDate, mergedMinutes, shiftDate,
  todayIn, weekDays, type ScheduleInterval,
} from "./calendar-schedule-model";
import type { CalendarEventSummary } from "./calendar-event-types";

const MINUTE = 60_000;
const DAYTIME_START = "09:00";
const DAYTIME_END = "17:00";

export type InsightAttachment = {
  kind: "notes" | "recording" | "transcript" | "shared";
  title: string;
  mime_type?: string | null;
  file_url?: string | null;
  file_id?: string | null;
};

export type InsightEvent = CalendarEventSummary & {
  id: string;
  account_id: string;
  calendar_id: string;
  attendee_count?: number;
  has_agenda?: boolean;
  can_edit?: boolean;
  occurrence_ref?: string | null;
  is_focus_block?: boolean;
  revision?: string | null;
  change?: { start_at: string; end_at: string; agent: boolean; changed_at: string };
  cancel_reason?: string | null;
  outcome?: string | null;
  attachments?: InsightAttachment[];
};

const cancelled = (event: InsightEvent) => event.status === "cancelled";

export function insightKey(event: InsightEvent): string {
  return JSON.stringify([event.account_id, event.calendar_id, event.id]);
}

function busyInterval(event: InsightEvent, zone: string): ScheduleInterval | null {
  if (cancelled(event) || event.transparency === "transparent" ||
      event.decline_view?.kind === "self" || event.attendees?.some(person => person.self && person.response_status === "declined")) return null;
  if (event.start?.date && event.end?.date && isCivilDate(event.start.date) && isCivilDate(event.end.date)) {
    return { start: dayBounds(event.start.date, zone).start, end: dayBounds(event.end.date, zone).start };
  }
  return eventInterval(event);
}

function openings(busy: ScheduleInterval[], bounds: ScheduleInterval): ScheduleInterval[] {
  const free: ScheduleInterval[] = [];
  let cursor = bounds.start;
  for (const { start, end } of busy) {
    if (start >= bounds.end) break;
    if (end <= cursor) continue;
    if (start > cursor) free.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  if (cursor < bounds.end) free.push({ start: cursor, end: bounds.end });
  return free;
}

export function insightsWeek(events: InsightEvent[], today: string, zone: string) {
  const meetings = events.filter(event => !event.is_focus_block && isBusyMeeting(event)).flatMap(event => {
    const interval = eventInterval(event);
    return interval ? [{ ...interval, event }] : [];
  });
  const busy = events.flatMap(event => busyInterval(event, zone) ?? []).sort((a, b) => a.start - b.start);
  const days = weekDays(today);
  function stats(date: string) {
    const bounds = dayBounds(date, zone);
    const daytime = {
      start: Date.parse(bookingInstant(date, DAYTIME_START, zone)),
      end: Date.parse(bookingInstant(date, DAYTIME_END, zone)),
    };
    const dayMeetings = meetings.filter(({ start, end }) => start < bounds.end && end > bounds.start);
    const seen = new Set(dayMeetings.map(({ event }) =>
      event.occurrence_ref || (event.ical_uid ? JSON.stringify([event.ical_uid, event.original_start_time || event.start]) : insightKey(event))));
    const free = openings(busy, daytime);
    const focus = free.filter(({ start, end }) => end - start >= 90 * MINUTE);
    return {
      date, meetings: seen.size, meetingMinutes: mergedMinutes(dayMeetings, bounds), free, focus,
      focusMinutes: focus.reduce((sum, { start, end }) => sum + (end - start) / MINUTE, 0),
    };
  }
  const week = days.map(stats);
  const prior = days.map(date => stats(shiftDate(date, -7)));
  return {
    week,
    meetingCount: week.reduce((sum, day) => sum + day.meetings, 0),
    meetingMinutes: week.reduce((sum, day) => sum + day.meetingMinutes, 0),
    delta: week.reduce((sum, day, index) => sum + day.meetingMinutes - prior[index]!.meetingMinutes, 0),
    focusMinutes: week.reduce((sum, day) => sum + day.focusMinutes, 0),
    focusCount: week.reduce((sum, day) => sum + day.focus.length, 0),
  };
}

export function firstFocusSlot(events: InsightEvent[], today: string, zone: string, now: number): ScheduleInterval | null {
  const model = insightsWeek(events, today, zone);
  const earliest = Math.ceil((now + 5 * MINUTE) / MINUTE) * MINUTE;
  for (const day of model.week) {
    if (day.date < today) continue;
    for (const slot of day.free) {
      const start = Math.max(slot.start, earliest);
      const end = start + 120 * MINUTE;
      if (end <= slot.end) return { start, end };
    }
  }
  return null;
}

export type InsightFix =
  | { kind: "shorten"; event: InsightEvent; next: InsightEvent; minutes: 25 | 55 }
  | { kind: "agenda"; event: InsightEvent };

export function insightsFixes(events: InsightEvent[], now: number): InsightFix[] {
  const end = now + 7 * 24 * 60 * MINUTE;
  const meetings = events.filter(event => !event.is_focus_block && isBusyMeeting(event)).flatMap(event => {
    const interval = eventInterval(event);
    return interval && interval.start >= now && interval.start < end ? [{ ...interval, event }] : [];
  }).sort((a, b) => a.start - b.start);
  const fixes: InsightFix[] = [];
  const starts = new Map(meetings.map(meeting => [meeting.start, meeting.event]));
  for (const { start, end, event } of meetings) {
    if (!event.can_edit) continue;
    const next = starts.get(end);
    const duration = (end - start) / MINUTE;
    if (next && (duration === 30 || duration === 60)) {
      fixes.push({ kind: "shorten", event, next, minutes: duration === 30 ? 25 : 55 });
    }
    if (start < now + 24 * 60 * MINUTE && (event.attendee_count ?? event.attendees?.length ?? 0) >= 2 &&
        !(event.has_agenda ?? Boolean(event.description?.trim()))) {
      fixes.push({ kind: "agenda", event });
    }
  }
  return fixes;
}

const normalized = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, " ").trim();

export function archiveDay(event: InsightEvent, zone: string): string | null {
  const start = event.start ?? event.original_start_time;
  if (start?.dateTime && Number.isFinite(Date.parse(start.dateTime))) return todayIn(Date.parse(start.dateTime), zone);
  return start?.date && isCivilDate(start.date) ? start.date : null;
}

export function insightAttendees(event: InsightEvent) {
  return (event.attendees ?? []).flatMap(person => {
    const email = person.email?.trim();
    if (!email || person.self || normalized(email) === normalized(event.account_email || "")) return [];
    return [{ key: normalized(email), label: person.display_name?.trim() || email }];
  });
}

/** The person who organised a meeting, when Calendar names one the owner can write to: never a shared calendar or a room. */
export function organiserAddress(event: InsightEvent): string {
  const email = event.organizer?.self ? "" : event.organizer?.email?.trim() ?? "";
  return /@(group|resource)\.calendar\.google\.com$/i.test(email) ? "" : email;
}

export function topInsightPeople(events: InsightEvent[]) {
  const counts = new Map<string, { key: string; label: string; count: number }>();
  for (const event of events) {
    for (const person of new Map(insightAttendees(event).map(person => [person.key, person])).values()) {
      const existing = counts.get(person.key);
      counts.set(person.key, { ...person, count: (existing?.count ?? 0) + 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, 8);
}

export function matchesArchive(event: InsightEvent, query: string, zone: string) {
  if (!query.trim()) return true;
  const date = archiveDay(event, zone);
  const dateParts = date ? new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" })
    .format(new Date(`${date}T12:00:00Z`)) : "";
  const day = date ? Number(date.slice(8)) : "";
  const people = insightAttendees(event).flatMap(person => [person.key, person.label]);
  return [event.title, event.cancel_reason, event.outcome, ...people, date, `${day} ${dateParts}`, `${dateParts} ${day}`]
    .some(value => value && normalized(value).includes(normalized(query)));
}

/** Over by now. A cancelled meeting counts only once its time has gone by: one still ahead is not in the past. */
export function isArchiveMeeting(event: InsightEvent, now: number, zone: string) {
  if (event.is_focus_block) return false;
  const allDayEnd = event.end?.date;
  const end = eventInterval(event)?.end ?? (isCivilDate(allDayEnd) ? dayBounds(allDayEnd, zone).start : undefined);
  if (cancelled(event)) {
    // Google can name a cancelled occurrence by its original start alone; then its day has to be over.
    const day = end === undefined ? archiveDay(event, zone) : null;
    return end !== undefined ? end <= now : day !== null && dayBounds(day, zone).end <= now;
  }
  return end !== undefined && end <= now && isCountedBoardEvent(event);
}
