"use client";

import { useId, useState } from "react";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { answerBody, answerSubject, DECLINE_REASONS } from "@/lib/calendar/calendar-answer-mail";
import { splitClashes, type InvitationClash } from "@/lib/calendar/calendar-invitation-model";
import type { OrganizerMail } from "@/lib/calendar/calendar-proposal-mail";
import type { Decision, Scope } from "@/lib/calendar/invitation-review";
import { nextDate } from "@/lib/calendar/invitation-series";
import { ProfileConnectorsLink } from "@/components/profile/profile-connectors-link";
import { CopyMessage } from "./calendar-copy-message";
import { ClashList, Sheet } from "./calendar-invitation-sheets";
import { SeriesScope } from "./calendar-series-scope";
import styles from "./calendar-invitations-board.module.css";

const TITLES: Record<Decision, string> = { accepted: "Accept invitation", declined: "Decline invitation", tentative: "Reply Maybe" };

export type InvitationReply = { scope: Scope; reason: string; /** The email as the owner left it, or null to answer without one. */ body: string | null };

/**
 * The owner's answer and the email that tells the organizer. Nothing is saved or sent before Send,
 * which does both. The answer alone is always possible, so a Mail that can't send never blocks it.
 */
export function InvitationReplySheet({ event, answer, when, zone, ownerName, series, following, blocked, incomplete, started, clashes, unchecked, mail, notice, busy, onRetryMail, onReply, onClose }: {
  event: CalendarInvitation; answer: Decision; when: string; zone: string; ownerName?: string | null;
  /** One tap can answer every date of this repeating invitation. */
  series: boolean;
  /** The later dates alone can be answered too. */
  following: boolean;
  /** This agent can't answer more than one date while a calendar is unread. */
  blocked: boolean;
  /** Some calendars could not be read, which the owner sees before a Yes to every date. */
  incomplete: boolean;
  /** The next date has already begun, so only the whole series is left to answer. */
  started: boolean;
  clashes: InvitationClash[]; unchecked: boolean;
  /** Undefined while the sending mailbox is being looked up. */
  mail: OrganizerMail | undefined;
  notice: string | null; busy: boolean;
  onRetryMail: () => void; onReply: (reply: InvitationReply) => void; onClose: () => void;
}) {
  const field = useId();
  const [scope, setScope] = useState<Scope>(series && !(blocked && !started) ? "series" : "instance");
  const [reason, setReason] = useState("");
  const [edited, setEdited] = useState<string | null>(null);
  const body = edited ?? answerBody({ event, answer, scope, zone, ownerName, reason });
  const problem = mail && "problem" in mail ? mail.problem : null;
  const off = busy || (scope !== "instance" && blocked);
  const many = scope !== "instance", { timed, allDay } = splitClashes(clashes);
  // Clashes across the dates, in the server's words. Without them, the ones on this date.
  const across = many && event.conflicts?.length ? event.conflict_summary : null;
  const one = answer === "accepted" && !across;
  const alone = (className: string) => <button type="button" className={className} disabled={off} onClick={() => onReply({ scope, reason, body: null })}>
    {busy && problem ? "Sending" : "Reply without email"}
  </button>;

  return <Sheet title={TITLES[answer]} onClose={onClose} busy={busy}
    footer={problem?.action === "stop" ? <div className={styles.approveFooter}>{alone(styles.primary!)}</div> : <div className={styles.replyFooter}>
      {alone(styles.link!)}
      {problem?.action === "retry" ? <button type="button" className={styles.primary} disabled={busy} onClick={onRetryMail}>Try again</button>
        : problem ? <ProfileConnectorsLink connectorId="gmail" onClick={onClose} className={`${styles.primary} inline-flex items-center justify-center`}>
          {problem.action === "connect" ? "Connect Mail" : "Reconnect Mail"}
        </ProfileConnectorsLink>
        : <button type="submit" form={`${field}-form`} className={styles.primary} disabled={off || !mail || !body.trim()}>{busy ? "Sending" : "Send"}</button>}
    </div>}>
    <p className={styles.sheetCopy}><strong>{event.title?.trim() || "Untitled invitation"}</strong>{when ? <> · <span className="whitespace-nowrap">{when}</span></> : null}</p>
    {series ? <SeriesScope scope={scope} date={nextDate(event)} busy={busy} onScope={setScope} following={following}
      off={[...(started ? ["instance", "following"] as const : []), ...(blocked ? ["series", "following"] as const : [])]} /> : null}
    {one && timed.length ? <><p className={styles.sheetCopy}>{`You already have ${timed.length === 1 ? "this meeting" : "these meetings"} at that time.`}</p><ClashList clashes={timed} zone={zone} /></> : null}
    {one && allDay.length ? <><p className={styles.sheetCopy}>{`${allDay.length === 1 ? "This lasts" : "These last"} all day.`}</p><ClashList clashes={allDay} zone={zone} /></> : null}
    {one && (unchecked || (many && incomplete)) ? <p className={styles.sheetCopy} role="status">{many ? "I couldn’t check every calendar." : "I couldn’t confirm you’re free."}</p> : null}
    {answer === "accepted" && across ? <p className={styles.sheetCopy}>{across}</p> : null}
    {blocked && series ? <p className={styles.sheetCopy}>I couldn’t confirm every date in this series.</p> : null}
    {answer === "declined" ? <div className={styles.reasons} role="group" aria-label="Reason">
      {DECLINE_REASONS.map(({ label }) => <button key={label} type="button" aria-pressed={reason === label} disabled={busy} onClick={() => setReason(reason === label ? "" : label)}>{label}</button>)}
    </div> : null}
    {problem?.action === "stop" ? null : <>
      <dl className={styles.envelope}>
        <div><dt>From</dt><dd>{mail && "sender" in mail ? mail.sender.address : problem ? "Mail isn’t ready" : "Checking Mail"}</dd></div>
        <div><dt>To</dt><dd>{event.organizer?.email}</dd></div>
        <div><dt>Subject</dt><dd>{answerSubject(event)}</dd></div>
      </dl>
      <form id={`${field}-form`} className={styles.form} onSubmit={submitted => { submitted.preventDefault(); if (!off && mail && !problem && body.trim()) onReply({ scope, reason, body }); }}>
        <label htmlFor={field}>Message</label>
        <textarea id={field} name="message" readOnly={busy} rows={7} maxLength={6000} required value={body} onChange={change => setEdited(change.target.value)} />
      </form>
      {problem ? <CopyMessage text={body} /> : null}
    </>}
    {problem || notice ? <p role="alert" className={styles.notice}>{[notice, problem?.message].filter(Boolean).join(" ")}</p> : null}
  </Sheet>;
}
