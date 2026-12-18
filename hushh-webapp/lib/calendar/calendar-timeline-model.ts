import type { CalendarBoardDay, CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import {
  dayBounds, dedupeOccurrences, eventInterval, isBusyMeeting, occurrenceKey, overlaps, ribbonKind,
  type ScheduleInterval,
} from "./calendar-schedule-model";

/**
 * Pure arithmetic for the Schedule day timeline, the Free time card and the inspector's Move check.
 * Everything comes from the day the board already read: real instants, the real clock and the free
 * windows every checked calendar agreed on. Nothing here asks a model, so the timeline paints with the
 * first board read and never waits for One.
 */

/** The hours the timeline spans, 7 AM to 11 PM. A meeting outside them widens it. The card scrolls inside a fixed height. */
export const DEFAULT_START_HOUR = 7;
export const DEFAULT_END_HOUR = 23;
/** Where a day with nothing to point at opens: 8 AM. */
export const QUIET_FOCUS_HOUR = 8;
/** One hour of the timeline, in CSS pixels. */
export const HOUR_PX = 80;
const MINUTE = 60_000;

export type TimelineVariant = "solid" | "sky" | "lavender" | "emerald";

/** Account identity dots, in the order the accounts are connected. A third account is violet. */
export const ACCOUNT_DOTS = ["#2563EB", "#059669", "#7C3AED"] as const;

export function accountSlot(accountIds: readonly string[], accountId: string | null | undefined): number {
  const index = accountIds.indexOf(accountId || "default");
  return index < 0 ? 0 : index % ACCOUNT_DOTS.length;
}

/** Wall-clock minutes since midnight in `zone`. */
function wallMinutes(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(instant));
  const read = (type: string) => Number(parts.find(item => item.type === type)?.value ?? 0);
  return read("hour") * 60 + read("minute");
}

/**
 * The tint follows what the provider says about the event (a Focus time block, a recurring series, its
 * calendar colour group), never its title. Solid blue is reserved for the meeting that is selected or live.
 */
export function eventVariant(event: CalendarEventSummary): Exclude<TimelineVariant, "solid"> {
  const kind = ribbonKind(event);
  if (kind === "focus" || kind === "design") return "emerald";
  if (kind === "weekdays" || kind === "recurring" || kind === "team") return "lavender";
  return "sky";
}

export type TimelineBlock = {
  key: string;
  event: CalendarEventSummary;
  /** Start and end as minutes from midnight, clipped to the civil day. */
  startMinute: number;
  endMinute: number;
  minutes: number;
  lane: number;
  lanes: number;
  variant: Exclude<TimelineVariant, "solid">;
};

export type TimelineLayout = {
  startHour: number;
  endHour: number;
  height: number;
  blocks: TimelineBlock[];
  /** Position of the current time as a percentage of the plot, or null when it is not on this day. */
  nowOffset: number | null;
};

/** Meetings that share time sit side by side; a cluster splits its width among its columns. */
function assignLanes(blocks: TimelineBlock[]): void {
  const sorted = [...blocks].sort((a, b) => a.startMinute - b.startMinute || b.endMinute - a.endMinute);
  let cluster: TimelineBlock[] = [];
  let clusterEnd = -1;
  const laneEnds: number[] = [];
  const flush = () => {
    for (const block of cluster) block.lanes = Math.max(1, laneEnds.length);
    cluster = [];
    laneEnds.length = 0;
    clusterEnd = -1;
  };
  for (const block of sorted) {
    if (cluster.length && block.startMinute >= clusterEnd) flush();
    let lane = laneEnds.findIndex(end => end <= block.startMinute);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = block.endMinute;
    block.lane = lane;
    cluster.push(block);
    clusterEnd = Math.max(clusterEnd, block.endMinute);
  }
  flush();
}

export function layoutTimeline(events: CalendarEventSummary[], date: string, zone: string, now: number, today: string): TimelineLayout {
  const bounds = dayBounds(date, zone);
  const blocks: TimelineBlock[] = [];
  for (const event of events) {
    const interval = eventInterval(event);
    if (!interval || interval.end <= bounds.start || interval.start >= bounds.end) continue;
    const startMinute = interval.start <= bounds.start ? 0 : wallMinutes(interval.start, zone);
    let endMinute = interval.end >= bounds.end ? 24 * 60 : wallMinutes(interval.end, zone);
    // A daylight-saving change can fold the wall clock back; the block still lasts as long as the event.
    if (endMinute <= startMinute) endMinute = Math.min(24 * 60, startMinute + Math.max(1, Math.round((interval.end - interval.start) / MINUTE)));
    blocks.push({ key: occurrenceKey(event), event, startMinute, endMinute, minutes: endMinute - startMinute, lane: 0, lanes: 1, variant: eventVariant(event) });
  }
  assignLanes(blocks);
  const first = blocks.length ? Math.min(...blocks.map(block => block.startMinute)) : DEFAULT_START_HOUR * 60;
  const last = blocks.length ? Math.max(...blocks.map(block => block.endMinute)) : DEFAULT_END_HOUR * 60;
  const startHour = Math.max(0, Math.min(DEFAULT_START_HOUR, Math.floor(first / 60)));
  const endHour = Math.min(24, Math.max(DEFAULT_END_HOUR, Math.ceil(last / 60)));
  const hours = endHour - startHour;
  const nowMinute = date === today && now >= bounds.start && now < bounds.end ? wallMinutes(now, zone) : null;
  const nowOffset = nowMinute !== null && nowMinute >= startHour * 60 && nowMinute <= endHour * 60
    ? (nowMinute - startHour * 60) / (hours * 60) * 100 : null;
  return { startHour, endHour, height: hours * HOUR_PX, blocks, nowOffset };
}

/**
 * The minute of the day the timeline opens on. Today it is the next meeting that has not ended (so a
 * meeting in progress counts), else the clock. Another day opens on its first meeting. A day with
 * nothing on it opens at 8 AM. Always inside the hours the layout draws.
 */
export function timelineFocusMinute(layout: TimelineLayout, options: { date: string; today: string; now: number; zone: string }): number {
  const { date, today, now, zone } = options;
  const isToday = date === today;
  const ahead = layout.blocks.filter(block => {
    if (!isToday) return true;
    const interval = eventInterval(block.event);
    return Boolean(interval && interval.end > now);
  });
  const first = ahead.length ? Math.min(...ahead.map(block => block.startMinute)) : null;
  const minute = first ?? (isToday ? wallMinutes(now, zone) : QUIET_FOCUS_HOUR * 60);
  return Math.max(layout.startHour * 60, Math.min(minute, layout.endHour * 60));
}

/** How far to scroll the plot so `minute` sits a little below the top edge, never past the start. */
export function timelineScrollTop(layout: TimelineLayout, minute: number, lead = 28): number {
  return Math.max(0, Math.round((minute - layout.startHour * 60) / 60 * HOUR_PX) - lead);
}

export function hourLabel(hour: number): string {
  const wrapped = hour % 24;
  return `${wrapped % 12 || 12} ${wrapped < 12 ? "AM" : "PM"}`;
}

export type FreeWindow = ScheduleInterval & { minutes: number };

/**
 * Open time every checked calendar agrees on, from now onward. A past day has none, and a window that
 * today's clock has already eaten into is shortened to what is really left.
 */
export function freeWindows(openings: CalendarOpening[], options: { now: number; date: string; today: string; minMinutes?: number }): FreeWindow[] {
  if (options.date < options.today) return [];
  const floor = options.date === options.today ? Math.ceil(options.now / MINUTE) * MINUTE : -Infinity;
  const minimum = options.minMinutes ?? 30;
  const windows: FreeWindow[] = [];
  for (const opening of openings) {
    const end = Date.parse(opening.end_at);
    const start = Math.max(Date.parse(opening.start_at), floor);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const minutes = Math.floor((end - start) / MINUTE);
    if (minutes >= minimum) windows.push({ start, end, minutes });
  }
  return windows.sort((a, b) => a.start - b.start);
}

/** The first `minutes` of a window, never past its end. */
export function slotWithin(window: ScheduleInterval, minutes: number): ScheduleInterval {
  return { start: window.start, end: Math.min(window.end, window.start + minutes * MINUTE) };
}

/** The longest window that still holds a block of `minutes`, earliest on a tie. */
export function windowFitting(windows: FreeWindow[], minutes: number): FreeWindow | null {
  let best: FreeWindow | null = null;
  for (const window of windows) if (window.minutes >= minutes && (!best || window.minutes > best.minutes)) best = window;
  return best;
}

export type ClashNote = { title: string; accountEmail: string };

/**
 * Meetings on any connected calendar that would overlap `interval`. The meeting being moved is ignored,
 * and a meeting the owner declined or shows as free never counts, exactly as the board counts busy time.
 */
export function clashesFor(board: CalendarBoardDay | null, interval: ScheduleInterval, ignoreKey?: string | null): ClashNote[] {
  if (!board) return [];
  const notes: ClashNote[] = [];
  const events = dedupeOccurrences(board.accounts.flatMap(account => account.events.map(event => ({ ...event, account_email: event.account_email || account.google_email }))));
  for (const event of events) {
    if (ignoreKey && occurrenceKey(event) === ignoreKey) continue;
    const own = eventInterval(event);
    if (!own || !isBusyMeeting(event) || !overlaps(interval, own)) continue;
    notes.push({ title: event.title || "Busy", accountEmail: event.account_email || "" });
  }
  return notes;
}

/** "Fri, 17 Dec": the civil day written for the inspector, the same in every browser's locale data. */
export function dayLabel(date: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).formatToParts(new Date(`${date}T12:00:00Z`));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? "";
  return `${part("weekday")}, ${part("day")} ${part("month")}`;
}
