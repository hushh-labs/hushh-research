"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { clashesFor } from "@/lib/calendar/calendar-timeline-model";
import { rangeLabel } from "@/lib/calendar/calendar-schedule-model";
import { zoneAbbreviation } from "@/lib/calendar/calendar-insights-library-model";
import type { MeetingProposal } from "@/lib/mail/mail-brief-client";
import type { CalendarBoardDay } from "@/lib/services/google-calendar-service";
import { dueText } from "@/lib/calendar/calendar-followup-presentation";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import presentation from "./calendar-presentation.module.css";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";

export function MeetingReview({ request, zone, busy, onReview }: {
  request: FollowupRequest; zone: string; busy: boolean;
  onReview: (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) => void;
}) {
  if (request.state === "cancelled" || request.state === "dismissed" || request.booking_state === "booked") return null;
  return <MeetingTimeFields request={request} zone={zone} busy={busy}
    onReview={(start, end, tz) => onReview(request, start, end, tz)} />;
}

/** The small label type stays on the label; the controls inside keep the app's own 16px field type. */
const FIELD = "grid min-w-0 gap-1 text-[12px] font-medium leading-[17px] [&_button]:font-normal [&_button]:leading-6 [&_input]:font-normal [&_input]:leading-6";
/** The whole field opens the picker, not only the small icon at its end. */
const openPicker = (event: { currentTarget: HTMLInputElement }) => {
  try { event.currentTarget.showPicker?.(); } catch { /* A browser without a picker keeps typing. */ }
};
const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
/** A later time the same day, never past midnight. */
const after = (time: string, minutes: number) => {
  const total = Math.min(toMinutes(time) + minutes, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

export type ReadMeetingDay = (day: string, signal: AbortSignal, zone: string) => Promise<CalendarBoardDay>;

function Availability({ date, start, end, timeZone, readDay, choose }: MeetingProposal & {
  readDay: ReadMeetingDay; choose: (start: string, end: string) => void;
}) {
  const [result, setResult] = useState<{ read: ReadMeetingDay; date: string; zone: string; board: CalendarBoardDay | null }>();
  let from = 0, to = 0;
  try {
    from = Date.parse(bookingInstant(date, start, timeZone));
    to = Date.parse(bookingInstant(date, end, timeZone));
  } catch { /* The editor validates incomplete and ambiguous local times on submit. */ }
  const valid = from > Date.now() && to > from;
  // Only the day or calendar identity needs another read. Clock edits reuse its windows.
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void readDay(date, controller.signal, timeZone).catch(() => null).then(board => {
        if (!controller.signal.aborted) setResult({ read: readDay, date, zone: timeZone, board });
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [date, timeZone, readDay, valid]);
  if (!valid) return null;
  const board = result?.read === readDay && result.date === date && result.zone === timeZone ? result.board : undefined;
  const checked = board?.date === date && board.time_zone === timeZone && board.complete && board.conflicts_complete
    && board.accounts.length > 0 && board.accounts.every(account => account.status === "complete" && !account.unreadable_calendars.length);
  const windows = checked ? board.shared_free_windows.map(w => ({ start: Date.parse(w.start_at), end: Date.parse(w.end_at) })) : [];
  const clash = board && clashesFor(board, { start: from, end: to }).length > 0;
  const free = !clash && windows.some(w => w.start <= from && to <= w.end);
  const later = !free && windows.find(w => w.start >= to && w.end - w.start >= to - from
    && !clashesFor(board ?? null, { start: w.start, end: w.start + to - from }).length);
  const alternative = later && bookingLocalFields(new Date(later.start + to - from).toISOString(), timeZone);
  return <div role="status" className="flex flex-wrap items-center gap-x-2 text-sm">
    <span>{board === undefined ? "Checking your calendar…" : free ? "You’re free at that time."
      : clash ? "You’re already booked then." : checked ? "That time isn’t available." : "I couldn’t confirm you’re free."}</span>
    {later && alternative && alternative.date === date ? <button type="button" className="min-h-10 font-semibold text-[var(--app-accent)]"
      onClick={() => choose(bookingLocalFields(new Date(later.start).toISOString(), timeZone).time, alternative.time)}>
      Use {rangeLabel(later.start, later.start + to - from, timeZone)}
    </button> : null}
  </div>;
}

export function MeetingTimeFields({ proposal, readDay, request, zone, busy, onReview, onPropose, suggestedDate = "", buttonClassName = "justify-self-start rounded-[9px]", trailing }: {
  proposal?: MeetingProposal; readDay?: ReadMeetingDay;
  request?: FollowupRequest; zone: string; busy: boolean;
  onReview: (startAt: string, endAt: string, timeZone: string) => void;
  /** A day the request itself named, so the owner only has to pick the time. */
  suggestedDate?: string;
  onPropose?: (startAt: string, endAt: string, timeZone: string) => void;
  buttonClassName?: string;
  /** The other answers to the same request, on Schedule's own row. */
  trailing?: ReactNode;
}) {
  const missing = request?.ambiguities ?? [];
  const local = request?.proposed_at && !missing.includes("time_zone")
    ? bookingLocalFields(request.proposed_at, request.time_zone || zone) : null;
  const [date, setDate] = useState(missing.includes("date") ? "" : proposal?.date || local?.date || request?.proposed_date || suggestedDate);
  const [start, setStart] = useState(missing.includes("time") ? "" : proposal?.start || local?.time || "");
  const [end, setEnd] = useState(proposal?.end ?? (start && request && !missing.includes("duration") ? after(start, 30) : ""));
  const [timeZone, setTimeZone] = useState(missing.includes("time_zone") ? "" : proposal?.timeZone || request?.time_zone || zone);
  const [error, setError] = useState("");
  // Moving the start keeps the meeting as long as it was, half an hour when it had no length yet.
  const changeStart = (value: string) => {
    const length = start && end && toMinutes(end) > toMinutes(start) ? toMinutes(end) - toMinutes(start) : 30;
    setStart(value);
    setEnd(value ? after(value, length) : "");
    setError("");
  };
  const zones = [...new Set([zone, proposal?.timeZone, request?.time_zone, "UTC"].filter((value): value is string => Boolean(value)))];
  const choose = (submit: typeof onReview) => {
    if (!date || !start || !end || !timeZone) { setError("Choose the date, start, end and time zone first."); return; }
    try {
      const startAt = bookingInstant(date, start, timeZone);
      const endAt = bookingInstant(date, end, timeZone);
      if (Date.parse(startAt) <= Date.now()) { setError("Choose a future meeting time."); return; }
      if (Date.parse(endAt) <= Date.parse(startAt)) { setError("The end has to be after the start."); return; }
      const minutes = (Date.parse(endAt) - Date.parse(startAt)) / 60_000;
      if (readDay && (minutes < 5 || minutes > 180)) { setError("Choose a meeting between 5 minutes and 3 hours."); return; }
      submit(startAt, endAt, timeZone);
    } catch { setError("Choose a valid meeting time."); }
  };
  return <>
    <div className="grid grid-cols-2 gap-2">
      <label className={`${FIELD} col-span-2`}>Date<Input type="date" value={date} onClick={openPicker} onChange={event => { setDate(event.target.value); setError(""); }} /></label>
      <label className={FIELD}>Start<Input type="time" value={start} onClick={openPicker} onChange={event => changeStart(event.target.value)} /></label>
      <label className={FIELD}>End<Input type="time" value={end} onClick={openPicker} onChange={event => { setEnd(event.target.value); setError(""); }} /></label>
      <div className={`${FIELD} col-span-2`}><span>Time zone</span>
        <MorphyCombobox aria-label="Time zone" placeholder="Choose a time zone" value={timeZone} options={zones.map(value => ({ value, label: zoneAbbreviation(value, Date.parse(date + "T12:00Z") || Date.now()) }))}
          onValueChange={value => { setTimeZone(value); setError(""); }} />
      </div>
    </div>
    {readDay ? <Availability readDay={readDay} date={date} start={start} end={end} timeZone={timeZone}
      choose={(a, b) => { setStart(a); setEnd(b); setError(""); }} /> : null}
    {error ? <p role="alert" className={`${presentation.support} text-destructive`}>{error}</p> : null}
    <div className="flex flex-wrap items-center justify-end gap-2">
      {trailing}
      {onPropose ? <Button size="compact" variant="outline" disabled={busy} onClick={() => choose(onPropose)}>Propose time</Button> : null}
      <Button size="compact" className={buttonClassName} disabled={busy} onClick={() => choose(onReview)}>Schedule</Button>
    </div>
  </>;
}

/** Where a request stands against the Calendar, in the owner's words. */
export function meetingStatus(request: FollowupRequest, zone: string): string {
  if (request.booking_state === "booked") return "On your Calendar";
  if (request.state === "cancelled" || request.state === "dismissed") return "Not on your Calendar";
  const linked = request.linked_event;
  if (linked) return `Already on your Calendar: ${linked[1]}`;
  return `Meeting proposed · ${dueText(request, zone)} · Not on your Calendar yet`;
}
