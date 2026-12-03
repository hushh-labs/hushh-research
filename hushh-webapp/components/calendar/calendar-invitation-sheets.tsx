"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { MAX_REASON, type MailDraft } from "@/lib/calendar/calendar-invitation-replies";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { compactRange, dayLabel, intervalOf, openingLabel, organizerName, type InvitationClash, type InvitationOpening } from "@/lib/calendar/calendar-invitation-model";
import { calendarTimeZoneOffset } from "@/lib/calendar/calendar-time-zone";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import { CalendarJoinLink } from "./calendar-join-link";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-invitations-board.module.css";

/** One modal frame for every Invitations sheet, so each reads the same and closes the same way. */
export function Sheet({ title, onClose, busy, footer, children }: { title: string; onClose: () => void; busy?: boolean; footer?: ReactNode; children: ReactNode }) {
  return <Dialog modal open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className={`${presentationStyles.portal} ${connectTypography.surface} ${styles.sheet}`} data-connect-type-scale="page" srDescription={title}
      onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
      <DialogTitle className={styles.sheetTitle}>{title}</DialogTitle>
      <div className={styles.sheetBody}>{children}</div>
      {footer ? <div className={styles.sheetFooter}>{footer}</div> : null}
    </DialogContent>
  </Dialog>;
}

function Stamp({ text }: { text: string }) {
  return <div className={styles.stamp}><InvitationGlyph name="invite" size={17} /><span>{text}</span></div>;
}

function Row({ icon, label, children }: { icon: "calendar" | "people" | "video"; label: string; children: ReactNode }) {
  return <div className={styles.detailRow}><InvitationGlyph name={icon} size={18} /><div><dt>{label}</dt><dd>{children}</dd></div></div>;
}

function ClashList({ clashes, zone }: { clashes: InvitationClash[]; zone: string }) {
  return <ul className={styles.evidence}>{clashes.map((clash, index) => {
    const span = intervalOf(clash.start, clash.end);
    return <li key={`${clash.title}:${index}`}><strong>{clash.title}</strong>{span ? <span>{dayLabel(span.start, zone)} · {compactRange(span, zone)}</span> : null}</li>;
  })}</ul>;
}

export function OriginalSheet({ event, zone, accountEmail, clashes, onClose }: { event: CalendarInvitation; zone: string; accountEmail?: string | null; clashes: InvitationClash[]; onClose: () => void }) {
  const span = intervalOf(event.start, event.end);
  const place = event.conference_name || event.location || null;
  return <Sheet title="Original invitation" onClose={onClose} footer={<button type="button" className={styles.primary} onClick={onClose}>Done</button>}>
    <div className={styles.paper}>
      <Stamp text="Calendar invitation" />
      <h3>{event.title}</h3>
      {event.description ? <p className={styles.original}>{event.description}</p> : null}
    </div>
    <dl className={styles.detailList}>
      {span ? <Row icon="calendar" label="When">{dayLabel(span.start, zone, { weekday: "short", day: "numeric", month: "short" })} · {compactRange(span, zone)} · {calendarTimeZoneOffset(zone, span.start)}</Row> : null}
      {event.organizer?.email ? <Row icon="people" label="Organizer">{organizerName(event.organizer)}{event.organizer.displayName ? ` · ${event.organizer.email}` : ""}</Row> : null}
      {place || event.conference_url ? <Row icon="video" label="Where">{place}{place && event.conference_url ? " · " : ""}<CalendarJoinLink url={event.conference_url} accountEmail={accountEmail} label="Join" className={styles.link} /></Row> : null}
    </dl>
    {clashes.length ? <><h3 className={styles.detailLabel}>Overlapping events</h3><ClashList clashes={clashes} zone={zone} /></> : null}
  </Sheet>;
}

export function OverlapSheet({ title, when, clashes, zone, onClose }: { title: string; when: string; clashes: InvitationClash[]; zone: string; onClose: () => void }) {
  return <Sheet title="Overlapping meetings" onClose={onClose} footer={<button type="button" className={styles.primary} onClick={onClose}>Done</button>}>
    <p className={styles.sheetCopy}>{title} · {when}</p>
    <ClashList clashes={clashes} zone={zone} />
  </Sheet>;
}

export function AcceptSheet({ clashes, unchecked, zone, busy, onConfirm, onClose }: { clashes: InvitationClash[]; unchecked: boolean; zone: string; busy: boolean; onConfirm: () => void; onClose: () => void }) {
  return <Sheet title="Accept this invitation?" onClose={onClose} busy={busy}
    footer={<><button type="button" className={styles.primary} disabled={busy} onClick={onConfirm}>{busy ? "Accepting…" : "Accept anyway"}</button><button type="button" className={styles.link} disabled={busy} onClick={onClose}>Cancel</button></>}>
    {clashes.length
      ? <><p className={styles.sheetCopy}>{`You already have ${clashes.length === 1 ? "this meeting" : "these meetings"} at that time.`}</p><ClashList clashes={clashes} zone={zone} /></>
      : null}
    {unchecked ? <p className={styles.sheetCopy}>Some calendars couldn’t be checked, so this time may already be booked.</p> : null}
  </Sheet>;
}

function Notice({ text }: { text: string | null }) {
  return text ? <p role="alert" className={styles.notice}>{text}</p> : null;
}

export function DeclineReasonSheet({ title, organizer, initial, busy, notice, onDraft, onDeclineOnly, onClose }: {
  title: string; organizer: string; initial: string; busy: boolean; notice: string | null;
  onDraft: (reason: string) => void; onDeclineOnly: (reason: string) => void; onClose: () => void;
}) {
  const field = useId();
  const [reason, setReason] = useState(initial);
  const line = reason.trim();
  const submit = (event: FormEvent) => { event.preventDefault(); if (line) onDraft(line); };
  return <Sheet title={`Decline ${title}`} onClose={onClose} busy={busy}
    footer={<>
      <button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !line}>{busy ? "Drafting…" : "Draft reply"}</button>
      <button type="button" className={styles.link} disabled={busy} onClick={() => onDeclineOnly(line)}>Decline without email</button>
    </>}>
    <div className={styles.paper}><Stamp text={`Reply to ${organizer}`} /></div>
    <form id={`${field}-form`} className={styles.form} onSubmit={submit}>
      <label htmlFor={field}>Reason (one line)</label>
      <input id={field} name="reason" maxLength={Math.min(240, MAX_REASON)} required autoComplete="off" placeholder="I have another commitment." value={reason} onChange={event => setReason(event.target.value)} />
      <p className={styles.hint}>Only the organizer gets your email.</p>
    </form>
    <Notice text={notice} />
  </Sheet>;
}

/** The email One wrote, for the owner to read and edit before anything is sent. A decline or an offered time. */
export function DraftReplySheet({ draft, offer, organizerFirst, busy, notice, onSend, onBack, onClose }: {
  draft: MailDraft; offer: boolean; organizerFirst: string; busy: boolean; notice: string | null;
  onSend: (body: string) => void; onBack: () => void; onClose: () => void;
}) {
  const field = useId();
  const [body, setBody] = useState(draft.body);
  return <Sheet title="Review your reply" onClose={onClose} busy={busy}
    footer={<>
      <button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !body.trim()}>{busy ? "Sending…" : offer ? "Send suggestion" : "Decline & send"}</button>
      <button type="button" className={styles.link} disabled={busy} onClick={onBack}>{offer ? "Change time" : "Edit reason"}</button>
    </>}>
    <dl className={styles.envelope}>
      {draft.senderLabel ? <div><dt>From</dt><dd>{draft.senderLabel}</dd></div> : null}
      <div><dt>To</dt><dd>{draft.recipient}</dd></div>
      <div><dt>Subject</dt><dd>{draft.subject}</dd></div>
    </dl>
    <form id={`${field}-form`} className={styles.form} onSubmit={event => { event.preventDefault(); if (body.trim()) onSend(body); }}>
      <label htmlFor={field}>Message</label>
      <textarea id={field} name="message" rows={8} maxLength={6000} required value={body} onChange={event => setBody(event.target.value)} />
      <p className={styles.hint}>{offer ? `One will decline the invite, hold the time for you and email this to ${organizerFirst}.` : `One will decline the invite and email this reply to ${organizerFirst}.`}</p>
    </form>
    <Notice text={notice} />
  </Sheet>;
}

export function SuggestSheet({ title, organizer, when, openings, zone, busy, notice, onSend, onClose }: {
  title: string; organizer: string; when: string; openings: InvitationOpening[]; zone: string; busy: boolean; notice: string | null;
  onSend: (opening: InvitationOpening) => void; onClose: () => void;
}) {
  const field = useId();
  const [choice, setChoice] = useState(openings[0]?.start_at ?? "");
  const chosen = openings.find(opening => opening.start_at === choice) ?? null;
  const dayOf = (opening: InvitationOpening) => { const span = intervalOf({ dateTime: opening.start_at }, { dateTime: opening.end_at }); return span ? dayLabel(span.start, zone) : ""; };
  return <Sheet title="Suggest a time" onClose={onClose} busy={busy}
    footer={<button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !chosen}>{busy ? "Drafting…" : "Review suggestion"}</button>}>
    <div className={`${styles.paper} ${styles.offerEvent}`}><InvitationGlyph name="invite" size={20} /><div><strong>{title}</strong><p>{organizer} · {when}</p></div></div>
    <form id={`${field}-form`} className={styles.form} onSubmit={event => { event.preventDefault(); if (chosen) onSend(chosen); }}>
      <label htmlFor={field}>{`Time (${calendarTimeZoneOffset(zone)})`}</label>
      <select id={field} required disabled={!openings.length || busy} value={choice} onChange={event => setChoice(event.target.value)}>
        {openings.length ? openings.map(opening => <option key={opening.start_at} value={opening.start_at}>{dayOf(opening)} · {openingLabel(opening, zone)}</option>) : <option value="">No openings</option>}
      </select>
      <p className={styles.hint} role="status">{openings.length ? `Free on your calendars. ${organizer} confirms after you send.` : "No opening fits the full length on every calendar."}</p>
    </form>
    <Notice text={notice} />
  </Sheet>;
}

export function WithdrawSheet({ organizerFirst, label, busy, onWithdraw, onClose }: { organizerFirst: string; label: string; busy: boolean; onWithdraw: () => void; onClose: () => void }) {
  return <Sheet title="Withdraw offer?" onClose={onClose} busy={busy}
    footer={<><button type="button" className={styles.primary} disabled={busy} onClick={onWithdraw}>{busy ? "Withdrawing…" : "Withdraw offer"}</button><button type="button" className={styles.link} disabled={busy} onClick={onClose}>Keep offer</button></>}>
    <p className={styles.sheetCopy}>{label}</p>
    <p className={styles.sheetCopy}>{`One will release this hold. ${organizerFirst}’s original invitation will still need a reply.`}</p>
  </Sheet>;
}

/** A meeting an email suggested: the original words, and a reviewed way to add it or let it go. */
export function EmailMeetingSheet({ meeting, zone, busy, notice, onAdd, onDismiss, onClose }: {
  meeting: EmailMeeting; zone: string; busy: boolean; notice: string | null;
  onAdd: (minutes: number) => void; onDismiss: () => void; onClose: () => void;
}) {
  const field = useId();
  const start = Date.parse(meeting.startAt);
  const [minutes, setMinutes] = useState(meeting.durationMinutes ? String(meeting.durationMinutes) : "");
  return <Sheet title="Meeting from email" onClose={onClose} busy={busy}
    footer={<>
      <button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !minutes}>Add to Schedule</button>
      <button type="button" className={styles.link} disabled={busy} onClick={onDismiss}>Dismiss</button>
    </>}>
    <div className={styles.paper}>
      <Stamp text="Original email" />
      <h3>{meeting.subject || meeting.request.title}</h3>
      <p>{senderName(meeting.sender)} · {dayLabel(start, meeting.timeZone)} · {clockLabel(start, meeting.timeZone)} {calendarTimeZoneOffset(meeting.timeZone, start)}</p>
    </div>
    {meeting.request.source_excerpt ? <blockquote className={styles.quote}>{meeting.request.source_excerpt}</blockquote> : null}
    <form id={`${field}-form`} className={styles.form} onSubmit={event => { event.preventDefault(); if (minutes) onAdd(Number(minutes)); }}>
      <label htmlFor={field}>Length</label>
      <select id={field} required disabled={busy} value={minutes} onChange={event => setMinutes(event.target.value)}>
        {meeting.durationMinutes ? null : <option value="">Choose</option>}
        <option value="15">15 minutes</option><option value="30">30 minutes</option><option value="45">45 minutes</option><option value="60">60 minutes</option>
      </select>
      <p className={styles.hint}>{`${zone === meeting.timeZone ? "" : `The email says ${meeting.timeZone}. `}Adding it opens a review that checks every connected calendar before anything is booked.`}</p>
    </form>
    <Notice text={notice} />
  </Sheet>;
}
