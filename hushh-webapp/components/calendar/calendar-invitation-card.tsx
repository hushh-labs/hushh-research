"use client";

import { useId } from "react";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  compactRange, compareDay, dayLabel, intervalOf, invitationGuidance, openingLabel, organizerFirstName, organizerName,
  type InvitationCheck, type InvitationHold, type InvitationOpening, type InvitationStatus,
} from "@/lib/calendar/calendar-invitation-model";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import { calendarTimeZoneOffset } from "@/lib/calendar/calendar-time-zone";
import { CalendarJoinLink } from "./calendar-join-link";
import { meetingProvider } from "./calendar-schedule-presentation";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import styles from "./calendar-invitations-board.module.css";

export type InvitationCardProps = {
  event: CalendarInvitation; zone: string; accountEmail?: string | null;
  /** `null` while the whole-interval check is still on its way. */
  status: InvitationStatus | null; check: InvitationCheck | null; checkFailed: boolean; hold: InvitationHold | null;
  /** An offer needs the hub's Mail and a private hold; a private agent has neither, so it never sees the button. */
  canOffer: boolean; busy: boolean;
  onSchedule: (date: string) => void; onOriginal: () => void; onOverlaps: () => void; onRetry: () => void;
  onOffer: () => void; onDecline: () => void; onAccept: () => void; onWithdraw: () => void;
};

const OUTCOME: Partial<Record<InvitationStatus, string>> = { accepted: "Accepted", tentative: "Maybe", declined: "Declined" };

function dateTile(event: CalendarInvitation, zone: string) {
  const instant = event.start?.dateTime ? Date.parse(event.start.dateTime) : event.start?.date ? Date.parse(`${event.start.date}T12:00:00Z`) : NaN;
  if (!Number.isFinite(instant)) return null;
  const tz = event.start?.date && !event.start?.dateTime ? "UTC" : zone;
  const options = { timeZone: tz };
  return {
    month: new Intl.DateTimeFormat("en-GB", { ...options, month: "short" }).format(instant),
    day: new Intl.DateTimeFormat("en-GB", { ...options, day: "numeric" }).format(instant),
    label: new Intl.DateTimeFormat("en-GB", { ...options, weekday: "long", day: "numeric", month: "long" }).format(instant),
    civil: new Intl.DateTimeFormat("en-CA", { ...options, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant),
  };
}

export function InvitationCard(props: InvitationCardProps) {
  const { event, zone, accountEmail, status, check, hold, canOffer, busy } = props;
  const titleId = useId();
  const interval = intervalOf(event.start, event.end);
  const tile = dateTile(event, zone);
  const first = organizerFirstName(event.organizer), name = organizerName(event.organizer);
  const provider = meetingProvider(event);
  const place = provider ?? event.conference_name ?? event.location ?? null;
  const reply = status && !(status in OUTCOME) ? "needs" : status ? "done" : interval ? "checking" : "needs";
  const guidance = status ? invitationGuidance({ status, organizerFirst: first, interval, zone, check, hold, canOffer }) : null;
  const opening: InvitationOpening | undefined = canOffer ? check?.openings[0] : undefined;
  const offerLabel = status === "conflict" && opening
    ? `Offer ${tile && openingLabel(opening, zone) && !sameDay(opening, interval, zone) ? `${dayLabel(Date.parse(opening.start_at), zone)} · ` : ""}${clockLabel(Date.parse(opening.start_at), zone)}`
    : status === "conflict" && check ? "Find a time" : "Offer another time";
  const canRespond = event.can_respond;
  const started = interval ? interval.start <= Date.now() : false;
  const day = interval ? compareDay({ interval, clashes: check?.clashes ?? [], opening: opening ?? check?.openings[0] ?? null, zone, pendingOffer: false }) : null;
  const showCompare = reply === "needs" && Boolean(day) && Boolean(check);

  const actions = reply === "needs" || reply === "checking" ? canRespond ? <div className={styles.actions} role="group" aria-label="Invitation response"><div className={styles.rsvp}>
    {canOffer ? <button type="button" className={styles.suggest} disabled={busy} aria-haspopup="dialog" onClick={props.onOffer}>{offerLabel}</button> : null}
    <button type="button" className={styles.decline} disabled={busy} aria-label={`Decline ${event.title}`} onClick={props.onDecline}>Decline</button>
    {!started ? <button type="button" className={styles.accept} disabled={busy || (reply === "checking" && !props.checkFailed)} aria-haspopup="dialog" onClick={props.onAccept}>{status === "conflict" && interval ? `Accept ${clockLabel(interval.start, zone)}` : "Accept"}</button> : null}
  </div></div> : <p className={styles.note}>This calendar only allows viewing. Respond from your own Calendar invitation.</p> : null;

  const body = status === "waiting" && hold
    ? <div className={styles.guidance} data-favour="">
      <h4 aria-label="From One">{fromOne()}</h4><strong>{guidance?.title}</strong><p>{guidance?.reason}</p>
      <div className={styles.actions} role="group" aria-label="Invitation response"><div className={styles.rsvp}>
        <button type="button" className={styles.quiet} disabled={busy} aria-haspopup="dialog" onClick={props.onWithdraw}>Withdraw offer</button>
      </div></div>
    </div>
    : reply === "done"
      ? <div className={styles.outcome}><span className={styles.replyState}><InvitationGlyph name="check" size={16} />{OUTCOME[status!]}</span>
        {status === "accepted" && tile ? <div className={styles.actions}><div className={styles.rsvp}><button type="button" className={styles.accept} onClick={() => props.onSchedule(tile.civil)}>View in Schedule</button></div></div> : null}</div>
      : <div className={styles.guidance} data-favour={guidance?.favour ?? ""}>
        <h4 aria-label="From One">{fromOne()}</h4>
        {reply === "checking" && !props.checkFailed ? <p role="status" className={styles.checking}>Checking every connected calendar for the full time…</p>
          : props.checkFailed ? <><strong>This time couldn’t be checked</strong><p>One won’t call it free until it has read every connected calendar.</p><button type="button" className={styles.quiet} onClick={props.onRetry}>Try again</button></>
            : guidance ? <><strong>{guidance.title}</strong><p>{guidance.reason}</p></> : null}
        {actions}
      </div>;

  return <article className={styles.card} aria-labelledby={titleId} data-status={status ?? "checking"}>
    <div className={styles.decision}>
      <header className={styles.heading}>
        {tile ? <button type="button" className={styles.dateTile} aria-label={`View ${tile.label} in Schedule`} onClick={() => props.onSchedule(tile.civil)}><span>{tile.month}</span><b>{tile.day}</b></button> : null}
        <h3 id={titleId}>{event.title}</h3>
        <div className={styles.meta}>
          <button type="button" className={styles.source} aria-haspopup="dialog" aria-label={`Original invitation from ${name}`} onClick={props.onOriginal}><InvitationGlyph name="invite" size={16} /><span>From {name}</span></button>
          <p className={styles.facts}>
            <span className={styles.when}><InvitationGlyph name="clock" size={16} /><span>{status === "accepted" ? "Confirmed time" : "Requested time"}</span> <strong>{interval ? `${dayLabel(interval.start, zone, { weekday: "short" })} · ${compactRange(interval, zone)} ${calendarTimeZoneOffset(zone, interval.start)}` : tile?.label ?? "All day"}</strong></span>
            {place || event.conference_url ? <span><InvitationGlyph name="video" size={16} />{place}{event.conference_url ? <> <CalendarJoinLink url={event.conference_url} accountEmail={accountEmail} label="Join" className={styles.link} /></> : null}</span> : null}
          </p>
        </div>
      </header>
      {body}
    </div>
    {showCompare && day ? <details className={styles.compare}>
      <summary><InvitationGlyph name="calendar" size={17} /><span>Compare times</span><InvitationGlyph name="chevron" size={15} /></summary>
      <section className={styles.calendar} aria-label="Calendar around the invitation">
        <div className={styles.dayHead}><h4>{day.heading}</h4>
          {day.overlapCount ? <button type="button" className={styles.overlaps} aria-haspopup="dialog" onClick={props.onOverlaps}>{day.overlapCount} {day.overlapCount === 1 ? "overlap" : "overlaps"}<InvitationGlyph name="chevron" size={14} /></button> : null}</div>
        <div className={styles.agenda}>{day.blocks.map(block => <div key={block.key} className={styles.block} data-tone={block.tone}><strong>{block.label}</strong><small>{block.range}</small></div>)}</div>
        {day.later ? <p className={styles.later}><InvitationGlyph name="clock" size={16} /><strong>Next opening</strong><span>{day.later.label}</span></p> : null}
        {check ? <details className={styles.scope}><summary>{check.calendars.length} {check.calendars.length === 1 ? "calendar" : "calendars"} checked</summary>
          <ul>{check.calendars.map((calendar, index) => <li key={`${calendar.name}:${index}`}>{calendar.name}{calendar.email ? ` · ${calendar.email}` : ""}</li>)}</ul>
          {check.unchecked.length ? <p className={styles.unchecked}>Not checked: {check.unchecked.map(calendar => calendar.name).join(", ")}</p> : null}</details> : null}
      </section>
    </details> : null}
  </article>;
}

function fromOne() {
  return <><span>From</span> <span aria-hidden="true">🤫</span> <span>One</span></>;
}

function sameDay(opening: InvitationOpening, interval: { start: number } | null, zone: string): boolean {
  if (!interval) return false;
  const civil = (instant: number) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  return civil(Date.parse(opening.start_at)) === civil(interval.start);
}

/** A meeting an email suggested. Its own row: it is not an invitation and is never mixed into them. */
export function EmailMeetingRow({ meeting, onOpen }: { meeting: EmailMeeting; onOpen: () => void }) {
  const start = Date.parse(meeting.startAt);
  return <article className={styles.mailCard}>
    <button type="button" className={styles.mailRow} aria-haspopup="dialog" onClick={onOpen}>
      <span className={styles.mailIcon}><InvitationGlyph name="invite" size={20} /></span>
      <span className={styles.mailCopy}>
        <strong>{meeting.request.title || meeting.subject}</strong>
        <span>{dayLabel(start, meeting.timeZone)} · {clockLabel(start, meeting.timeZone)}</span>
        <small>From {senderName(meeting.sender)}</small>
      </span>
      <span className={styles.mailAction}>Review<InvitationGlyph name="chevron" size={16} /></span>
    </button>
  </article>;
}
