"use client";

import { useId, useState, type CSSProperties } from "react";
import { PersonAvatar } from "@/components/app-ui/person-avatar";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  compactRange, dayLabel, friendlyName, intervalOf, invitationGuidance, organizerFirstName,
  type InvitationCheck, type InvitationHold, type InvitationOpening, type InvitationStatus,
} from "@/lib/calendar/calendar-invitation-model";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import type { Availability } from "@/lib/calendar/calendar-invitation-availability";
import { CalendarJoinLink, calendarJoinHref } from "./calendar-join-link";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import styles from "./calendar-invitations-board.module.css";

export type InvitationCardProps = {
  event: CalendarInvitation; zone: string; accountEmail?: string | null;
  /** `null` while the whole-interval check is still on its way. */
  status: InvitationStatus | null; check: InvitationCheck | null; checkFailed: boolean; hold: InvitationHold | null;
  /** An offer needs the hub's Mail and a private hold; a private agent has neither, so it never sees the button. */
  canOffer: boolean; busy: boolean;
  /** The organizer's profile photo when this screen already has one; otherwise their generated cartoon shows. */
  organizerPhoto?: string | null;
  /** The colour of the account this invitation arrived on, so a merged list still says whose it is. */
  dot?: string;
  /** Who is free for the first suggested time. `loading` while the day is being read; `null` when there is no suggestion to read. */
  availability?: Availability | "loading" | "failed" | null;
  onSchedule: (date: string) => void; onOriginal: () => void; onOverlaps: () => void; onRetry: () => void;
  onOffer: () => void; onPropose: (opening: InvitationOpening) => void; onAccept: () => void; onWithdraw: () => void;
  /** Declines on Calendar with the owner's own one-line reason; nothing is sent by email. */
  onDeclineSend: (reason: string) => void;
  /** The same decline, written as an email reply instead. */
  onDeclineByEmail: (reason: string) => void;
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
  const first = organizerFirstName(event.organizer);
  // The organizer as a person, never as an address: their name, or the part of the address before the "@".
  const name = friendlyName(event.organizer?.email, event.organizer?.displayName);
  const reply = status && !(status in OUTCOME) ? "needs" : status ? "done" : interval ? "checking" : "needs";
  const guidance = status ? invitationGuidance({ status, organizerFirst: first, interval, zone, check, hold, canOffer }) : null;
  const canRespond = event.can_respond;
  const started = interval ? interval.start <= Date.now() : false;
  const unchecked = props.checkFailed || (reply === "checking" && Boolean(check));
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [showPeople, setShowPeople] = useState(false);
  const reasonId = useId();
  const reasonOk = reason.trim().length > 0 && !/[\r\n]/.test(reason);
  // The one suggestion the card leads with: the soonest time that fits every connected calendar.
  const tryOpening = status === "conflict" ? check?.openings[0] : undefined;
  const tryRange = tryOpening ? `${clockLabel(Date.parse(tryOpening.start_at), zone)}–${clockLabel(Date.parse(tryOpening.end_at), zone)}` : "";
  const people = props.availability && typeof props.availability === "object" ? props.availability : null;
  const clashTitle = check?.clashes[0]?.title;
  const kind = calendarAccountKind(accountEmail);
  const joinable = Boolean(calendarJoinHref(event.conference_url, accountEmail));
  // Only a state the owner must act on gets a sentence. A time that simply works, or clashes, is said by the card's look and its one amber line.
  const note = status === "expired" || status === "unchecked" ? guidance : null;

  const respond = (reply === "needs" || reply === "checking") && status !== "waiting" ? canRespond ? <div className={styles.respond} role="group" aria-label="Invitation response">
    {/* Two quiet links above the answer: another time, and Join when the invitation has a call. Nothing else. */}
    {canOffer || joinable ? <div className={styles.utility}>
      {canOffer ? <button type="button" className={styles.suggest} disabled={busy} aria-haspopup="dialog" onClick={props.onOffer}>Offer another time</button> : null}
      {joinable ? <CalendarJoinLink url={event.conference_url} accountEmail={accountEmail} label="Join" className={styles.link}><InvitationGlyph name="video" size={14} />Join</CalendarJoinLink> : null}
    </div> : null}
    <div className={styles.rsvp}>
      <button type="button" className={styles.decline} disabled={busy} aria-label={`Decline ${event.title}`} aria-expanded={declining} onClick={() => setDeclining(open => !open)}>Decline</button>
      {!started ? <button type="button" className={styles.accept} disabled={busy || (reply === "checking" && !unchecked)} aria-haspopup="dialog" onClick={props.onAccept}>Accept</button> : null}
    </div>
  </div> : <p className={styles.note}>This calendar only allows viewing. Respond from your own Calendar invitation.</p> : null;

  const body = status === "waiting" && hold
    ? <div className={styles.guidance}>
      <strong>{guidance?.title}</strong><p>{guidance?.reason}</p>
      <div className={styles.actions} role="group" aria-label="Invitation response"><div className={styles.rsvp}>
        <button type="button" className={styles.quiet} disabled={busy} aria-haspopup="dialog" onClick={props.onWithdraw}>Withdraw offer</button>
      </div></div>
    </div>
    : reply === "done"
      ? <div className={styles.outcome}><span className={styles.replyState}><InvitationGlyph name="check" size={16} />{OUTCOME[status!]}</span>
        {status === "accepted" && tile ? <div className={styles.actions}><div className={styles.rsvp}><button type="button" className={styles.accept} onClick={() => props.onSchedule(tile.civil)}>View in Schedule</button></div></div> : null}</div>
      : <>
        {/* The overlap check settles quietly: no "checking" line that appears and vanishes. Accept simply becomes available
            once the whole-interval check has answered, and the card then shows its one amber line only if the time clashes. */}
        {unchecked ? <div className={styles.guidance}><strong>This time couldn’t be checked</strong><button type="button" className={styles.quiet} onClick={props.onRetry}>Try again</button></div>
            : note ? <div className={styles.guidance}><strong>{note.title}</strong><p>{note.reason}</p></div> : null}
        {respond}
      </>;

  const timeText = interval ? compactRange(interval, zone) : "";

  return <article className={styles.card} aria-labelledby={titleId} data-status={status ?? "checking"}>
    <div className={styles.decision}>
      <header className={styles.heading}>
        <PersonAvatar className={styles.avatar} name={name} email={event.organizer?.email} photoUrl={props.organizerPhoto} />
        <h3 id={titleId}>{event.title}</h3>
        {accountEmail ? <span className={styles.accountPill} data-kind={kind.toLowerCase()} style={props.dot ? { "--dot": props.dot } as CSSProperties : undefined}><i aria-hidden="true" /><span className={styles.accountBadge}>{kind}</span></span> : null}
        <div className={styles.meta}>
          <p className={styles.facts}>
            <span className={styles.when}><span className="sr-only">{status === "accepted" ? "Confirmed time" : "Requested time"}</span>
              {tile ? <button type="button" className={styles.timeLink} aria-label={`View ${tile.label} in Schedule`} onClick={() => props.onSchedule(tile.civil)}>{timeText}</button> : <span>{timeText}</span>}
              {name ? <>{" "}<span>with</span> <button type="button" className={styles.source} aria-haspopup="dialog" aria-label={`Original invitation from ${name}`} onClick={props.onOriginal}><span>{name}</span></button></> : null}
            </span>
          </p>
        </div>
      </header>
      {status === "conflict" ? <button type="button" className={styles.clash} aria-haspopup="dialog" onClick={props.onOverlaps}><InvitationGlyph name="clock" size={14} /><span>Overlaps {clashTitle ?? "another meeting"}{(check?.clashes.length ?? 0) > 1 ? ` and ${(check?.clashes.length ?? 1) - 1} more` : ""}</span></button> : null}
      {tryOpening ? <div className={styles.oneRow}>
        <span className={styles.oneName}>One</span>
        <button type="button" className={styles.tryTime} aria-expanded={showPeople} aria-label={`Try ${tryRange}`} onClick={() => setShowPeople(open => !open)}>Try <span className={styles.tryRange}>{tryRange}</span></button>
        {props.availability === "loading" ? <span className={styles.freeBadge} data-state="loading" role="status">Checking people…</span>
          : props.availability === "failed" ? <span className={styles.freeBadge} data-state="unknown">Couldn’t check people</span>
            : people ? <button type="button" className={styles.freeBadge} data-state={people.free === people.total ? "all" : "some"} aria-expanded={showPeople} aria-label={`${people.free} of ${people.total} free, show who`} onClick={() => setShowPeople(open => !open)}>{people.free}/{people.total} free</button> : null}
      </div> : null}
      {tryOpening && showPeople ? <div className={styles.people} role="group" aria-label={`Availability for ${tryRange}`}>
        {people ? <ul>{people.rows.map(row => <li key={row.key}><span>{row.label}</span><b data-state={row.state}>{row.state === "free" ? "Free" : row.state === "busy" ? "Busy" : "Unknown"}</b></li>)}</ul> : <p role="status">Reading everyone’s calendar…</p>}
        {canOffer ? <button type="button" className={styles.propose} disabled={busy} aria-label={`Propose ${tryRange}`} onClick={() => props.onPropose(tryOpening)}>Propose</button> : null}
      </div> : null}
      {body}
      {declining && canRespond && (reply === "needs" || reply === "checking") ? <form className={styles.declineForm} aria-label={`Decline ${event.title}`} onSubmit={submit => { submit.preventDefault(); if (reasonOk && !busy) props.onDeclineSend(reason.trim()); }}>
        <label htmlFor={reasonId} className="sr-only">Reason for declining</label>
        <input id={reasonId} autoFocus value={reason} maxLength={200} disabled={busy} placeholder="1-line reason required to decline…" onChange={change => setReason(change.target.value.replace(/[\r\n]+/g, " "))} />
        <div className={styles.declineActions}>
          <button type="button" className={styles.quiet} disabled={busy} onClick={() => { setDeclining(false); setReason(""); }}>Cancel</button>
          <button type="submit" className={styles.sendDecline} disabled={busy || !reasonOk}>Send Decline</button>
        </div>
        <button type="button" className={styles.mailInstead} disabled={busy || !reasonOk} onClick={() => props.onDeclineByEmail(reason.trim())}>Write an email reply instead</button>
      </form> : null}
    </div>
  </article>;
}

/** A meeting an email suggested. Its own row: it is not an invitation and is never mixed into them. */
export function EmailMeetingRow({ meeting, zone, onOpen }: { meeting: EmailMeeting; zone: string; onOpen: () => void }) {
  const start = Date.parse(meeting.startAt);
  return <article className={styles.mailCard}>
    <button type="button" className={styles.mailRow} aria-haspopup="dialog" onClick={onOpen}>
      <span className={styles.mailIcon}><InvitationGlyph name="invite" size={20} /></span>
      <span className={styles.mailCopy}>
        <strong>{meeting.request.title || meeting.subject}</strong>
        <span>{dayLabel(start, zone)} · {clockLabel(start, zone)}</span>
        <small>From {senderName(meeting.sender)}</small>
      </span>
      <span className={styles.mailAction}>Review<InvitationGlyph name="chevron" size={16} /></span>
    </button>
  </article>;
}
