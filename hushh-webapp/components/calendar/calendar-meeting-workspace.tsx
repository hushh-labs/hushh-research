"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FileText, Play } from "@/components/icons";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import type { CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { eventInterval, isBusyMeeting, occurrenceKey, seriesKey } from "@/lib/calendar/calendar-schedule-model";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { monthBefore } from "./calendar-meeting-detail";
import { meetingProvider } from "./calendar-schedule-presentation";
import { CalendarMeetingFiles } from "./calendar-meeting-files";
import { CalendarMeetingNotes } from "./calendar-meeting-notes";
import { useMeetingNotes } from "./use-meeting-notes";
import styles from "./calendar-meeting-workspace.module.css";

const COMPARE_WITH = 2;

function chip(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

/**
 * How often a series really repeats, read from its own occurrences. Nothing is assumed: with too few
 * occurrences to tell, no cadence is claimed.
 */
export function cadenceLabel(occurrences: CalendarEventSummary[], zone: string): string | null {
  const days = [...new Set(occurrences.map(item => eventInterval(item)).filter((item): item is NonNullable<typeof item> => Boolean(item))
    .map(item => bookingLocalFields(new Date(item.start).toISOString(), zone).date))].sort();
  if (days.length < 3) return null;
  const gaps = days.slice(1).map((day, index) => Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${days[index]}T12:00:00Z`)) / 86_400_000));
  const weekdays = days.map(day => new Date(`${day}T12:00:00Z`).getUTCDay());
  if (gaps.every(gap => gap === 1)) return "Daily";
  if (weekdays.every(day => day >= 1 && day <= 5) && gaps.every(gap => gap === 1 || gap === 3) && new Set(weekdays).size >= 4) return "Weekdays";
  if (gaps.every(gap => gap === 7)) return "Weekly";
  if (gaps.every(gap => gap === 14)) return "Every 2 weeks";
  return null;
}

/**
 * The completed occurrences the date strip offers: the real occurrences of this series from the
 * preceding calendar month up to yesterday in the schedule's time zone, oldest first. Today and the
 * future are never in it, a declined or cancelled occurrence is not a completed meeting, and the
 * occurrence the person opened is kept even when it is older, so their selection is preserved.
 */
export function historyOccurrences(family: CalendarEventSummary[], opened: CalendarEventSummary, now: number, zone: string, accountEmail: string | null): CalendarEventSummary[] {
  const today = bookingLocalFields(new Date(now).toISOString(), zone).date;
  const from = monthBefore(today);
  const day = (item: CalendarEventSummary) => bookingLocalFields(new Date(eventInterval(item)!.start).toISOString(), zone).date;
  return family.filter(item => {
    const interval = eventInterval(item);
    if (!interval || interval.end > now || day(item) >= today) return false;
    if (occurrenceKey(item) === occurrenceKey(opened)) return true;
    return day(item) >= from && isBusyMeeting(item, accountEmail);
  }).sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start);
}

/** The strip of dates: about three chips visible, moved sideways inside itself and never the whole dialog. */
function DateStrip({ items, selected, label, onPick }: { items: CalendarEventSummary[]; selected: string; label: (item: CalendarEventSummary) => string; onPick: (item: CalendarEventSummary) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const chosen = element.querySelector<HTMLElement>('[aria-pressed="true"]');
    // The selected date is brought into view; with none selected (today's own meeting) the latest dates are.
    element.scrollLeft = chosen ? chosen.offsetLeft - (element.clientWidth - chosen.offsetWidth) / 2 : element.scrollWidth;
  }, [selected, items.length]);
  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    // A mouse wheel moves the strip sideways when it can scroll; a trackpad or touch already does.
    const wheel = (event: WheelEvent) => {
      if (element.scrollWidth <= element.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      element.scrollLeft += event.deltaY;
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);
  return <div ref={strip} className={styles.strip} role="group" aria-label="Meeting dates">
    {items.map(item => <button key={occurrenceKey(item)} type="button" className={styles.dateChip} aria-pressed={occurrenceKey(item) === selected} onClick={() => onPick(item)}>{label(item)}</button>)}
  </div>;
}

/**
 * The meeting workspace of a recurring meeting: Notes and Recording for one exact occurrence, a strip of
 * the last month's completed dates, a line or two on what the notes decided, the follow-up that is the
 * owner's, the original notes files and the next meeting. Upcoming and live occurrences have no files yet,
 * so they offer none; a completed one offers each file only when it is generated, available and readable,
 * and otherwise says why. A meeting that does not repeat has no dates or next meeting, only its files.
 */
export function CalendarMeetingWorkspace({ userId, account, event, occurrences, zone, now, initialKind, scheduleTasks, taskActions, getIdToken, getVaultOwnerToken, onAllowMeetingFiles }: {
  userId: string; account: GoogleCalendarAccount; event: CalendarEventSummary; occurrences: CalendarEventSummary[]; zone: string; now: number; initialKind: "notes" | "recording" | null;
  scheduleTasks: { followups: FollowupTask[] }; taskActions: ScheduleTaskActions | null;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
}) {
  const series = seriesKey(event);
  const recurring = series !== null;
  const family = useMemo(() => {
    // One entry per real occurrence: the opened event, then the series' other occurrences at other times.
    const at = (item: CalendarEventSummary) => `${item.account_id}:${eventInterval(item)?.start}`;
    const seen = new Map<string, CalendarEventSummary>([[at(event), event]]);
    if (recurring) for (const item of occurrences) if (item.account_id === event.account_id && eventInterval(item) && !seen.has(at(item))) seen.set(at(item), item);
    return [...seen.values()].sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start);
  }, [event, occurrences, recurring]);
  const dateOf = (item: CalendarEventSummary) => bookingLocalFields(new Date(eventInterval(item)!.start).toISOString(), zone).date;
  const history = useMemo(() => recurring ? historyOccurrences(family, event, now, zone, account.google_email || null) : [], [family, event, now, zone, account.google_email, recurring]);
  const openedEnded = eventInterval(event)!.end <= now;
  // A completed meeting opens exactly as chosen; an upcoming or live one opens on the latest completed date.
  const fallback = openedEnded ? event : history.at(-1) ?? event;
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<"notes" | "recording">(initialKind ?? "notes");
  const [files, setFiles] = useState<{ key: string; notes: string; recording: string; done: boolean } | null>(null);
  const current = family.find(item => occurrenceKey(item) === (picked ?? occurrenceKey(fallback))) ?? fallback;
  const interval = eventInterval(current)!;
  const ended = interval.end <= now;
  const date = dateOf(current);
  const key = `${occurrenceKey(current)}:${date}`;
  const completed = family.filter(item => eventInterval(item)!.end <= now);
  // The next scheduled occurrence is the first one still to come, whichever date is being read.
  const next = recurring ? family.find(item => eventInterval(item)!.start > now) : undefined;
  const earlier = completed.filter(item => eventInterval(item)!.start < interval.start).slice(-COMPARE_WITH).reverse();
  const tracked = useMemo(() => scheduleTasks.followups.filter(task => task.series === series), [scheduleTasks.followups, series]);
  const notes = useMeetingNotes({
    enabled: ended && mode === "notes" && files?.key === key && files.notes === "available", userId, accountId: account.account_id,
    current: { event: current, date, timeZone: zone },
    earlier: earlier.map(item => ({ event: item, date: dateOf(item), timeZone: zone })),
    known: tracked.map(task => ({ ref: task.id, text: task.title })),
    getIdToken,
  });
  const cadence = recurring ? cadenceLabel(family, zone) : null;
  const provider = meetingProvider(current);
  const clock = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(interval.start));
  const whenLine = [new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" }).format(new Date(interval.start)), clock, cadence, provider, current.calendar_name || account.google_email].filter(Boolean).join(" · ");
  const pick = (item: CalendarEventSummary) => { setPicked(occurrenceKey(item)); setFiles(null); };
  const sameDay = (item: CalendarEventSummary) => history.filter(other => dateOf(other) === dateOf(item)).length > 1;
  const chipLabel = (item: CalendarEventSummary) => sameDay(item)
    ? `${chip(dateOf(item))} · ${new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(eventInterval(item)!.start)).replace(" AM", " am").replace(" PM", " pm")}` : chip(dateOf(item));
  const fileProps = { userId, account, event: current, date, zone, getIdToken, getVaultOwnerToken, onAllowMeetingFiles };
  const tabs = ended ? <div className={styles.switch} role="group" aria-label="Meeting files">
    {(["notes", "recording"] as const).map(kind => <button key={kind} type="button" aria-pressed={mode === kind} aria-controls="meeting-workspace-panel" onClick={() => setMode(kind)}>
      {kind === "notes" ? <FileText aria-hidden /> : <Play aria-hidden />}{kind === "notes" ? "Notes" : "Recording"}</button>)}
  </div> : null;

  return <div className={styles.workspace} data-meeting-workspace data-recurring={recurring} data-phase={ended ? "ended" : "upcoming"}>
    {recurring ? <>
      <h3 className={styles.heading}>Meeting workspace</h3>
      <p className={styles.when}>{whenLine}</p>
    </> : null}
    {tabs}
    {recurring && history.length ? <DateStrip items={history} selected={occurrenceKey(current)} label={chipLabel} onPick={pick} /> : null}
    <div id="meeting-workspace-panel" className={styles.panel} role="region" aria-label={`${chip(date)} ${mode}`}>
      {!ended ? <div className={styles.upcoming}>
        <p className={styles.empty}>{interval.start <= now ? "This meeting is in progress." : "This meeting hasn’t happened yet."} Notes and the recording appear after it ends.</p>
      </div> : mode === "notes" ? <>
        {notes.status !== "idle" ? <CalendarMeetingNotes workspace={notes.workspace} status={notes.status} series={series ?? occurrenceKey(current)}
          today={bookingLocalFields(new Date(now).toISOString(), zone).date} tracked={tracked} actions={taskActions} /> : null}
        <CalendarMeetingFiles key={key} {...fileProps} kind="notes" onFiles={value => setFiles(previous => previous && previous.key === key && previous.notes === value.notes && previous.recording === value.recording && previous.done === value.done ? previous : { key, ...value })} />
      </> : <CalendarMeetingFiles key={key} {...fileProps} kind="recording" />}
    </div>
    {next && occurrenceKey(next) !== occurrenceKey(current) ? <button type="button" className={styles.next} onClick={() => pick(next)}><span>Next meeting</span><span>{chip(dateOf(next))}<ChevronRight aria-hidden /></span></button> : null}
  </div>;
}
