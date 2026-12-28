"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@hushh/morphy/ui/searchable-combobox";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import type { MailDraft } from "@/lib/calendar/calendar-invitation-replies";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { compactRange, dayLabel, formatList, intervalOf, splitClashes, type InvitationClash } from "@/lib/calendar/calendar-invitation-model";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import { CopyMessage } from "./calendar-copy-message";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import { seriesSummary } from "@/lib/calendar/invitation-series";
import type { Scope } from "@/lib/calendar/invitation-review";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { SeriesScope } from "./calendar-series-scope";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-invitations-board.module.css";

/** One modal frame for every Invitations sheet, so each reads the same and closes the same way. */
export function Sheet({ title, onClose, busy, footer, wide, children }: { title: string; onClose: () => void; busy?: boolean; footer?: ReactNode; /** A sheet that holds a whole day beside its form: up to 72rem on a wide screen, the same frame on a phone. */ wide?: boolean; children: ReactNode }) {
  return <Dialog modal open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className={`${presentationStyles.portal} ${connectTypography.surface} ${styles.sheet}${wide ? ` ${styles.sheetWide}` : ""}`} data-one-type-scale="16-14-12" data-connect-type-scale="page" srDescription={title}
      // The window itself takes focus, so opening one never drops a phone into a date or message field.
      onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement | null)?.focus({ preventScroll: true }); }}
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

function ClashList({ clashes, zone }: { clashes: InvitationClash[]; zone: string }) {
  return <ul className={styles.evidence}>{clashes.map((clash, index) => {
    const span = intervalOf(clash.start, clash.end);
    return <li key={`${clash.title}:${index}`}><strong>{clash.title}</strong>{span ? <span>{dayLabel(span.start, zone)} · {compactRange(span, zone)}</span> : clash.start?.date ? <span>All day</span> : null}</li>;
  })}</ul>;
}

export function OverlapSheet({ title, when, clashes, zone, onClose }: { title: string; when: string; clashes: InvitationClash[]; zone: string; onClose: () => void }) {
  return <Sheet title="Overlapping meetings" onClose={onClose} footer={<button type="button" className={styles.primary} onClick={onClose}>Done</button>}>
    <p className={styles.sheetCopy}>{title} · {when}</p>
    <ClashList clashes={clashes} zone={zone} />
  </Sheet>;
}

/** How long **Check again** rests after a check, so tapping it cannot flood Google or the owner's agent. */
export const RECHECK_REST_MS = 10_000;

/**
 * What accepting would run into, before it is sent: the meetings at that time, anything lasting the whole
 * day, and exactly which calendars could not be read. **Check again** reads them once more and never replies.
 */
export function AcceptSheet({ clashes, unchecked, uncheckedNames = [], zone, busy, onConfirm, onRecheck, onClose }: {
  clashes: InvitationClash[]; unchecked: boolean; uncheckedNames?: string[]; zone: string; busy: boolean;
  onConfirm: () => void; onRecheck?: () => Promise<void>; onClose: () => void;
}) {
  const [step, setStep] = useState<"idle" | "checking" | "resting">("idle");
  const rest = useRef<number | null>(null);
  useEffect(() => () => { if (rest.current !== null) window.clearTimeout(rest.current); }, []);
  const recheck = async () => {
    if (!onRecheck || step !== "idle" || busy) return;
    setStep("checking");
    await onRecheck();
    setStep("resting");
    rest.current = window.setTimeout(() => setStep("idle"), RECHECK_REST_MS);
  };
  const { timed, allDay } = splitClashes(clashes);
  const clear = !clashes.length && !unchecked;
  const checking = step === "checking";
  return <Sheet title="Accept this invitation?" onClose={onClose} busy={busy}
    footer={<><button type="button" className={styles.primary} disabled={busy} onClick={onConfirm}>{busy && !checking ? "Accepting…" : clear ? "Accept" : "Accept anyway"}</button>
      <button type="button" className={styles.link} disabled={busy} onClick={onClose}>Cancel</button></>}>
    {timed.length
      ? <><p className={styles.sheetCopy}>{`You already have ${timed.length === 1 ? "this meeting" : "these meetings"} at that time.`}</p><ClashList clashes={timed} zone={zone} /></>
      : null}
    {allDay.length
      ? <><p className={styles.sheetCopy}>{`${allDay.length === 1 ? "This lasts" : "These last"} all day.`}</p><ClashList clashes={allDay} zone={zone} /></>
      : null}
    {unchecked ? <p className={styles.sheetCopy} role="status">{uncheckedNames.length ? `Couldn’t check ${formatList(uncheckedNames)}, so this time may already be booked.` : "Some calendars couldn’t be checked, so this time may already be booked."}</p> : null}
    {unchecked && onRecheck ? <div><button type="button" className={styles.link} disabled={busy || step !== "idle"} onClick={() => void recheck()}>{checking ? "Checking…" : "Check again"}</button></div> : null}
    {clear ? <p className={styles.sheetCopy} role="status">All your calendars were checked. This time is free.</p> : null}
  </Sheet>;
}

/** The owner's answer to a repeating invitation: every date, or only the next one. Only a tap here sends it. */
export function SeriesReplySheet({ event, response, incomplete, started, busy, onConfirm, onClose }: {
  event: CalendarInvitation; response: "accepted" | "tentative";
  /** Some calendars could not be read, so accepting every date at once would be a guess. */
  incomplete: boolean; started: boolean; busy: boolean; onConfirm: (scope: Scope) => void; onClose: () => void;
}) {
  const accepting = response === "accepted", blocked = accepting && incomplete;
  const [scope, setScope] = useState<Scope>(blocked && !started ? "instance" : "series");
  const verb = accepting ? "Accept" : "Maybe for";
  return <Sheet title={accepting ? "Accept invitation" : "Reply Maybe"} onClose={onClose} busy={busy}
    footer={<><button type="button" className={styles.primary} disabled={busy || (scope === "series" && blocked)} onClick={() => onConfirm(scope)}>{busy ? "Sending…" : scope === "series" ? `${verb} whole series` : `${verb} this date`}</button><button type="button" className={styles.link} disabled={busy} onClick={onClose}>Cancel</button></>}>
    <p className={styles.sheetCopy}><strong>{event.title}</strong><br />{seriesSummary(event)}</p>
    <SeriesScope event={event} scope={scope} started={started} seriesDisabled={blocked} busy={busy} onScope={setScope} />
    {accepting && event.conflicts.length ? <p className={styles.sheetCopy}>{event.conflict_summary}</p> : null}
    {blocked ? <p className={styles.sheetCopy}>Some calendars couldn’t be checked, so the whole series can’t be accepted right now.</p> : null}
  </Sheet>;
}

function Notice({ text }: { text: string | null }) {
  return text ? <p role="alert" className={styles.notice}>{text}</p> : null;
}

/** The email One wrote, for the owner to read and edit before anything is sent. A decline or an offered time. */
export function DraftReplySheet({ draft, offer, organizerFirst, busy, notice, mailBlocked = false, onSend, onBack, onClose }: {
  draft: MailDraft; offer: boolean; organizerFirst: string; busy: boolean; notice: string | null;
  /** Mail could not send this offered time: the message as it stands can be copied and sent another way. */
  mailBlocked?: boolean;
  onSend: (body: string) => void; onBack: () => void; onClose: () => void;
}) {
  const field = useId();
  const [body, setBody] = useState(draft.body);
  return <Sheet title="Mail draft" onClose={onClose} busy={busy}
    footer={<div className={styles.approveFooter}>
      <button type="button" className={styles.link} disabled={busy} onClick={onBack}>{offer ? "Change time" : "Edit reason"}</button>
      {!mailBlocked && <button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !body.trim()}>{busy ? "Sending…" : "Approve and send"}</button>}
    </div>}>
    <dl className={styles.envelope}>
      {draft.senderLabel ? <div><dt>From</dt><dd>{draft.senderLabel}</dd></div> : null}
      <div><dt>To</dt><dd>{draft.recipient}</dd></div>
      <div><dt>Subject</dt><dd>{draft.subject}</dd></div>
    </dl>
    <form id={`${field}-form`} className={styles.form} onSubmit={event => { event.preventDefault(); if (!busy && !mailBlocked && body.trim()) onSend(body); }}>
      <label htmlFor={field}>Message</label>
      <textarea id={field} name="message" rows={8} maxLength={6000} required value={body} onChange={event => setBody(event.target.value)} />
      <p className={styles.hint}>{mailBlocked ? "Copy this message to share it yourself." : offer ? `One will decline the invite, hold the time for you and email this to ${organizerFirst}.` : `One will decline the invite and email this reply to ${organizerFirst}.`}</p>
    </form>
    {mailBlocked ? <><p role="status" className={styles.hint}>{notice}</p><CopyMessage text={body} /></> : <Notice text={notice} />}
  </Sheet>;
}

export function WithdrawSheet({ organizerFirst, label, busy, onWithdraw, onClose }: { organizerFirst: string; label: string; busy: boolean; onWithdraw: () => void; onClose: () => void }) {
  return <Sheet title="Withdraw offer?" onClose={onClose} busy={busy}
    footer={<><button type="button" className={styles.primary} disabled={busy} onClick={onWithdraw}>{busy ? "Withdrawing…" : "Withdraw offer"}</button><button type="button" className={styles.link} disabled={busy} onClick={onClose}>Keep offer</button></>}>
    <p className={styles.sheetCopy}>{label}</p>
    <p className={styles.sheetCopy}>{`One will release this hold. ${organizerFirst}’s original invitation will still need a reply.`}</p>
  </Sheet>;
}

const EMAIL_MEETING_LENGTH_OPTIONS: readonly MorphyComboboxOption[] = [
  { value: "15", label: "15 minutes" },
  { value: "30", label: "30 minutes" },
  { value: "45", label: "45 minutes" },
  { value: "60", label: "60 minutes" },
];

/** A meeting an email suggested: the original words, and a reviewed way to add it or let it go. */
export function EmailMeetingSheet({ meeting, zone, busy, notice, onAdd, onDismiss, onClose }: {
  meeting: EmailMeeting; zone: string; busy: boolean; notice: string | null;
  onAdd: (minutes: number) => void; onDismiss: () => void; onClose: () => void;
}) {
  const field = useId();
  const start = Date.parse(meeting.startAt);
  const [minutes, setMinutes] = useState(meeting.durationMinutes ? String(meeting.durationMinutes) : "");
  const lengthOptions =
    meeting.durationMinutes &&
    !EMAIL_MEETING_LENGTH_OPTIONS.some((opt) => opt.value === String(meeting.durationMinutes))
      ? [
          { value: String(meeting.durationMinutes), label: `${meeting.durationMinutes} minutes` },
          ...EMAIL_MEETING_LENGTH_OPTIONS,
        ]
      : EMAIL_MEETING_LENGTH_OPTIONS;
  return <Sheet title="Meeting from email" onClose={onClose} busy={busy}
    footer={<>
      <button type="submit" form={`${field}-form`} className={styles.primary} disabled={busy || !minutes}>Add to Schedule</button>
      <button type="button" className={styles.link} disabled={busy} onClick={onDismiss}>Dismiss</button>
    </>}>
    <div className={styles.paper}>
      <Stamp text="Original email" />
      <h3>{meeting.subject || meeting.request.title}</h3>
      <p>{meeting.sender ? senderName(meeting.sender) + " · " : ""}{dayLabel(start, zone)} · {clockLabel(start, zone)}</p>
    </div>
    {meeting.request.source_excerpt ? <blockquote className={styles.quote}>{meeting.request.source_excerpt}</blockquote> : null}
    <form id={`${field}-form`} className={styles.form} onSubmit={event => { event.preventDefault(); if (minutes) onAdd(Number(minutes)); }}>
      <label htmlFor={field}>Length</label>
      <MorphyCombobox
        id={field}
        disabled={busy}
        placeholder="Choose"
        value={String(minutes)}
        onValueChange={(val) => setMinutes(String(Number(val)))}
        options={lengthOptions}
      />
      <p className={styles.hint}>{`${zone === meeting.timeZone ? "" : `The email says ${meeting.timeZone}. `}Adding it opens a review that checks every connected calendar before anything is booked.`}</p>
    </form>
    <Notice text={notice} />
  </Sheet>;
}
