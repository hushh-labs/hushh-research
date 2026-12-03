"use client";

import { useMemo, useState } from "react";
import { ChevronRight, FileText, Play } from "@/components/icons";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import type { CalendarMeetingReturnContext } from "@/lib/calendar/calendar-oauth-journey";
import { eventInterval, occurrenceKey, seriesKey } from "@/lib/calendar/calendar-schedule-model";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type { CalendarEventSummary, GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { meetingProvider } from "./calendar-schedule-presentation";
import { CalendarMeetingFiles } from "./calendar-meeting-files";
import { CalendarMeetingNotes } from "./calendar-meeting-notes";
import { useMeetingNotes } from "./use-meeting-notes";
import styles from "./calendar-meeting-workspace.module.css";

const RECENT_DATES = 3;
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
 * The meeting workspace: Notes and Recording for one exact occurrence of a meeting, the dates of the
 * series, what the notes decided and what is the owner's to do. Upcoming and live meetings have no files
 * yet, so they offer none; a completed meeting offers each file only when it is generated, available
 * and readable, and otherwise says why.
 */
export function CalendarMeetingWorkspace({ userId, account, event, occurrences, zone, now, initialKind, scheduleTasks, taskActions, getIdToken, getVaultOwnerToken, onAllowMeetingFiles }: {
  userId: string; account: GoogleCalendarAccount; event: CalendarEventSummary; occurrences: CalendarEventSummary[]; zone: string; now: number; initialKind: "notes" | "recording" | null;
  scheduleTasks: { followups: FollowupTask[] }; taskActions: ScheduleTaskActions | null;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onAllowMeetingFiles?: (accountId: string, context: CalendarMeetingReturnContext) => void;
}) {
  const series = seriesKey(event);
  const family = useMemo(() => {
    // One entry per real occurrence: the opened event, then the series' other occurrences at other times.
    const at = (item: CalendarEventSummary) => `${item.account_id}:${eventInterval(item)?.start}`;
    const seen = new Map<string, CalendarEventSummary>([[at(event), event]]);
    for (const item of occurrences) if (item.account_id === event.account_id && eventInterval(item) && !seen.has(at(item))) seen.set(at(item), item);
    return [...seen.values()].sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start);
  }, [event, occurrences]);
  const [chosen, setChosen] = useState(occurrenceKey(event));
  const [mode, setMode] = useState<"notes" | "recording">(initialKind ?? "notes");
  const [files, setFiles] = useState<{ key: string; notes: string; recording: string; done: boolean } | null>(null);
  const current = family.find(item => occurrenceKey(item) === chosen) ?? event;
  const interval = eventInterval(current)!;
  const ended = interval.end <= now;
  const dateOf = (item: CalendarEventSummary) => bookingLocalFields(new Date(eventInterval(item)!.start).toISOString(), zone).date;
  const date = dateOf(current);
  const key = `${occurrenceKey(current)}:${date}`;
  const completed = family.filter(item => eventInterval(item)!.end <= now).reverse();
  const recent = completed.slice(0, RECENT_DATES);
  if (ended && !recent.some(item => occurrenceKey(item) === occurrenceKey(current))) recent.push(current);
  const shown = recent.sort((a, b) => eventInterval(a)!.start - eventInterval(b)!.start);
  const older = completed.filter(item => !shown.some(item2 => occurrenceKey(item2) === occurrenceKey(item)));
  const next = family.find(item => eventInterval(item)!.start > interval.start);
  const earlier = completed.filter(item => eventInterval(item)!.start < interval.start).slice(0, COMPARE_WITH);
  const tracked = useMemo(() => scheduleTasks.followups.filter(task => task.series === series), [scheduleTasks.followups, series]);
  const notes = useMeetingNotes({
    enabled: ended && mode === "notes" && files?.key === key && files.notes === "available", userId, accountId: account.account_id,
    current: { event: current, date, timeZone: zone },
    earlier: earlier.map(item => ({ event: item, date: dateOf(item), timeZone: zone })),
    known: tracked.map(task => ({ ref: task.id, text: task.title })),
    getIdToken,
  });
  const cadence = cadenceLabel(family, zone);
  const provider = meetingProvider(current);
  const clock = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(interval.start));
  const whenLine = [new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" }).format(new Date(interval.start)), clock, cadence, provider, current.calendar_name || account.google_email].filter(Boolean).join(" · ");
  const pick = (item: CalendarEventSummary) => { setChosen(occurrenceKey(item)); setFiles(null); };
  const dateButton = (item: CalendarEventSummary) => <button key={occurrenceKey(item)} type="button" className={styles.dateChip} aria-pressed={occurrenceKey(item) === occurrenceKey(current)} onClick={() => pick(item)}>{chip(dateOf(item))}</button>;
  const fileProps = { userId, account, event: current, date, zone, getIdToken, getVaultOwnerToken, onAllowMeetingFiles };

  return <div className={styles.workspace} data-meeting-workspace data-phase={ended ? "ended" : "upcoming"}>
    <p className={styles.when}>{whenLine}</p>
    {ended ? <div className={styles.switch} role="group" aria-label="Meeting files">
      {(["notes", "recording"] as const).map(kind => <button key={kind} type="button" aria-pressed={mode === kind} aria-controls="meeting-workspace-panel" onClick={() => setMode(kind)}>
        {kind === "notes" ? <FileText aria-hidden /> : <Play aria-hidden />}{kind === "notes" ? "Notes" : "Recording"}</button>)}
    </div> : null}
    {shown.length > 1 || older.length || !ended ? <>
      {shown.length ? <div className={styles.dates} role="group" aria-label="Meeting dates">{shown.map(dateButton)}</div> : null}
      {older.length ? <details className={styles.older}><summary>Earlier dates</summary><div className={styles.dates}>{older.map(dateButton)}</div></details> : null}
    </> : null}
    <div id="meeting-workspace-panel" className={styles.panel} role="region" aria-label={`${chip(date)} ${mode}`}>
      {!ended ? <div className={styles.upcoming}>
        <p className={styles.empty}>{interval.start <= now ? "This meeting is in progress." : "This meeting hasn’t happened yet."} Notes and the recording appear after it ends.</p>
      </div> : mode === "notes" ? <>
        {notes.status !== "idle" ? <CalendarMeetingNotes workspace={notes.workspace} status={notes.status} series={series ?? occurrenceKey(current)}
          today={bookingLocalFields(new Date(now).toISOString(), zone).date} tracked={tracked} actions={taskActions} onOpenDate={day => { const match = family.find(item => dateOf(item) === day); if (match) pick(match); }} /> : null}
        <CalendarMeetingFiles key={key} {...fileProps} kind="notes" onFiles={value => setFiles(previous => previous && previous.key === key && previous.notes === value.notes && previous.recording === value.recording && previous.done === value.done ? previous : { key, ...value })} />
      </> : <CalendarMeetingFiles key={key} {...fileProps} kind="recording" />}
    </div>
    {ended && next ? <button type="button" className={styles.next} onClick={() => pick(next)}><span>Next meeting</span><span>{chip(dateOf(next))}<ChevronRight aria-hidden /></span></button> : null}
  </div>;
}
