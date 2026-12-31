import { calendarResponse } from "./calendar-event-status";
import type { CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import { isCountedBoardEvent } from "./calendar-board-event";

/**
 * Import-safe arithmetic for the Calendar Schedule tab. Every figure the tab
 * shows (meeting count, booked time, Live now, Starting soon, overlaps, free
 * windows) is derived here from real event instants and the real clock, never
 * from a sample date or a fixed offset.
 */

export const STARTING_SOON_MINUTES = 10;
const DAY_MS = 86_400_000;

export type ScheduleInterval = { start: number; end: number };

/** Pure civil-date arithmetic. UTC noon avoids every daylight-saving edge. */
export function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function isCivilDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Monday-first week, as in the approved design. */
export function weekStart(date: string): string {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return shiftDate(date, -((weekday + 6) % 7));
}

export function weekDays(date: string): string[] {
  const first = weekStart(date);
  return Array.from({ length: 7 }, (_, index) => shiftDate(first, index));
}

export function monthFirst(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export function shiftMonth(date: string, delta: number): string {
  const month = new Date(`${monthFirst(date)}T12:00:00Z`);
  month.setUTCMonth(month.getUTCMonth() + delta);
  const first = month.toISOString().slice(0, 10);
  const length = Number(shiftDate(nextMonthFirst(first), -1).slice(-2));
  return `${first.slice(0, 8)}${String(Math.min(Number(date.slice(-2)), length)).padStart(2, "0")}`;
}

function nextMonthFirst(first: string): string {
  const next = new Date(`${first}T12:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return next.toISOString().slice(0, 10);
}

/** Whole weeks (Monday first) covering the month of `date`. */
export function monthGrid(date: string): string[] {
  const first = monthFirst(date);
  const offset = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
  const length = Number(shiftDate(nextMonthFirst(first), -1).slice(-2));
  const cells = 7 * Math.ceil((length + offset) / 7);
  const start = shiftDate(first, -offset);
  return Array.from({ length: cells }, (_, index) => shiftDate(start, index));
}

function civilDateAt(instant: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
  const part = (type: string) => parts.find(value => value.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function firstInstantOnOrAfter(date: string, zone: string, low: number, high: number): number {
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (civilDateAt(middle, zone) < date) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The exact half-open instants of one civil day in `zone`. A day with a
 * daylight-saving change is 23 or 25 hours long, never a fixed 24.
 */
export function dayBounds(date: string, zone: string): ScheduleInterval {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  return {
    start: firstInstantOnOrAfter(date, zone, midnight - DAY_MS, midnight + DAY_MS),
    end: firstInstantOnOrAfter(shiftDate(date, 1), zone, midnight, midnight + 2 * DAY_MS),
  };
}

export function todayIn(now: number, zone: string): string {
  return civilDateAt(now, zone);
}

/** Instants of a timed event. All-day and malformed events have none. */
export function eventInterval(event: Pick<CalendarEventSummary, "start" | "end">): ScheduleInterval | null {
  const start = event.start?.dateTime ? Date.parse(event.start.dateTime) : NaN;
  const end = event.end?.dateTime ? Date.parse(event.end.dateTime) : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

export function isAllDayEvent(event: Pick<CalendarEventSummary, "start">): boolean {
  return Boolean(event.start?.date) && !event.start?.dateTime;
}

function declinedByOwner(event: CalendarEventSummary, accountEmail?: string | null): boolean {
  return Boolean(event.decline_view) || calendarResponse(event, accountEmail) === "declined";
}

/** Time the person is actually committed: scheduled, shown as busy and not declined. */
export function isBusyMeeting(event: CalendarEventSummary, accountEmail?: string | null): boolean {
  return isCountedBoardEvent(event) && !isAllDayEvent(event) && eventInterval(event) !== null
    && event.transparency !== "transparent" && !declinedByOwner(event, accountEmail ?? event.account_email);
}

/** Union of intervals clipped to the day, so overlapping meetings never double-count. */
export function mergedMinutes(intervals: ScheduleInterval[], within: ScheduleInterval): number {
  const clipped = intervals
    .map(item => ({ start: Math.max(item.start, within.start), end: Math.min(item.end, within.end) }))
    .filter(item => item.end > item.start)
    .sort((a, b) => a.start - b.start);
  let total = 0, covered = within.start;
  for (const item of clipped) {
    const from = Math.max(item.start, covered);
    if (item.end > from) { total += item.end - from; covered = item.end; }
  }
  return Math.round(total / 60_000);
}

export type DaySummary = { count: number; bookedMinutes: number };

/** Meetings touching the day and the minutes of that day they really occupy. */
export function summarizeDay(events: CalendarEventSummary[], bounds: ScheduleInterval): DaySummary {
  const busy = events.filter(event => isBusyMeeting(event));
  const intervals = busy.map(event => eventInterval(event)!).filter(item => item.start < bounds.end && item.end > bounds.start);
  return { count: intervals.length, bookedMinutes: mergedMinutes(intervals, bounds) };
}

/**
 * How many meetings a day has, the one figure for the banner and the day buttons: the ones that take
 * up time or, when there are none, the ones shown as free. All-day items are never counted.
 */
export function dayMeetingCount(events: CalendarEventSummary[], bounds: ScheduleInterval): number {
  return summarizeDay(events, bounds).count || events.filter(event => {
    const interval = isCountedBoardEvent(event) && !isAllDayEvent(event) ? eventInterval(event) : null;
    return interval !== null && interval.start < bounds.end && interval.end > bounds.start;
  }).length;
}

/**
 * The one line under the day's count. On today it names the next meeting still to start, never one that
 * has begun or ended; on any other day it names the first. Null when the day has no meeting to name.
 */
export function nextMeetingLine(starts: readonly number[], options: { now: number; today: boolean; zone: string }): string | null {
  const ordered = [...starts].sort((a, b) => a - b);
  if (!ordered.length) return null;
  const at = (instant: number) => clockLabel(instant, options.zone).replace(/\b(am|pm)\b/i, half => half.toUpperCase());
  if (!options.today || ordered[0]! > options.now) return `First at ${at(ordered[0]!)}`;
  const next = ordered.find(start => start > options.now);
  return next === undefined ? "No more today" : `Next at ${at(next)}`;
}

export function bookedLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

export function meetingCountLabel(count: number): string {
  return `${count} meeting${count === 1 ? "" : "s"}`;
}

export type MeetingPhase = "live" | "soon" | "scheduled" | "ended";

export function meetingPhase(event: CalendarEventSummary, now: number): MeetingPhase {
  const interval = eventInterval(event);
  if (!interval) return "scheduled";
  if (now >= interval.end) return "ended";
  if (now >= interval.start) return "live";
  return interval.start - now <= STARTING_SOON_MINUTES * 60_000 ? "soon" : "scheduled";
}

export type TimeSensitive = { phase: "live" | "soon"; meetings: CalendarEventSummary[]; startsInMinutes?: number };

/** Live meetings win; otherwise the earliest meetings starting within ten minutes. */
export function timeSensitiveMeetings(events: CalendarEventSummary[], now: number): TimeSensitive | null {
  const candidates = events.filter(event => isBusyMeeting(event));
  const live = candidates.filter(event => meetingPhase(event, now) === "live");
  if (live.length) return { phase: "live", meetings: live };
  const soon = candidates.filter(event => meetingPhase(event, now) === "soon")
    .sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start);
  if (!soon.length) return null;
  const first = eventInterval(soon[0]!)!.start;
  return { phase: "soon", meetings: soon.filter(event => eventInterval(event)!.start === first), startsInMinutes: Math.ceil((first - now) / 60_000) };
}

/** Half-open comparison: back-to-back meetings never overlap. */
export function overlaps(a: ScheduleInterval, b: ScheduleInterval): boolean {
  return a.start < b.end && b.start < a.end;
}

export function overlappingEvents(event: CalendarEventSummary, events: CalendarEventSummary[]): CalendarEventSummary[] {
  const own = eventInterval(event);
  if (!own || !isBusyMeeting(event)) return [];
  return events.filter(other => other !== event && isBusyMeeting(other) && overlaps(own, eventInterval(other)!));
}

export type OverlapSegment = ScheduleInterval & { events: CalendarEventSummary[] };

/**
 * The next stretch of time (not yet ended) in which two or more busy meetings
 * run together. Event boundaries split the day so every named meeting really
 * shares the reported minutes.
 */
export function nextOverlap(events: CalendarEventSummary[], now: number): OverlapSegment | null {
  const busy = events.filter(event => isBusyMeeting(event));
  const edges = [...new Set(busy.flatMap(event => { const item = eventInterval(event)!; return [item.start, item.end]; }))].sort((a, b) => a - b);
  for (let index = 1; index < edges.length; index++) {
    const start = edges[index - 1]!, end = edges[index]!;
    if (end <= now) continue;
    const active = busy.filter(event => overlaps(eventInterval(event)!, { start, end }));
    if (active.length >= 2) return { start, end, events: active };
  }
  return null;
}

/** The longest opening of at least `minimum` minutes, earliest on a tie. */
export function longestOpening<T extends CalendarOpening>(windows: T[], minimum = 30): (T & { minutes: number }) | null {
  let best: (T & { minutes: number }) | null = null;
  for (const window of windows) {
    const minutes = Math.floor((Date.parse(window.end_at) - Date.parse(window.start_at)) / 60_000);
    if (minutes >= minimum && (!best || minutes > best.minutes)) best = { ...window, minutes };
  }
  return best;
}

export function sortByStart(events: CalendarEventSummary[]): CalendarEventSummary[] {
  return [...events].sort((a, b) => {
    const left = eventInterval(a)?.start ?? Date.parse(`${a.start?.date ?? "9999-12-31"}T00:00:00Z`);
    const right = eventInterval(b)?.start ?? Date.parse(`${b.start?.date ?? "9999-12-31"}T00:00:00Z`);
    return left - right || (eventInterval(a)?.end ?? 0) - (eventInterval(b)?.end ?? 0) || a.title.localeCompare(b.title);
  });
}

/** Stable identity of one occurrence: account, calendar, event and recurring instance. */
export function occurrenceKey(event: Pick<CalendarEventSummary, "account_id" | "calendar_id" | "id">): string {
  return [event.account_id || "default", event.calendar_id || "primary", event.id || ""].join("\u001f");
}

/** Recurring series identity, shared by every occurrence of one meeting. */
export function seriesKey(event: Pick<CalendarEventSummary, "account_id" | "calendar_id" | "recurring_event_id">): string | null {
  return event.recurring_event_id ? [event.account_id || "default", event.calendar_id || "primary", event.recurring_event_id].join("\u001f") : null;
}

/** When this occurrence was first due, whatever time it was moved to since. */
function originalStart(event: CalendarEventSummary): string | null {
  const { dateTime, date } = event.original_start_time ?? {};
  if (!dateTime) return date || null;
  // An hour with no zone names a different moment on each account, so it proves nothing.
  const instant = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateTime) ? Date.parse(dateTime) : NaN;
  return Number.isFinite(instant) ? String(instant) : null;
}

/**
 * One meeting's name on every connected account it is on. A private agent names it `occurrence_ref`.
 * Every date of a repeating meeting shares its iCal UID, so one date moved onto the next is told apart by
 * when it was first due. A repeating copy that does not say so is never taken for another account's.
 */
export function sharedOccurrenceKey(event: CalendarEventSummary): string {
  const interval = eventInterval(event);
  if (!interval) return occurrenceKey(event);
  if (event.occurrence_ref) return `${event.occurrence_ref}\u001f${interval.start}`;
  const original = originalStart(event);
  if (!event.ical_uid || (!original && (event.recurring_event_id || event.original_start_time))) return occurrenceKey(event);
  return [event.ical_uid, original ?? "single", interval.start].join("\u001f");
}

/**
 * An inactive copy must not hide a live meeting on another account. Within each group keep
 * the organizer's copy.
 */
export function dedupeOccurrences(events: CalendarEventSummary[]): CalendarEventSummary[] {
  const priority = (event: CalendarEventSummary) => {
    if (event.status === "cancelled") return 0;
    if (declinedByOwner(event)) return 1;
    if (event.can_manage || event.organizer?.self) return 4;
    return calendarResponse(event) === "accepted" ? 3 : 2;
  };
  const once = new Map<string, CalendarEventSummary>();
  for (const event of events) {
    const key = sharedOccurrenceKey(event);
    const held = once.get(key);
    if (!held || priority(event) > priority(held)) once.set(key, event);
  }
  return [...once.values()];
}

export type RibbonKind = "recurring" | "weekdays" | "design" | "client" | "team" | "focus" | "personal" | "other";

/**
 * Card ribbon colour follows what the provider says about the event: a
 * recurring series, a Focus time block, or the event/calendar colour group.
 * Nothing is inferred from the title.
 */
export function ribbonKind(event: CalendarEventSummary): RibbonKind {
  if (event.event_type === "focusTime") return "focus";
  if (event.recurring_event_id) return "weekdays";
  const color = (event.event_color || event.calendar_color || "").toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(color)) return "client";
  const red = parseInt(color.slice(1, 3), 16), green = parseInt(color.slice(3, 5), 16), blue = parseInt(color.slice(5, 7), 16);
  if (green > red + 20 && green >= blue) return "design";
  if (red > 180 && green < 170) return "personal";
  if (blue > red + 40) return "team";
  return "other";
}

function clockParts(instant: number, zone: string): { time: string; period: string } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(instant));
  const part = (type: string) => parts.find(value => value.type === type)?.value ?? "";
  return { time: `${part("hour")}:${part("minute")}`, period: part("dayPeriod").toLowerCase() };
}

/** "11:45 am" */
export function clockLabel(instant: number, zone: string): string {
  const { time, period } = clockParts(instant, zone);
  return `${time} ${period}`;
}

/** "9:30–10:00 am" within one half of the day, "11:45 am–12:15 pm" across noon. */
export function rangeLabel(start: number, end: number, zone: string): string {
  const first = clockParts(start, zone), last = clockParts(end, zone);
  return first.period === last.period ? `${first.time}–${last.time} ${last.period}` : `${first.time} ${first.period}–${last.time} ${last.period}`;
}

/** The hours free time is offered in until someone asks for the rest of the day: weekdays, 9 am to 6 pm. */
const WORKDAY_OPENS = 9 * 60, WORKDAY_CLOSES = 18 * 60;

/** The least warning a slot offered for a meeting gives. The same 15 minutes a booking link keeps by default. */
export const SLOT_LEAD_MINUTES = 15;

/**
 * Slots of `minutes` inside free openings: the first quarter hour, then half-hour marks, so a start is
 * never an odd minute such as 6:29, and never sooner than `lead` minutes from now. Weekday working hours
 * only, unless `allHours` is asked for.
 */
export function openingSlots(openings: CalendarOpening[], minutes: number, now: number, zone: string, allHours = false, lead = SLOT_LEAD_MINUTES): ScheduleInterval[] {
  const minute = 60_000, length = minutes * minute, quarter = 15 * minute, half = 30 * minute;
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const wall = (instant: number) => {
    const parts = format.formatToParts(new Date(instant));
    const read = (type: string) => parts.find(item => item.type === type)?.value ?? "";
    return { weekday: read("weekday"), minutes: Number(read("hour")) * 60 + Number(read("minute")), seconds: Number(read("second")) };
  };
  /** The first instant at or after this one whose wall clock sits on the step. */
  const align = (instant: number, step: number) => {
    const at = wall(instant);
    return instant + ((step - ((at.minutes * minute + at.seconds * 1000) % step)) % step);
  };
  const offered = (start: number) => {
    if (allHours) return true;
    const at = wall(start);
    return at.weekday !== "Sat" && at.weekday !== "Sun" && at.minutes >= WORKDAY_OPENS && at.minutes + minutes <= WORKDAY_CLOSES;
  };
  const result: ScheduleInterval[] = [];
  for (const opening of openings) {
    const from = Math.max(Date.parse(opening.start_at), Math.ceil(now / minute + lead) * minute), to = Date.parse(opening.end_at);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const first = align(from, quarter), marks = align(from, half);
    const add = (start: number) => { if (start + length <= to && offered(start)) result.push({ start, end: start + length }); };
    if (first < marks) add(first);
    for (let start = marks; start + length <= to; start += half) add(start);
  }
  return result;
}
