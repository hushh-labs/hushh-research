"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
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

export function MeetingTimeFields({ request, zone, busy, onReview, suggestedDate = "", buttonClassName = "justify-self-start rounded-[9px]", trailing }: {
  request?: FollowupRequest; zone: string; busy: boolean;
  onReview: (startAt: string, endAt: string, timeZone: string) => void;
  /** A day the request itself named, so the owner only has to pick the time. */
  suggestedDate?: string;
  buttonClassName?: string;
  /** The other answers to the same request, on Schedule's own row. */
  trailing?: ReactNode;
}) {
  const missing = request?.ambiguities ?? [];
  const local = request?.proposed_at && !missing.includes("time_zone")
    ? bookingLocalFields(request.proposed_at, request.time_zone || zone) : null;
  const [date, setDate] = useState(missing.includes("date") ? "" : local?.date || request?.proposed_date || suggestedDate);
  const [start, setStart] = useState(missing.includes("time") ? "" : local?.time || "");
  const [end, setEnd] = useState(start && request && !missing.includes("duration") ? after(start, 30) : "");
  const [timeZone, setTimeZone] = useState(missing.includes("time_zone") ? "" : request?.time_zone || zone);
  const [error, setError] = useState("");
  // Moving the start keeps the meeting as long as it was, half an hour when it had no length yet.
  const changeStart = (value: string) => {
    const length = start && end && toMinutes(end) > toMinutes(start) ? toMinutes(end) - toMinutes(start) : 30;
    setStart(value);
    setEnd(value ? after(value, length) : "");
    setError("");
  };
  const zones = [...new Set([zone, request?.time_zone, "UTC"].filter((value): value is string => Boolean(value)))];
  return <>
    <div className="grid grid-cols-2 gap-2">
      <label className={`${FIELD} col-span-2`}>Date<Input type="date" value={date} onClick={openPicker} onChange={event => { setDate(event.target.value); setError(""); }} /></label>
      <label className={FIELD}>Start<Input type="time" value={start} onClick={openPicker} onChange={event => changeStart(event.target.value)} /></label>
      <label className={FIELD}>End<Input type="time" value={end} onClick={openPicker} onChange={event => { setEnd(event.target.value); setError(""); }} /></label>
      <div className={`${FIELD} col-span-2`}><span>Time zone</span>
        <MorphyCombobox aria-label="Time zone" placeholder="Choose a time zone" value={timeZone} options={zones.map(value => ({ value, label: value }))}
          onValueChange={value => { setTimeZone(value); setError(""); }} />
      </div>
    </div>
    {error ? <p role="alert" className={`${presentation.support} text-destructive`}>{error}</p> : null}
    <div className="flex flex-wrap items-center gap-2"><Button size="compact" className={buttonClassName} disabled={busy} onClick={() => {
      if (!date || !start || !end || !timeZone) { setError("Choose the date, start, end and time zone first."); return; }
      try {
        const startAt = bookingInstant(date, start, timeZone);
        const endAt = bookingInstant(date, end, timeZone);
        if (Date.parse(startAt) <= Date.now()) { setError("Choose a future meeting time."); return; }
        if (Date.parse(endAt) <= Date.parse(startAt)) { setError("The end has to be after the start."); return; }
        onReview(startAt, endAt, timeZone);
      } catch { setError("Choose a valid meeting time."); }
    }}>Schedule</Button>{trailing}</div>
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
