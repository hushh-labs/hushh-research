import type { CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import type { BriefFacts, BriefReply } from "./calendar-schedule-reads";
import { candidateSlots, focusStanding, needsFocusSuggestion, taskDeadline, type ScheduleTask } from "./calendar-focus-blocks";
import {
  clockLabel, eventInterval, isBusyMeeting, meetingPhase, nextOverlap, occurrenceKey, overlappingEvents, rangeLabel, sortByStart,
  type ScheduleInterval,
} from "./calendar-schedule-model";

export { FOCUS_BLOCK_MINUTES, type ScheduleTask } from "./calendar-focus-blocks";

/**
 * The "From One" panel, in two parts that never blur together.
 *
 * What One suggests (`BriefItem`) is chosen and worded by the Calendar agent from the owner's own
 * facts, then re-checked here: every meeting, task and slot it names must be one this code supplied,
 * and a Focus slot must still end by the task's real deadline. A suggestion that fails is dropped.
 * What the calendar simply shows (`BriefFact`) is composed from verified data with fixed labels. It is
 * the only thing shown when One is unavailable, and it is never presented as One's.
 */

export type BriefTopic = "focus" | "overlap" | "prep";

/** An earlier occurrence of an upcoming meeting, whose notes the server may read to prepare the owner. */
export type SchedulePrep = { eventKey: string; eventTitle: string; startAt: number; sourceDate: string; sourceLabel: string; quote: string };

export type BriefAction =
  | { kind: "focus"; slot: ScheduleInterval; task: ScheduleTask }
  | { kind: "overlap"; events: string[]; segment: ScheduleInterval }
  | { kind: "prep"; prep: SchedulePrep };

export type BriefItem = { key: BriefTopic; topic: string; title: string; detail: string; note: string; when: number; actionLabel: string; action: BriefAction };
export type BriefFact = { key: "overlap"; title: string; detail: string; when: number; events: string[]; segment: ScheduleInterval };

export type PrepSource = { meeting: CalendarEventSummary; earlier: CalendarEventSummary; sourceDate: string };

export type BriefInputs = {
  date: string; zone: string; now: number; events: CalendarEventSummary[]; openings: CalendarOpening[];
  tasks: ScheduleTask[]; prep: PrepSource[];
  /** A private agent names an earlier occurrence by its keyed id; the shared hub by calendar and event. */
  privateOwner: boolean;
  /** Events of a complete read covering each remembered Focus block's day, keyed by the block's task id; absent when unchecked. */
  observed: ReadonlyMap<string, CalendarEventSummary[]>;
};

export type BuiltBrief = {
  facts: BriefFacts; empty: boolean;
  meetings: Map<string, CalendarEventSummary>; tasks: Map<string, ScheduleTask>; slots: Map<string, ScheduleInterval>;
  /** What the brief rests on, so a stored answer is only reused while it still holds. */
  fingerprint: string;
};

/** Candidate slots are read from the next quarter hour, so a minute passing never changes what One is asked. */
const QUARTER_HOUR = 15 * 60_000;
const MAX_MEETINGS = 40;
const MAX_TASKS = 12;

function dueLabel(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

/** Groups of meetings that really run at the same time, found from the events and nothing else. */
export function overlapGroups(events: CalendarEventSummary[]): CalendarEventSummary[][] {
  const seen = new Set<string>(), groups: CalendarEventSummary[][] = [];
  for (const event of events) {
    const key = occurrenceKey(event);
    if (seen.has(key)) continue;
    const group = new Map<string, CalendarEventSummary>([[key, event]]);
    for (let queue = [event]; queue.length;) {
      const current = queue.pop()!;
      for (const other of overlappingEvents(current, events)) if (!group.has(occurrenceKey(other))) { group.set(occurrenceKey(other), other); queue.push(other); }
    }
    for (const member of group.keys()) seen.add(member);
    if (group.size > 1) groups.push(sortByStart([...group.values()]));
  }
  return groups;
}

/** What One is asked about: only facts the calendar and the owner's tasks really hold. */
export function buildBriefInputs(input: BriefInputs): BuiltBrief {
  const live = sortByStart(input.events.filter(event => isBusyMeeting(event) && eventInterval(event) && ["scheduled", "soon", "live"].includes(meetingPhase(event, input.now)))).slice(0, MAX_MEETINGS);
  const meetings = new Map<string, CalendarEventSummary>(), refOf = new Map<string, string>();
  live.forEach((event, index) => { meetings.set(`m${index + 1}`, event); refOf.set(occurrenceKey(event), `m${index + 1}`); });
  const overlaps = overlapGroups(live).slice(0, 10).map(group => group.map(event => refOf.get(occurrenceKey(event))!).filter(Boolean));

  const taskMap = new Map<string, ScheduleTask>(), slotMap = new Map<string, ScheduleInterval>();
  const tasks = [...input.tasks]
    .filter(task => needsFocusSuggestion(focusStanding(task.focusBlock, input.observed.get(task.id) ?? null, input.now)))
    .sort((a, b) => taskDeadline(a, input.zone) - taskDeadline(b, input.zone) || a.title.localeCompare(b.title))
    .flatMap(task => {
      const slots = candidateSlots(task, input.openings, Math.ceil(input.now / QUARTER_HOUR) * QUARTER_HOUR, input.zone);
      return slots.length ? [{ task, slots }] : [];
    }).slice(0, MAX_TASKS).map(({ task, slots }, index) => {
      const ref = `t${index + 1}`;
      taskMap.set(ref, task);
      return {
        ref, title: task.title, due_date: task.dueDate, due_time: task.dueTime ?? null,
        slots: slots.map((slot, at) => {
          const slotRef = `s${index + 1}_${at + 1}`;
          slotMap.set(slotRef, slot);
          return { slot_ref: slotRef, start_at: new Date(slot.start).toISOString(), end_at: new Date(slot.end).toISOString() };
        }),
      };
    });

  const prep = input.prep.flatMap(source => {
    const meetingRef = refOf.get(occurrenceKey(source.meeting));
    if (!meetingRef) return [];
    const earlier = source.earlier;
    return [{
      meeting_ref: meetingRef, source_date: source.sourceDate,
      ...(input.privateOwner
        ? (earlier.id ? { source_id: earlier.id } : {})
        : (earlier.account_id && earlier.calendar_id && earlier.id ? { account_id: earlier.account_id, calendar_id: earlier.calendar_id, event_id: earlier.id } : {})),
    }];
  }).slice(0, 2);

  const facts: BriefFacts = {
    date: input.date, time_zone: input.zone,
    meetings: [...meetings].map(([ref, event]) => ({ ref, title: event.title.slice(0, 200), phase: meetingPhase(event, input.now) === "live" ? "live" as const : "upcoming" as const })),
    overlaps, tasks, prep_sources: prep,
  };
  return {
    facts, meetings, tasks: taskMap, slots: slotMap, empty: !(tasks.length || overlaps.length || prep.length),
    fingerprint: JSON.stringify([facts, live.map(event => event.etag ?? event.updated ?? ""), input.tasks.map(task => task.focusBlock?.eventRef ?? "")]),
  };
}

/** One's reply, kept only where it still matches what was asked about. Anything else is dropped. */
export function toBriefItems(reply: BriefReply, built: BuiltBrief, ctx: { zone: string; now: number }): BriefItem[] {
  const items: BriefItem[] = [];
  for (const item of reply.items) {
    if (item.kind === "focus") {
      const task = built.tasks.get(item.task_ref ?? "");
      const slot = item.slot ? { start: Date.parse(item.slot.start_at), end: Date.parse(item.slot.end_at) } : null;
      const known = slot && [...built.slots.values()].some(candidate => candidate.start === slot.start && candidate.end === slot.end);
      if (!task || !slot || !known || slot.end > taskDeadline(task, ctx.zone) || slot.start < ctx.now) continue;
      items.push({ key: "focus", topic: "Focus time", title: item.headline, detail: `${rangeLabel(slot.start, slot.end, ctx.zone)} · due ${dueLabel(task.dueDate)}`, note: item.detail,
        when: slot.start, actionLabel: "Review time", action: { kind: "focus", slot, task } });
    } else if (item.kind === "overlap") {
      const events = (item.meeting_refs ?? []).map(ref => built.meetings.get(ref)).filter((event): event is CalendarEventSummary => Boolean(event));
      const segment = events.length > 1 ? nextOverlap(events, ctx.now) : null;
      if (!segment) continue;
      items.push({ key: "overlap", topic: "Overlap", title: item.headline, detail: `${events.map(event => event.title).join(" and ")} · ${rangeLabel(segment.start, segment.end, ctx.zone)}`, note: item.detail,
        when: segment.start, actionLabel: events.length === 2 ? "Review overlap" : "Review overlaps", action: { kind: "overlap", events: events.map(occurrenceKey), segment } });
    } else {
      const event = built.meetings.get(item.meeting_refs?.[0] ?? ""), start = event ? eventInterval(event)?.start : undefined;
      if (!event || start === undefined || !item.quote || !item.source_date) continue;
      const label = dueLabel(item.source_date);
      items.push({ key: "prep", topic: "Meeting prep", title: item.headline, detail: `${event.title} · ${clockLabel(start, ctx.zone)} · from ${label} notes`, note: item.detail, when: start, actionLabel: "Prepare with One",
        action: { kind: "prep", prep: { eventKey: occurrenceKey(event), eventTitle: event.title, startAt: start, sourceDate: item.source_date, sourceLabel: label, quote: item.quote } } });
    }
  }
  return items.sort((a, b) => a.when - b.when);
}

/** Facts the calendar itself shows, composed from the events with fixed words. Never One's suggestions. */
export function overlapFacts(events: CalendarEventSummary[], now: number, zone: string): BriefFact[] {
  const segment = nextOverlap(events, now);
  if (!segment) return [];
  const titles = segment.events.map(event => event.title), count = titles.length;
  return [{
    key: "overlap", when: segment.start, events: segment.events.map(occurrenceKey), segment,
    title: `${count === 2 ? "Two" : count} meetings overlap`,
    detail: count === 2 ? `${titles[0]} and ${titles[1]} · ${rangeLabel(segment.start, segment.end, zone)}` : `${rangeLabel(segment.start, segment.end, zone)} is booked ${count} times`,
  }];
}

export function eventsAtOccurrences(events: CalendarEventSummary[], keys: string[]): CalendarEventSummary[] {
  const wanted = new Set(keys);
  return sortByStart(events.filter(event => wanted.has(occurrenceKey(event))));
}
