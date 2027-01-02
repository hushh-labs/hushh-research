"use client";

import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import {
  AlertTriangle,
  CalendarClock,
  CameraIcon,
  MapPinIcon,
  UsersThreeIcon,
} from "@/components/icons";

import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import calendarPresentation from "@/components/calendar/calendar-presentation.module.css";
import { calendarTimeZoneOffset, calendarTimeZoneOffsetRange } from "@/lib/calendar/calendar-time-zone";
import type { CalendarCardPlace } from "@/lib/agent/calendar-card-queue";
import { isCalendarCivilDate, type CalendarReminderReview, type CalendarWeeklyReview } from "@/lib/agent/calendar-proposal-review";

export type CalendarProposalAction = "create" | "reschedule" | "cancel";
export type CalendarGmailReplyPreview = { to: string[]; subject: string; body: string };

export type CalendarProposalConflict = {
  title: string | null;
  startAt: string | null;
};

export type AgentCalendarProposalCardProps = {
  action: CalendarProposalAction;
  accountId?: string | null;
  locationCleared?: boolean;
  descriptionCleared?: boolean;
  attendeesRemoved?: string[];
  attendeesAdded?: string[];
  metadataOnly?: boolean;
  weeklyRecurrence?: CalendarWeeklyReview;
  reminders?: CalendarReminderReview;
  remindersReplacesDefaults?: boolean;
  title: string | null;
  startAt: string | null;
  endAt: string | null;
  timeZone?: string;
  /** The server's owner-local date and time window, the same words the chat reply uses. */
  dateLabel?: string;
  timeWindow?: string;
  /** Why the meeting is on a later day than asked; a move is never silent. */
  moveNote?: string;
  attendees: string[];
  attendeeNames?: Readonly<Record<string, string>>;
  location: string | null;
  description?: string | null;
  sendUpdates: boolean;
  googleMeet?: boolean;
  gmailReply?: CalendarGmailReplyPreview;
  calendarLabel?: string;
  conflicts: CalendarProposalConflict[];
  /** Which one this is, when one message asked for several. */
  place?: CalendarCardPlace;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  timeOptions?: string[];
  onChangeTime?: (startAt: string) => void;
  validationError?: string | null;
  reviewPulse?: boolean;
  reviewNudge?: string | null;
};

const VERB_LABEL: Record<CalendarProposalAction, string> = {
  create: "Schedule",
  reschedule: "Reschedule",
  cancel: "Cancel",
};

function formatDateTime(value: string | null, timeZone?: string): string {
  if (!value) return "";
  if (isCalendarCivilDate(value)) return formatCivilDate(value) + " · All day";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatTimeOnly(value: string | null, timeZone?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString(undefined, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "Sat, Sep 20, 3:00 PM – 3:30 PM"; falls back to just the start when there's no end. */
function formatRange(startAt: string | null, endAt: string | null, timeZone?: string): string {
  if (!startAt) return "";
  const start = formatDateTime(startAt, timeZone);
  const day = (value: string) => new Date(value).toLocaleDateString("en-CA", { timeZone });
  const end = endAt ? day(startAt) === day(endAt) ? formatTimeOnly(endAt, timeZone) : formatDateTime(endAt, timeZone) : "";
  return end ? `${start} – ${end}` : start;
}

/** A display label is never a delivery target. Keep exact addresses available
 * even when two connections have the same name. */
function GuestList({ addresses, names, change }: {
  addresses: string[];
  names?: Readonly<Record<string, string>>;
  change?: "add" | "remove";
}) {
  if (!addresses.length) return null;
  const label = change ? `Guests to ${change}` : addresses.length === 1 ? "Guest" : "Guests";
  const guestName = (address: string) => names && Object.hasOwn(names, address) ? names[address] : undefined;
  const known = addresses.map(guestName).filter((name): name is string => Boolean(name)).slice(0, 2);
  if (!known.length && addresses.length <= 2) {
    return <p className="min-w-0 [overflow-wrap:anywhere]">{label}: {addresses.join(", ")}</p>;
  }
  const remaining = addresses.length - known.length;
  const audience = known.length
    ? known.join(", ") + (remaining ? ` + ${remaining} ${remaining === 1 ? "other" : "others"}` : "")
    : `${addresses.length} guests`;
  return (
    <details className="min-w-0 [overflow-wrap:anywhere]">
      <summary className="cursor-pointer py-2 font-medium text-foreground focus-visible:outline-2">
        {change ? label + ": " : null}
        <span>{audience}</span>
      </summary>
      <ul className="space-y-1 pb-2">
        {addresses.map((address, index) => (
          <li key={index} className="grid min-w-0">
            {guestName(address) ? <bdi>{guestName(address)}</bdi> : null}
            <bdi>{address}</bdi>
          </li>
        ))}
      </ul>
    </details>
  );
}

function formatCivilDate(value: string): string {
  if (!isCalendarCivilDate(value)) return value;
  return new Date(value + "T12:00:00Z").toLocaleDateString(undefined, {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
}

function formatAllDayRange(start: string | null, end: string | null): string {
  if (!isCalendarCivilDate(start) || !isCalendarCivilDate(end)) return "";
  const last = new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
  return formatCivilDate(start) + (last !== start ? " – " + formatCivilDate(last) : "") + " · All day";
}

/**
 * A structured, "One"-styled confirmation card for a Calendar
 * create/reschedule/cancel proposal (delegateAgentId "agent_calendar", type
 * "calendar.execute_proposal") -- replaces the generic summary-string
 * SpecialistDirectiveCard so the person sees the actual title/time/attendees
 * as distinct fields, not one flattened sentence, before confirming.
 *
 * `cancel` renders a visually distinct (destructive-toned) variant since,
 * unlike create/reschedule, it can't be undone from this card.
 */
export function AgentCalendarProposalCard({
  action,
  accountId,
  locationCleared,
  descriptionCleared,
  attendeesRemoved = [],
  attendeesAdded = [],
  metadataOnly = false,
  weeklyRecurrence,
  reminders,
  remindersReplacesDefaults = false,
  title,
  startAt,
  endAt,
  timeZone,
  dateLabel,
  timeWindow,
  moveNote,
  attendees,
  attendeeNames,
  location,
  description,
  sendUpdates,
  googleMeet = false,
  gmailReply,
  calendarLabel,
  conflicts,
  place,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
  onChangeTime,
  timeOptions = [],
  validationError,
  reviewPulse = false,
  reviewNudge = null,
}: AgentCalendarProposalCardProps) {
  const [changingTime, setChangingTime] = useState(false);
  const isCancel = action === "cancel";
  let displayZone = timeZone;
  try { new Intl.DateTimeFormat(undefined, { timeZone: displayZone }).format(); }
  catch { displayZone = undefined; }
  const allDay = isCalendarCivilDate(startAt) && isCalendarCivilDate(endAt);
  const seconds = !allDay && startAt && endAt ? Math.round((Date.parse(endAt) - Date.parse(startAt)) / 1000) : 0;
  const duration = seconds > 0 ? `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} sec` : ""}` : "";
  // A time is never shown without its zone: with no review zone the device's own zone is named.
  const offsetZone = displayZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = !allDay && offsetZone && startAt ? endAt ? calendarTimeZoneOffsetRange(offsetZone, startAt, endAt) : calendarTimeZoneOffset(offsetZone, startAt) : undefined;
  // Prefer the server's local labels so the card reads exactly like the chat reply (R207-10).
  const serverRange = !allDay && dateLabel && timeWindow ? `${dateLabel}, ${timeWindow}` : "";
  const range = allDay
    ? formatAllDayRange(startAt, endAt)
    : serverRange
      ? [serverRange, duration].filter(Boolean).join(" · ")
      : [formatRange(startAt, endAt, displayZone), offset, duration].filter(Boolean).join(" · ");
  const changed = new Set([...attendeesAdded, ...attendeesRemoved]);
  const unchanged = attendees.filter((address) => !changed.has(address));
  const delivery = action === "create"
    ? "The invite will be emailed."
    : action === "reschedule" && reminders
      ? "Reminders are private. Guests get email only for changes they can see."
      : "Guests will be notified by email.";
  const reviewError = validationError || (!title || !startAt || !endAt || !accountId ? "This Calendar review is incomplete. Ask One to show the meeting again." : null);

  return (
    <div
      data-testid="agent-calendar-proposal-card"
      data-calendar-presentation
      data-review-pulse={reviewPulse ? "true" : undefined}
      className={
        isCancel
          ? `${calendarPresentation.chatCard} w-full min-w-0 max-w-[32rem] overflow-hidden rounded-[6px_18px_18px_18px] border border-[color:color-mix(in_oklab,var(--destructive)_20%,var(--border))] bg-[color:color-mix(in_oklab,var(--destructive)_5%,var(--background))] p-4`
          : `${calendarPresentation.chatCard} ${ONE_CHAT_MUSE_CARD_CLASSNAME} p-4`
      }
    >
      <div className="flex items-start gap-3">
        <div
          className={
            isCancel
              ? "grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-destructive/10 text-destructive"
              : "grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
          }
        >
          {isCancel ? (
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          ) : (
            <CalendarClock className="h-4 w-4" aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className={`${calendarPresentation.chatStatus} text-muted-foreground`}>
            {isCancel
              ? "Ready to cancel"
              : metadataOnly ? "Ready to update" : "Ready to " + VERB_LABEL[action].toLowerCase()}
            {place && place.of > 1 ? ` · ${place.at} of ${place.of}` : ""}
          </p>
          <p className={`${calendarPresentation.chatPrimary} mt-1 break-words text-foreground`}>
            {title || "Untitled event"}
          </p>
          {range ? (
            <p className={`${calendarPresentation.chatSupporting} mt-1 text-foreground/75`}>{range}</p>
          ) : null}
          {moveNote ? (
            <p data-testid="agent-calendar-move-note" className={`${calendarPresentation.chatSupporting} mt-1 text-muted-foreground`}>{moveNote}</p>
          ) : null}
        </div>
      </div>

      <div className={`${calendarPresentation.chatBody} mt-4 space-y-2 border-t border-[color:var(--app-separator)] pt-3`}>
        {accountId ? <p className="text-muted-foreground">Calendar account: {accountId === "default" ? "Primary Google account" : accountId}</p> : null}
        {locationCleared ? <p>Location will be cleared.</p> : null}
        {descriptionCleared ? <p>Description will be removed.</p> : null}
        <GuestList addresses={attendeesRemoved} change="remove" />
        <GuestList addresses={attendeesAdded} names={attendeeNames} change="add" />
        {metadataOnly ? <p>Event time stays unchanged.</p> : null}
        {weeklyRecurrence ? <div>
          <p>Weekly · {weeklyRecurrence.count} occurrences · last on {formatCivilDate(weeklyRecurrence.lastDate)}{displayZone ? " (" + displayZone + ")" : ""}</p>
          <p className="text-muted-foreground">Conflicts checked for all {weeklyRecurrence.count} occurrences.</p>
        </div> : null}
        {reminders ? <div>
          <p className={calendarPresentation.sectionLabel}>Reminders after this change</p>
          {reminders.overrides.length ? <ul>{reminders.overrides.map(item => <li key={item.method + ":" + item.minutes}>{item.method === "email" ? "Email" : "Popup"}: {item.minutes === 0 ? "at event time" : item.minutes + " minutes before"}</li>)}</ul> : <p>No reminders.</p>}
          {remindersReplacesDefaults ? <p className="text-muted-foreground">Calendar defaults become the custom reminders shown above.</p> : null}
        </div> : null}
        {googleMeet ? (
          <div className="flex items-start gap-2.5 text-foreground">
            <CameraIcon className="mt-0.5 size-4 shrink-0 text-[color:var(--app-accent)]" />
            <p>
              <span className="font-semibold">Request a Google Meet link</span>
              <span className="text-muted-foreground">
                {" "}
                · Google receives the request after you confirm
              </span>
            </p>
          </div>
        ) : null}
        {attendees.length || changed.size ? (
          <div className="flex items-start gap-2.5 text-foreground">
            <UsersThreeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 [overflow-wrap:anywhere] text-muted-foreground">
              <GuestList addresses={unchanged} names={attendeeNames} />
              <p>{sendUpdates ? delivery : "Guests will not be notified."}</p>
            </div>
          </div>
        ) : null}
        {location ? (
          <div className="flex items-start gap-2.5 text-muted-foreground">
            <MapPinIcon className="mt-0.5 size-4 shrink-0" />
            <p className="break-words">{location}</p>
          </div>
        ) : null}
        {description ? <div className="space-y-1"><p className={calendarPresentation.sectionLabel}>Description</p><p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-muted-foreground">{description}</p></div> : null}
        {calendarLabel ? <p className="break-words text-muted-foreground">Calendar · {calendarLabel}</p> : null}
        {gmailReply ? (
          <div className="space-y-1 border-t border-[color:var(--app-separator)] pt-3">
            <p className={calendarPresentation.sectionLabel}>Threaded Gmail reply</p>
            <p className="[overflow-wrap:anywhere] text-muted-foreground">To {gmailReply.to.join(", ")}</p>
            <p className="[overflow-wrap:anywhere]">{gmailReply.subject}</p>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-muted-foreground">{gmailReply.body}</p>
          </div>
        ) : null}
        {!attendees.length && !changed.size ? (
          <p className="text-muted-foreground">
            {sendUpdates
              ? "No guests to notify."
              : "Guests will not be notified."}
          </p>
        ) : null}
      </div>

      {conflicts.length > 0 ? (
        <div className="mt-4 rounded-xl bg-destructive/10 px-3 py-3">
          <p className="text-sm font-semibold text-destructive">
            Conflicts with{" "}
            {conflicts.length === 1 ? "an existing event" : "existing events"}
          </p>
          <ul className="mt-1.5 space-y-1">
            {conflicts.map((conflict, index) => (
              <li
                key={`${conflict.title ?? "conflict"}-${index}`}
                className="break-words text-sm text-destructive/90"
              >
                {conflict.title || "Untitled event"}
                {conflict.startAt
                  ? ` · ${formatDateTime(conflict.startAt, displayZone)}`
                  : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {reviewError ? <p role="alert" className="mt-4 text-sm text-destructive">{reviewError}</p> : null}
      {!reviewError && reviewNudge ? (
        <p role="status" data-testid="agent-calendar-review-nudge" className="mt-3.5 text-xs font-medium text-[color:var(--app-accent)]">
          {reviewNudge}
        </p>
      ) : null}
      {changingTime && onChangeTime ? <div className="mt-4">
        {timeOptions.length ? <Select onValueChange={value => { setChangingTime(false); onChangeTime(value); }}>
          <SelectTrigger aria-label="Choose a start inside your free window" className="w-full"><SelectValue placeholder="Choose a time" /></SelectTrigger>
          <SelectContent className={calendarPresentation.portal}>{timeOptions.map(start => <SelectItem key={start} value={start}>{formatDateTime(start, displayZone)}</SelectItem>)}</SelectContent>
        </Select> : <p className="text-sm text-muted-foreground">This window has passed. Ask One to find a new available time.</p>}
      </div> : null}
      <div className="mt-5 space-y-2" data-chat-latest-controls="true">
        {onChangeTime && !isCancel ? (
          <div className="flex justify-end">
            <Button
              type="button"
              size="compact"
              variant="ghost"
              disabled={busy}
              className="h-8 min-h-8 px-3"
              onClick={() => setChangingTime(value => !value)}
            >
              Change time
            </Button>
          </div>
        ) : null}
        <div className="grid w-full grid-cols-2 items-stretch gap-2">
          <Button
            type="button"
            data-testid="agent-calendar-proposal-cancel"
            size="standard"
            variant="subdued"
            disabled={busy}
            className="h-auto min-h-9 w-full justify-center px-3.5 py-1.5"
            onClick={onCancel}
          >
            Not now
          </Button>
          <Button
            type="button"
            data-testid="agent-calendar-proposal-confirm"
            data-review-pulse={reviewPulse ? "true" : undefined}
            size="standard"
            variant={isCancel ? "destructive" : "default"}
            disabled={busy || !!reviewError || changingTime}
            className="h-auto min-h-9 w-full justify-center px-3.5 py-1.5"
            onClick={onConfirm}
          >
            {busy ? "Working" : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
