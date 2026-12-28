"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import {
  dayBounds, eventInterval, dayMeetingCount, isBusyMeeting, monthGrid, rangeLabel, shiftDate, weekDays, weekStart, occurrenceKey,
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

const formatters = new Map<string, Intl.DateTimeFormat>();
function dateLabel(date: string, options: Intl.DateTimeFormatOptions) {
  // A strip draws a hundred days; one formatter per shape keeps that from constructing hundreds.
  const shape = JSON.stringify(options);
  let format = formatters.get(shape);
  if (!format) { format = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }); formatters.set(shape, format); }
  return format.format(new Date(`${date}T12:00:00Z`));
}

/** `events` is null for a day the page has not read: it is drawn, but never described as free or busy. */
function DateButton({ date, selected, today, zone, events, onPick, month, count }: {
  date: string; selected: string; today: string; zone: string; events: CalendarEventSummary[] | null; onPick: (date: string) => void; month?: string;
  /** The count the page already shows for this day, so the two never differ. */
  count?: number | null;
}) {
  const meetings = count ?? (events ? dayMeetingCount(events, dayBounds(date, zone)) : null);
  const label = [dateLabel(date, { weekday: "long", day: "numeric", month: "long", year: "numeric" }), date === today ? "today" : "",
    meetings === null ? "" : `${meetings} meeting${meetings === 1 ? "" : "s"}`].filter(Boolean).join(", ");
  const outside = month ? !date.startsWith(month) : false;
  const past = date < today;
  return <button type="button" className={[styles.date, events?.length ? styles.booked : "", outside ? styles.outside : "", past ? styles.past : ""].filter(Boolean).join(" ")}
    aria-label={label} aria-pressed={date === selected} aria-current={date === today ? "date" : undefined} data-date={date} data-past={past ? "true" : undefined} onClick={() => onPick(date)}>
    {month ? null : <span className={styles.weekday}>{dateLabel(date, { weekday: "short" })}</span>}
    <span className={styles.number}>{Number(date.slice(-2))}</span>
  </button>;
}

/** Twelve weeks either side of the week on screen: a long glide, a short DOM. A date further out re-centres the strip. */
const STRIP_WEEKS_BEFORE = 12;
const STRIP_WEEKS = STRIP_WEEKS_BEFORE * 2 + 1;

/**
 * The day strip: Monday-first weeks in a row that scrolls sideways (touch, trackpad or wheel) and settles on a day.
 * It opens on the selected day's week, and a pick from the Choose date dialog brings that week into view. `open`
 * draws it without a card around it. `read` is the span of days the page has read; others are not described.
 */
export function WeekStrip({ date, today, zone, events, count = null, onPick, open = false, read, home = 0, onShownWeek }: {
  date: string; today: string; zone: string; events: CalendarEventSummary[]; onPick: (date: string) => void; open?: boolean;
  read?: { from: string; to: string } | null;
  /** The selected day's count as the page shows it, once that day has been read. */
  count?: number | null;
  /** Counts "Today" taps: each brings the selected day's week back, even when the day did not change. */
  home?: number;
  /** The Monday of the week scrolled into view. */
  onShownWeek?: (week: string) => void;
}) {
  const [anchor, setAnchor] = useState(date);
  const days = useMemo(() => {
    const first = shiftDate(weekStart(anchor), -7 * STRIP_WEEKS_BEFORE);
    return Array.from({ length: STRIP_WEEKS * 7 }, (_, index) => shiftDate(first, index));
  }, [anchor]);
  // A date outside the drawn weeks moves the weeks, not the owner's hand.
  if (date < days[0]! || date > days[days.length - 1]!) setAnchor(date);
  const scroller = useRef<HTMLDivElement>(null);
  const placed = useRef(false);
  const lastHome = useRef(home);
  const settle = useRef<number | null>(null);
  useEffect(() => () => { if (settle.current !== null) window.clearTimeout(settle.current); }, []);
  const scrolled = () => {
    if (!onShownWeek) return;
    if (settle.current !== null) window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => {
      const track = scroller.current, tile = track?.querySelector<HTMLElement>("[data-date]");
      if (!track?.clientWidth || !tile?.offsetWidth) return;
      // The day in the middle of the strip names the week on screen.
      const step = (track.scrollWidth || tile.offsetWidth * days.length) / days.length;
      const middle = days[Math.min(days.length - 1, Math.max(0, Math.floor((track.scrollLeft + track.clientWidth / 2) / step)))];
      if (middle) onShownWeek(weekStart(middle));
    }, 120);
  };
  useLayoutEffect(() => {
    const track = scroller.current;
    const tile = track?.querySelector<HTMLElement>(`[data-date="${date}"]`);
    const week = track?.querySelector<HTMLElement>(`[data-date="${weekStart(date)}"]`);
    if (!track || !tile || !week) return;
    const visible = tile.offsetLeft >= track.scrollLeft - 1 && tile.offsetLeft + tile.offsetWidth <= track.scrollLeft + track.clientWidth + 1;
    const asked = lastHome.current !== home;
    lastHome.current = home;
    if (placed.current && visible && !asked) return;
    const calm = !placed.current || (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    placed.current = true;
    if (typeof track.scrollTo === "function") track.scrollTo({ left: week.offsetLeft, behavior: calm ? "auto" : "smooth" });
    else track.scrollLeft = week.offsetLeft;
  }, [date, days, home]);
  const dayEvents = useMemo(() => new Map(days.filter(day => read && day >= read.from && day <= read.to).map(day => [day, eventsOn(events, day, zone)] as const)), [days, read, events, zone]);
  return <div className={open ? styles.openStrip : styles.calendar}>
    {/* A horizontal scroller inside a tabbed page: it keeps its own sideways drags from turning the Calendar tab. */}
    <div ref={scroller} onScroll={scrolled} className={`${styles.week} ${styles.stripScroll}`} role="group" aria-label="Choose a day" data-calendar-day-strip data-no-route-swipe data-swipe-views-horizontal-scroll>
      {days.map(day => <DateButton key={day} date={day} selected={date} today={today} zone={zone} events={dayEvents.get(day) ?? null} count={day === date ? count : null} onPick={onPick} />)}
    </div>
  </div>;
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
