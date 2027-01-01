"use client";

import { useMemo, useState } from "react";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { ArrowRight, CalendarClock, ChevronLeft, ChevronRight, Clock, Globe } from "@/components/icons";
import {
  clockLabel, dayBounds, eventInterval, isBusyMeeting, occurrenceKey, openingSlots, rangeLabel, shiftDate, sortByStart,
  timeSensitiveMeetings,
} from "@/lib/calendar/calendar-schedule-model";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import type { CalendarBoardAccount, CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import type { CalendarScheduleViewProps } from "./calendar-schedule-view";
import { meetingProvider } from "./calendar-schedule-presentation";
import { BookingArt } from "./calendar-booking-art";
import { OpeningList } from "./calendar-opening-list";
import styles from "./calendar-free-time.module.css";

const lengths = [[15, "15 min"], [30, "30 min"], [60, "1 hr"], [90, "90 min"], [120, "2 hr"], [180, "3 hr"]] as const;
const hours = [["Next openings", "First 3"], ["Weekday hours", "9 AM – 6 PM"], ["All hours", "24 hours"]] as const;
type Hours = (typeof hours)[number][0];
const durationOptions = lengths.map(([minutes, label]) => ({ value: String(minutes), label, keywords: String(minutes) }));
const availabilityOptions = hours.map(([label, hint]) => ({
  value: label, label, icon: <small className={styles.hint} aria-hidden>{hint}</small>,
}));

type FreeTimeProps = {
  props: Pick<CalendarScheduleViewProps, "date" | "today" | "now" | "zone" | "disabled" | "live" | "error" | "loading" | "onDate" | "onOpenEvent" | "onOpenGroup" | "onBook" | "onRetry">;
  events: CalendarEventSummary[];
  openings: CalendarOpening[];
  complete: boolean;
  accountId: string | null;
  scoped: CalendarBoardAccount[];
  onBack: () => void;
  onNavigate?: (date: string) => void;
};

export function FreeTime({ props, events, openings, complete, accountId, scoped, onBack, onNavigate }: FreeTimeProps) {
  const { date, today, now, zone, disabled } = props;
  const [duration, setDuration] = useState<number>(30);
  const [filter, setHours] = useState<Hours>("Weekday hours");
  const [preferred, choose] = useState<{ date: string; start: number } | null>(null);
  const navigate = onNavigate ?? props.onDate;
  const past = date < today;
  const checked = complete && !past && props.live !== false && !props.error;
  // The server's shared windows, including accounts outside the display filter,
  // are the only source of availability.
  const slots = useMemo(() => {
    if (!checked) return [];
    const day = dayBounds(date, zone);
    const withinDay = openings.flatMap(window => {
      const start = Math.max(day.start, Date.parse(window?.start_at));
      const end = Math.min(day.end, Date.parse(window?.end_at));
      return start < end ? [{ start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString() }] : [];
    });
    const repeated = day.end - day.start - 86_400_000;
    const available = (allHours: boolean) => {
      const times = openingSlots(withinDay, duration, now, zone, allHours);
      // The booking form rejects repeated wall times. Check both sides of the
      // clock change even if just one occurrence is present in the free windows.
      if (!repeated) return times;
      // The form adds the duration to the local start time. A slot across an
      // offset change would display a different end time on the next step.
      const zoneClock = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" });
      const offset = (ms: number) => zoneClock.formatToParts(ms).find(part => part.type === "timeZoneName")?.value;
      return times.filter(({ start, end }) => {
        if (offset(start) !== offset(end)) return false;
        if (repeated < 0) return true;
        const time = clockLabel(start, zone);
        return time !== clockLabel(start - repeated, zone) && time !== clockLabel(start + repeated, zone);
      });
    };
    if (filter === "All hours") return available(true);
    const weekday = available(false);
    if (filter === "Weekday hours") return weekday;
    return (weekday.length ? weekday : available(true)).slice(0, 3);
  }, [checked, filter, openings, duration, now, zone, date]);
  const desired = preferred?.date === date ? preferred.start : slots[0]?.start ?? now;
  const index = slots.reduce((i, slot, j) =>
    Math.abs(slot.start - desired) < Math.abs(slots[i]!.start - desired) ? j : i, 0);
  const slot = slots[index];
  const changed = preferred?.date === date && preferred.start !== slot?.start;
  const select = (i: number) => {
    const picked = slots[i];
    if (picked) choose({ date, start: picked.start });
  };
  const signal = date === today ? timeSensitiveMeetings(events, now) : null;
  const busy = sortByStart(events.filter(event => isBusyMeeting(event)));
  const stamp = new Date(date + "T12:00:00Z");
  const day = stamp.toLocaleDateString("en-GB", {
    timeZone: "UTC", weekday: "long", day: "numeric", month: "short",
  });
  const shortDay = stamp.toLocaleDateString("en-GB", {
    timeZone: "UTC", weekday: "short", day: "numeric", month: "short",
  });
  const rawZoneLabel = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "long" })
    .formatToParts(slot?.start ?? stamp).find(part => part.type === "timeZoneName")?.value ?? zone;
  const zoneLabel = calendarTimeZone(zone) === "Asia/Kolkata" && rawZoneLabel === "India Standard Time"
    ? "Indian Standard Time"
    : rawZoneLabel;
  const durationLabel = lengths.find(([minutes]) => minutes === duration)?.[1];
  const checking = !checked && !props.error && (props.live === false || props.loading);

  return <section className={styles.free} aria-label="Free time" data-calendar-free-time>
    <header className={styles.line}>
      <h2 tabIndex={-1}>Free time</h2>
      <button type="button" onClick={onBack}>Back to schedule</button>
    </header>
    {signal && <button type="button" className={styles.signal} data-phase={signal.phase}
      onClick={e => signal.meetings.length > 1
        ? props.onOpenGroup(signal.meetings, e.currentTarget)
        : props.onOpenEvent(signal.meetings[0]!, e.currentTarget)}>
      <span className={styles.signalState}><i aria-hidden />{signal.phase === "live" ? "Live now" : "In " + signal.startsInMinutes + " min"}</span>
      <strong>{signal.meetings.length === 1 ? signal.meetings[0]!.title : signal.meetings.length + " meetings"}</strong>
    </button>}
    <div className={styles.sheet}>
      <div className={styles.when}>
        <div className={styles.context} aria-live="polite" aria-atomic="true">
          <h3 data-one-type-role="title">{day}</h3>
          <span><Globe size={14} aria-hidden />{zoneLabel}</span>
        </div>
        <div className={styles.dateNav}>
          <button type="button" aria-label="Previous day" disabled={date <= today} onClick={() => navigate(shiftDate(date, -1))}>
            <ChevronLeft size={18} aria-hidden />
          </button>
          <button type="button" aria-label="Next day" onClick={() => navigate(past ? today : shiftDate(date, 1))}>
            <ChevronRight size={18} aria-hidden />
          </button>
        </div>
        <BookingArt start={slot?.start} zone={zone} />
      </div>
      {checked && (
        <div className={styles.settings}>
          <div className={styles.field}>
            <span aria-hidden><Clock size={20} />Duration</span>
            <MorphyCombobox aria-label="Duration" className={styles.choice} disabled={disabled}
              value={String(duration)} options={durationOptions} searchPlaceholder="Search durations"
              onValueChange={value => setDuration(Number(value))} />
          </div>
          <div className={styles.field}>
            <span aria-hidden><CalendarClock size={20} />Availability</span>
            <MorphyCombobox aria-label="Availability" className={styles.choice} disabled={disabled}
              contentClassName={styles.hoursList} align="end" value={filter} options={availabilityOptions}
              onValueChange={value => {
                const next = availabilityOptions.find(option => option.value === value);
                if (next) setHours(next.value);
              }} />
          </div>
        </div>
      )}
      {(checked || busy.length > 0) && <div className={styles.label}>
        {checked && <h3>{slots.length} {slots.length === 1 ? "opening" : "openings"}</h3>}
        {busy.length > 0 && <details className={styles.busy}>
          <summary>Busy times</summary>
          <ul>{busy.map(event => {
            const interval = eventInterval(event);
            if (!interval) return null;
            return <li key={occurrenceKey(event)}>
              <button type="button" onClick={e => props.onOpenEvent(event, e.currentTarget)}>
                <span>{event.title}<small>{[meetingProvider(event) || event.location, scoped.length > 1 ? event.account_email : ""].filter(Boolean).join(" · ")}</small></span>
                <span>{rangeLabel(interval.start, interval.end, zone)}</span>
              </button>
            </li>;
          })}</ul>
        </details>}
      </div>}
      {checked ? <>
        {!slot ? <p className={styles.none} role="status">
          {filter === "Weekday hours" ? "No openings in weekday hours, 9 am to 6 pm." : "No openings this long."}
        </p> : <OpeningList slots={slots} index={index} zone={zone} disabled={disabled} onSelect={select} />}
        {slot && <footer className={styles.footer}>
          <div className={styles.selection} aria-live="polite" aria-atomic="true">
            <Clock size={20} aria-hidden />
            <strong>{rangeLabel(slot.start, slot.end, zone).toUpperCase()}</strong>
            <span>{changed ? "Your previous time isn’t available." : durationLabel + " · " + shortDay}</span>
          </div>
          {changed ? <button type="button" className={styles.book} disabled={disabled} onClick={() => select(index)}>
            Use {clockLabel(slot.start, zone).toUpperCase()}
          </button> : <button type="button" className={styles.book} data-book-start={slot.start} disabled={disabled}
            aria-haspopup="dialog" onClick={e => props.onBook(slot, accountId, e.currentTarget)}>
            Schedule meeting <ArrowRight size={18} aria-hidden />
          </button>}
        </footer>}
      </> : <div className={styles.empty}>
        <p role="status">{past ? "Choose today or a later date." : checking ? "Checking free time" :
          "Availability is incomplete until every account is checked."}</p>
        {past ? <button type="button" onClick={() => navigate(today)}>Go to today</button> :
          !checking ? <button type="button" onClick={props.onRetry}>Retry check</button> : null}
      </div>}
    </div>
  </section>;
}
