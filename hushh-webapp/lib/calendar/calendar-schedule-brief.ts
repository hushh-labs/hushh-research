import type { CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import {
  clockLabel, eventInterval, nextOverlap, occurrenceKey, openingSlots, rangeLabel, sortByStart,
  type ScheduleInterval,
} from "./calendar-schedule-model";

/**
 * The "From One" panel. Every item here is grounded: it is built from meetings,
 * openings, tasks or meeting notes the person actually has, and names its source.
 * When nothing real supports a topic, that topic is simply absent.
 */

export type BriefTopic = "focus" | "overlap" | "prep";

export type BriefAction =
  | { kind: "focus"; slot: ScheduleInterval; task: ScheduleTask }
  | { kind: "overlap"; events: string[]; segment: ScheduleInterval }
  | { kind: "prep"; prep: SchedulePrep };

export type BriefItem = { key: BriefTopic; topic: string; title: string; detail: string; when: number; actionLabel: string; action: BriefAction };

/** A pending task the owner has, with the day it is due. No duration is ever assumed from the task. */
export type ScheduleTask = { id: string; title: string; dueDate: string; dueTime?: string | null };

/** An upcoming meeting and the earlier-occurrence notes it can be prepared from. */
export type SchedulePrep = {
  eventKey: string; eventTitle: string; startAt: number;
  /** The earlier occurrence the notes belong to, so the exact source can be opened. */
  sourceDate: string; sourceLabel: string; summary: string;
};

export const FOCUS_BLOCK_MINUTES = 30;

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function dueLabel(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

function meetingsEndingAt(events: CalendarEventSummary[], instant: number): CalendarEventSummary[] {
  return events.filter(event => eventInterval(event)?.end === instant);
}

/** The earliest-due pending task that has a real opening before it is due. */
export function focusBrief(input: {
  date: string; zone: string; now: number; tasks: ScheduleTask[]; reservedTaskIds: ReadonlySet<string>;
  /** Openings free on every connected calendar, so a block never lands on a clash. */
  openings: CalendarOpening[]; events: CalendarEventSummary[]; calendarCount: number;
}): BriefItem | null {
  const task = [...input.tasks]
    .filter(item => item.dueDate >= input.date && !input.reservedTaskIds.has(item.id))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || (a.dueTime ?? "99:99").localeCompare(b.dueTime ?? "99:99") || a.title.localeCompare(b.title))[0];
  if (!task) return null;
  const slot = openingSlots(input.openings, FOCUS_BLOCK_MINUTES, input.now, input.zone)[0];
  if (!slot) return null;
  const before = meetingsEndingAt(input.events, slot.start);
  const context = before.length === 1 ? `after ${before[0]!.title}` : `free across ${input.calendarCount} ${input.calendarCount === 1 ? "calendar" : "calendars"}`;
  return {
    key: "focus", topic: "Focus time", when: slot.start, actionLabel: "Review time",
    title: `${FOCUS_BLOCK_MINUTES} min to ${lowerFirst(task.title)}`,
    detail: `${rangeLabel(slot.start, slot.end, input.zone)} · ${context} · due ${dueLabel(task.dueDate)}`,
    action: { kind: "focus", slot, task },
  };
}

/** The next stretch in which two or more meetings run together, named by title and time. */
export function overlapBrief(events: CalendarEventSummary[], now: number, zone: string): BriefItem | null {
  const segment = nextOverlap(events, now);
  if (!segment) return null;
  const titles = segment.events.map(event => event.title);
  const count = segment.events.length;
  const time = rangeLabel(segment.start, segment.end, zone);
  return {
    key: "overlap", topic: "Overlap", when: segment.start, actionLabel: count === 2 ? "Review overlap" : "Review overlaps",
    title: `${count === 2 ? "Two" : count} meetings overlap`,
    detail: count === 2 ? `${titles[0]} and ${titles[1]} · ${time}` : `${time} is booked ${count} times`,
    action: { kind: "overlap", events: segment.events.map(occurrenceKey), segment },
  };
}

export function prepBrief(prep: SchedulePrep | null, zone: string): BriefItem | null {
  if (!prep) return null;
  return {
    key: "prep", topic: "Meeting prep", when: prep.startAt, actionLabel: "Prepare with One",
    title: `${prep.eventTitle} · ${clockLabel(prep.startAt, zone)}`,
    detail: prep.summary, action: { kind: "prep", prep },
  };
}

export function buildBrief(items: (BriefItem | null)[]): BriefItem[] {
  return items.filter((item): item is BriefItem => item !== null).sort((a, b) => a.when - b.when);
}

export function eventsAtOccurrences(events: CalendarEventSummary[], keys: string[]): CalendarEventSummary[] {
  const wanted = new Set(keys);
  return sortByStart(events.filter(event => wanted.has(occurrenceKey(event))));
}
