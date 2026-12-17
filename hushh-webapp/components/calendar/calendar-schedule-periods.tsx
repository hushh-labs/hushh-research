"use client";

import { useMemo } from "react";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import {
  dayBounds, eventInterval, isBusyMeeting, monthGrid, rangeLabel, summarizeDay, weekDays, occurrenceKey,
  type ScheduleInterval,
} from "@/lib/calendar/calendar-schedule-model";
import styles from "./calendar-schedule-view.module.css";

/** Events of one civil day among a longer read, by their real instants. */
export function eventsOn(events: CalendarEventSummary[], date: string, zone: string): CalendarEventSummary[] {
  const bounds = dayBounds(date, zone);
  return events.filter(event => {
    const interval = eventInterval(event);
    if (interval) return interval.start < bounds.end && interval.end > bounds.start;
    const first = event.start?.date, last = event.end?.date;
    return Boolean(first && last && first <= date && last > date);
  });
}

function dateLabel(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(new Date(`${date}T12:00:00Z`));
}

function DateButton({ date, selected, today, zone, events, onPick, month }: {
  date: string; selected: string; today: string; zone: string; events: CalendarEventSummary[]; onPick: (date: string) => void; month?: string;
}) {
  const summary = summarizeDay(events, dayBounds(date, zone));
  const label = [dateLabel(date, { weekday: "long", day: "numeric", month: "long", year: "numeric" }), date === today ? "today" : "",
    `${summary.count} meeting${summary.count === 1 ? "" : "s"}`].filter(Boolean).join(", ");
  const outside = month ? !date.startsWith(month) : false;
  return <button type="button" className={[styles.date, events.length ? styles.booked : "", outside ? styles.outside : ""].filter(Boolean).join(" ")}
    aria-label={label} aria-pressed={date === selected} aria-current={date === today ? "date" : undefined} data-date={date} onClick={() => onPick(date)}>
    {month ? null : <span className={styles.weekday}>{date === today ? "Today" : dateLabel(date, { weekday: "short" })}</span>}
    <span className={styles.number}>{Number(date.slice(-2))}</span>
  </button>;
}

/** `open` draws the strip without a card around it: seven day tiles on the page itself. */
export function WeekStrip({ date, today, zone, events, onPick, open = false }: { date: string; today: string; zone: string; events: CalendarEventSummary[]; onPick: (date: string) => void; open?: boolean }) {
  return <div className={open ? styles.openStrip : styles.calendar}><div className={styles.week} role="group" aria-label="Choose a day">
    {weekDays(date).map(day => <DateButton key={day} date={day} selected={date} today={today} zone={zone} events={eventsOn(events, day, zone)} onPick={onPick} />)}
  </div></div>;
}

export function MonthGrid({ date, today, zone, events, onPick }: { date: string; today: string; zone: string; events: CalendarEventSummary[]; onPick: (date: string) => void }) {
  const days = monthGrid(date), month = date.slice(0, 7);
  return <div className={styles.calendar}><div className={styles.month} role="group" aria-label="Choose a date">
    {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(name => <span key={name} className={styles.monthDay} aria-hidden="true">{name}</span>)}
    {days.map(day => <DateButton key={day} date={day} selected={date} today={today} zone={zone} events={eventsOn(events, day, zone)} onPick={onPick} month={month} />)}
  </div></div>;
}

type Group = ScheduleInterval & { events: CalendarEventSummary[] };

/** Meetings that run together share one block, named by how many they are. */
function overlapGroups(events: CalendarEventSummary[]): Group[] {
  const groups: Group[] = [];
  for (const event of events.filter(item => isBusyMeeting(item)).sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start)) {
    const interval = eventInterval(event)!, previous = groups.at(-1);
    if (previous && interval.start < previous.end) { previous.end = Math.max(previous.end, interval.end); previous.events.push(event); }
    else groups.push({ ...interval, events: [event] });
  }
  return groups;
}

/** Hours of a civil day, in `zone`, as a fraction (0 to 24). Daylight-saving days still resolve by wall clock. */
function wallHours(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(instant));
  const read = (type: string) => Number(parts.find(item => item.type === type)?.value ?? 0);
  return read("hour") + read("minute") / 60;
}

export function WeekBoard({ date, today, zone, events, onPick, onOpenEvent, onOpenGroup }: {
  date: string; today: string; zone: string; events: CalendarEventSummary[]; onPick: (date: string) => void;
  onOpenEvent: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
  onOpenGroup: (events: CalendarEventSummary[], trigger: HTMLButtonElement) => void;
}) {
  const days = weekDays(date);
  const columns = useMemo(() => weekDays(date).map(day => ({ day, groups: overlapGroups(eventsOn(events, day, zone)) })), [date, events, zone]);
  const all = columns.flatMap(column => column.groups);
  if (!all.length) return <div className={styles.calendar}><p className={styles.emptyWeek}>No meetings this week.</p></div>;
  const startHour = Math.min(...all.map(item => Math.floor(wallHours(item.start, zone))), 19);
  const endHour = Math.min(24, Math.max(startHour + 5, Math.ceil(Math.max(...all.map(item => wallHours(item.end, zone) || 24)))));
  const hours = endHour - startHour, height = hours * (hours <= 10 ? 76 : 58);
  const offset = (instant: number, end = false) => ((end ? wallHours(instant, zone) || 24 : wallHours(instant, zone)) - startHour) / hours * 100;
  const hourLabel = (hour: number) => `${hour % 12 || 12} ${hour % 24 < 12 ? "am" : "pm"}`;
  return <div className={`${styles.calendar} ${styles.weekBoard}`}><div className={styles.board} role="group" aria-label="Schedule this week">
    <div className={styles.boardHead}><span />{days.map(day => <DateButton key={day} date={day} selected={date} today={today} zone={zone} events={eventsOn(events, day, zone)} onPick={onPick} />)}</div>
    <div className={styles.plot} style={{ height }}>
      <div className={styles.axis} aria-hidden="true">{Array.from({ length: hours + 1 }, (_, index) => <span key={index} className={styles.hour} style={{ top: `${index / hours * 100}%` }}>{hourLabel(startHour + index)}</span>)}</div>
      <div className={styles.cols}>
        {Array.from({ length: hours + 1 }, (_, index) => <i key={index} className={styles.rule} style={{ top: `${index / hours * 100}%` }} />)}
        {columns.map(({ day, groups }) => <div key={day} className={styles.dayCol} data-selected={day === date}>
          {groups.map(group => {
            const first = group.events[0]!, many = group.events.length > 1;
            const top = offset(group.start), span = Math.max(offset(group.end, true) - top, 2.5);
            const label = many ? `${group.events.length} meetings` : first.title;
            const time = rangeLabel(group.start, group.end, zone);
            return <button key={occurrenceKey(first)} type="button" className={styles.block} style={{ top: `${top}%`, height: `${span}%` }}
              aria-label={`${label}, ${dateLabel(day, { weekday: "long", day: "numeric", month: "long" })}, ${time}`} title={`${label}, ${time}`}
              onClick={event => many ? onOpenGroup(group.events, event.currentTarget) : onOpenEvent(first, event.currentTarget)}>
              <span className={styles.chip}><strong>{label}</strong>{span * height / 100 >= 36 ? <small>{time}</small> : null}</span>
            </button>;
          })}
        </div>)}
      </div>
    </div>
  </div></div>;
}
